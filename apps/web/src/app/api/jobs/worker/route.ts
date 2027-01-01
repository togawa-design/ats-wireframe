import { NextResponse } from "next/server";
import { verifyJobsCaller } from "@/lib/jobs/oidc";
import { runJobStep } from "@/lib/jobs/runner";
import { jobsGate } from "@/lib/maintenance/jobs";
import { getMaintenanceSnapshot } from "@/lib/maintenance/state";
import { logAuthFailed } from "@/lib/security-log";
import { isUuid } from "@/lib/uuid";

/**
 * ワーカーの経路（ADR-0003）。Cloud Tasks だけが呼ぶ。ログインの確認の代わりに、
 * 決まったサービスアカウントの OIDC トークンを確かめる（設定がなければ拒否）。
 * 応答の状態で Cloud Tasks の再試行を決める: 2xx は終わり、503・500 は再試行。
 *
 * メンテナンス中か状態を読めないときは、DB に触れず 200 の deferred を返す（ADR-0004 の 5 節）。
 * Cloud Tasks の再試行を使い切らないため。終わった後に掃除役が、回数を増やさずに積み直す。
 */
export async function POST(request: Request) {
  const auth = await verifyJobsCaller(request);
  if (!auth.ok) {
    await logAuthFailed({ reason: auth.reason, targetType: "/api/jobs/worker" });
    return NextResponse.json({ error: "認証が必要です" }, { status: 401 });
  }

  const gate = jobsGate(await getMaintenanceSnapshot());
  if (!gate.run) return NextResponse.json({ result: "deferred" }, { status: 200 });

  const body = (await request.json().catch(() => null)) as { jobId?: unknown; seq?: unknown } | null;
  const jobId = typeof body?.jobId === "string" ? body.jobId : "";
  const seq = body?.seq;
  // 形の違うタスクは再試行しても直らないので、終わりとして返す
  if (!isUuid(jobId) || typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) {
    return NextResponse.json({ result: "skipped" }, { status: 200 });
  }

  const result = await runJobStep(jobId, seq);
  if (result === "busy") return NextResponse.json({ result }, { status: 503 });
  if (result === "retry") return NextResponse.json({ result }, { status: 500 });
  return NextResponse.json({ result }, { status: 200 });
}
