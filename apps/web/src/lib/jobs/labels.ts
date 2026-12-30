import type { BackgroundJobStatus } from "@/generated/prisma/client";

/** 画面に出す状態の言葉 */
export const JOB_STATUS_LABELS: Record<BackgroundJobStatus, string> = {
  queued: "順番待ち",
  running: "作成中",
  paused: "一時停止",
  completed: "完了",
  failed: "失敗",
  cancelled: "取り消し",
};

/** 状態のバッジの種類（デザインのルール: 動いているものは default、弱い状態は outline） */
export const JOB_STATUS_BADGE: Record<BackgroundJobStatus, "default" | "secondary" | "outline" | "destructive"> = {
  queued: "outline",
  running: "default",
  paused: "outline",
  completed: "secondary",
  failed: "destructive",
  cancelled: "outline",
};

/** 止まった理由の言葉（短い分類から）。次にすることが分かるように書く */
export const JOB_FAILURE_LABELS: Record<string, string> = {
  creator_not_allowed: "あなたの書き出しの権限が外れたため、作成を止めました。",
  scope_changed: "あなたの見てよい範囲が変わったため、作成を止めました。もう一度書き出してください。",
  not_configured: "書き出しの保存先が設定されていないため、作成できませんでした。管理者に連絡してください。",
  applicant_deleted_during_export: "作成中に応募者の削除が続いたため、作成を止めました。もう一度書き出してください。",
};
/** 上にない理由（種類が分からない・何度も失敗した・進まなくなった）のときの言葉 */
export const JOB_FAILURE_FALLBACK = "作成に失敗しました。もう一度書き出してください。";

/** ダウンロードできなかった理由（ダウンロードの経路が ?download_error= で返す） */
export type DownloadError = "forbidden" | "scope_changed" | "not_ready" | "expired" | "deleted" | "rate_limited";
export const DOWNLOAD_ERROR_LABELS: Record<DownloadError, string> = {
  forbidden: "あなたの書き出しの権限が外れたため、ダウンロードできません。",
  scope_changed: "あなたの見てよい範囲が変わったため、このファイルは開けません。もう一度書き出してください。",
  not_ready: "まだ作成が終わっていません。終わるとダウンロードできます。",
  expired: "保存期間が過ぎたため、ファイルは消えました。もう一度書き出してください。",
  deleted: "作成した後に応募者の削除があったため、このファイルは開けません。もう一度書き出してください。",
  rate_limited: "書き出しの回数の上限（1 時間に 10 回。ダウンロードも数えます）に達しました。時間をおいてから、もう一度ダウンロードしてください。",
};

export function isJobActive(status: BackgroundJobStatus): boolean {
  return status === "queued" || status === "running";
}

/** 書き出しのファイルの保存期間が過ぎたか（ダウンロードの経路と同じ判定） */
export function isExportExpired(expiresAt: Date | null): boolean {
  return expiresAt !== null && expiresAt.getTime() <= Date.now();
}
