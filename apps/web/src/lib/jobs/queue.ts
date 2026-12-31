import "server-only";
import { GoogleAuth } from "google-auth-library";
import type { BackgroundJobType } from "@/generated/prisma/client";
import { jobsEnv, MAX_ATTEMPTS, queueMode } from "./config";
import { isLineJobType } from "./line-job-types";

/** タスクが運ぶ値。ID と通し番号だけ（個人情報を入れない。ADR-0003） */
export type JobTask = { jobId: string; seq: number; attempt: number; nonce?: number };

/**
 * ジョブの次の一歩をキューに積む。本番は Cloud Tasks、手元・E2E はワーカーの処理を同じプロセスで直接呼ぶ。
 * 失敗したら例外（呼び出し側で job.enqueue_failed を出す。掃除役があとで積み直す）。
 */
export async function enqueueJobStep(task: JobTask, jobType?: BackgroundJobType): Promise<void> {
  if (queueMode() === "direct") {
    runDirect(task);
    return;
  }
  await createCloudTask(task, jobType && isLineJobType(jobType) ? "JOBS_LINE_QUEUE" : "JOBS_EXPORT_QUEUE");
}

/**
 * 直接呼ぶ形。応答を待たずに裏で動かし、Cloud Tasks と同じく「占有が取れない・失敗した」ときは少し待って呼び直す。
 * 手元・E2E だけで使う（queueMode が本番では選ばせない）。
 */
function runDirect(task: JobTask) {
  setTimeout(async () => {
    // 循環の import を避けるため、ここで読み込む
    const { runJobStep } = await import("./runner");
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const result = await runJobStep(task.jobId, task.seq).catch(() => "retry" as const);
      if (result === "done" || result === "skipped") return;
      await new Promise((resolve) => setTimeout(resolve, 500 * (i + 1)));
    }
  }, 0);
}

let auth: GoogleAuth | null = null;

/**
 * Cloud Tasks の REST API でタスクを作る。タスクの名前はジョブ・通し番号・試行の回数で決める
 * （同じ一歩を 2 回積んでも、2 つ目は ALREADY_EXISTS で作られない）。
 * 呼び先には、呼び出し専用のサービスアカウントの OIDC トークンを付けさせる。
 */
async function createCloudTask(task: JobTask, queueEnv: "JOBS_EXPORT_QUEUE" | "JOBS_LINE_QUEUE"): Promise<void> {
  // 送信と書き出しはキューを分ける（流量と同時実行数を別に決める。ADR-0003 の影響）
  const queue = jobsEnv(queueEnv);
  const url = jobsEnv("JOBS_WORKER_URL");
  const serviceAccountEmail = jobsEnv("JOBS_INVOKER_SERVICE_ACCOUNT");
  const audience = jobsEnv("JOBS_OIDC_AUDIENCE");
  if (!queue || !url || !serviceAccountEmail || !audience) throw new Error("ジョブのキューの設定がありません");

  auth ??= new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
  const client = await auth.getClient();
  const body = Buffer.from(JSON.stringify(task)).toString("base64");
  const res = await client.request({
    url: `https://cloudtasks.googleapis.com/v2/${queue}/tasks`,
    method: "POST",
    data: {
      task: {
        name: `${queue}/tasks/job-${task.jobId}-${task.seq}-${task.attempt}${task.nonce ? `-${task.nonce}` : ""}`,
        httpRequest: {
          httpMethod: "POST",
          url,
          headers: { "Content-Type": "application/json" },
          body,
          oidcToken: { serviceAccountEmail, audience },
        },
      },
    },
    validateStatus: (status) => (status >= 200 && status < 300) || status === 409,
  });
  // 409 は同じ名前のタスクがすでにある（同じ一歩を積み直した）。成功として扱う
  void res;
}
