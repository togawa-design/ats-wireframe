import "server-only";

/**
 * 裏で動かす処理（ADR-0003）の設定。値はすべて環境変数から読む（秘密は含まない）。
 *
 * - JOBS_QUEUE_MODE: cloud-tasks（本番）か direct（手元・E2E。ワーカーの処理を同じプロセスで直接呼ぶ）。
 *   省略時は、Firebase のエミュレーターを使っていれば direct、そうでなければ cloud-tasks
 * - JOBS_EXPORT_QUEUE: 書き出しのキューの名前（projects/<p>/locations/<l>/queues/<q>）
 * - JOBS_WORKER_URL: Cloud Tasks が呼ぶワーカーの経路の URL（https://.../api/jobs/worker）
 * - JOBS_INVOKER_SERVICE_ACCOUNT: タスク・スケジュールが OIDC トークンを作るのに使う、呼び出し専用のサービスアカウント
 * - JOBS_OIDC_AUDIENCE: ワーカー・掃除役の経路が受け付ける OIDC トークンの audience（完全に一致させる）
 * - EXPORT_BUCKET: 書き出しのファイルを置く専用の非公開のバケット
 */

export type QueueMode = "cloud-tasks" | "direct";

/** 直接呼ぶ形は、エミュレーターを使う手元・E2E だけ。本番の設定で選ばれたら止める（ADR-0003 の実装の分け方） */
export function queueMode(): QueueMode {
  // Cloud Run（App Hosting の裏も）では K_SERVICE が入る。そこでは直接呼ぶ形を選ばせない
  const emulator = Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST) && !process.env.K_SERVICE;
  const configured = process.env.JOBS_QUEUE_MODE;
  if (configured === "direct") {
    if (!emulator) throw new Error("JOBS_QUEUE_MODE=direct はエミュレーターを使う環境でだけ使えます");
    return "direct";
  }
  if (configured === "cloud-tasks") return "cloud-tasks";
  return emulator ? "direct" : "cloud-tasks";
}

/** 値がなければ null（呼び出し側で「設定がない」として扱う） */
export function jobsEnv(name: "JOBS_EXPORT_QUEUE" | "JOBS_WORKER_URL" | "JOBS_INVOKER_SERVICE_ACCOUNT" | "JOBS_OIDC_AUDIENCE"): string | null {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

/** 占有（lease）の長さ。ワーカーの 1 回の呼び出し（Cloud Tasks の HTTP の期限は既定 10 分）より長くする */
export const LEASE_MS = 15 * 60_000;
/** 失敗して再試行する回数の上限。超えたら failed にする */
export const MAX_ATTEMPTS = 5;
/** 書き出しのファイルを残す時間（ADR-0003 の決定 3: 24 時間） */
export const EXPORT_FILE_TTL_MS = 24 * 60 * 60_000;
/** 順番待ちのまま、これを超えたら止める（キューの停止などで始まらないジョブを、いつまでも残さない） */
export const QUEUED_MAX_WAIT_MS = 24 * 60 * 60_000;
/** 掃除役が「止まっている」とみなすまでの時間 */
export const STALL_MS = 5 * 60_000;
/** 監査ログの時刻（アプリの時計）のずれとコミットの遅れを見込む幅。作成中の応募者の削除の判定に使う */
export const DELETION_CLOCK_MARGIN_MS = 2 * 60_000;
