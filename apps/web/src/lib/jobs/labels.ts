import type { BackgroundJobStatus } from "@/generated/prisma/client";
import { isLineJobType } from "./line-job-types";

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

/** ジョブの種類の言葉（一覧の「内容」） */
export function jobTypeLabel(type: string, exportLabel: string | undefined): string {
  if (type === "line_broadcast") return "LINE の一斉送信";
  if (type === "survey_send") return "アンケートの送信";
  if (type === "survey_remind") return "アンケートのリマインド";
  return exportLabel ?? type;
}

/** 状態の言葉。LINE で送るジョブの「作成中」は「送信中」と出す */
export function jobStatusLabel(type: string, status: BackgroundJobStatus): string {
  if (isLineJobType(type) && status === "running") return "送信中";
  return JOB_STATUS_LABELS[status];
}

/** LINE で送るジョブ（一斉送信・アンケート）が止まった理由（pause_reason）。次にすることが分かるように書く */
export const BROADCAST_REASON_LABELS: Record<string, string> = {
  quota_exceeded:
    "今月の LINE の送信数の残りが、送る人数より少ないため、1 通も送らずに止めました。LINE の管理画面で上限を確かめてから再開してください。",
  // 送っている途中で LINE が当月の上限を返したとき（受付済みの人がいる）
  quota_exceeded_midway:
    "送っている途中で、今月の LINE の送信数の上限に達したため止めました。受付済みの人の分は LINE が受け付けています。上限を確かめてから再開すると、続きの人だけに送ります。",
  line_auth_error: "LINE の接続の設定が正しくないため、送信を止めました。管理者に連絡してください。",
  line_not_configured: "LINE の接続の設定がないため、送信を止めました。管理者に連絡してください。",
  paused_by_user: "一時停止しています。再開すると、続きから送ります。",
  resend_ready: "要確認の相手を送り直す準備ができました。再開すると送ります。",
  creator_not_allowed: "作成した人の LINE の送信の権限が外れたため、送信を止めました。",
  scope_changed:
    "作成した人の見てよい範囲が変わったため、送信を止めました。まだ送っていなかった人には送っていません。新しく送信すると、受付済みの人にも二重に届くので、送信対象を見直してください。",
  cancelled_by_user: "取り消しました。まだ送っていなかった相手には送りません。",
  paused_too_long: "一時停止のまま 30 日を超えたため、取り消しました。",
  survey_unavailable: "アンケートが削除されたか、下書きに戻されたため、送信を止めました。まだ送っていなかった人には送っていません。",
};
/**
 * アンケートのジョブで言葉を変える理由。アンケートは送信済みの人を除いて送るので、二重に届く心配は書かない
 */
export const SURVEY_REASON_LABELS: Record<string, string> = {
  scope_changed:
    "作成した人の見てよい範囲が変わったため、送信を止めました。まだ送っていなかった人には送っていません。もう一度送ると、まだ受け付けられていない人にだけ送ります。",
};
export const SURVEY_FAILURE_FALLBACK =
  "送信が進まなくなったため止めました。まだ送っていなかった人（送らなかった）には送っていません。もう一度送ると、まだ受け付けられていない人にだけ送ります。要確認の人は、下の一覧で確かめてください。";

/** 上にない理由（何度も失敗した・進まなくなった）のときの言葉 */
export const BROADCAST_FAILURE_FALLBACK =
  "送信が進まなくなったため止めました。まだ送っていなかった人（送らなかった）には送っていません。新しく送信すると、受付済みの人にも二重に届くので、送信対象を見直してください。要確認の人は、下の一覧で確かめてください。";

/** 送信先の状態の言葉 */
export const RECIPIENT_STATUS_LABELS: Record<string, string> = {
  pending: "未送信",
  sending: "送信中",
  sent: "受付済み",
  failed: "失敗",
  unknown: "要確認",
  skipped: "送らなかった",
};

/** 送信先の理由（error_code）の言葉 */
export const RECIPIENT_ERROR_LABELS: Record<string, string> = {
  rejected: "LINE が受け付けませんでした（ブロック・退会など）",
  not_eligible: "送る前に対象から外れました",
  expired: "結果が分からないまま時間が過ぎました",
  batch_changed: "まとめて送った相手の一部が削除されたため、届いたか確かめられません",
  stopped: "送信を止めたときに、結果が分かっていませんでした",
  cancelled: "取り消しました",
  marked_delivered: "届いていたと確かめました",
};

/** ジョブの操作を断った理由（操作の後に ?op_error= で返す） */
export type BroadcastOpError = "rate_limited" | "not_allowed_now" | "scope_mismatch" | "survey_job_running";
export const BROADCAST_OP_ERROR_LABELS: Record<BroadcastOpError, string> = {
  rate_limited: "短い間に続けて送信しています。1 分ほど待ってから、もう一度押してください。",
  not_allowed_now: "状態が変わったため、この操作はできませんでした。画面の今の状態を確かめてください。",
  scope_mismatch: "あなたの見てよい範囲が、この送信を作ったときの範囲と違うため、操作できません。",
  survey_job_running: "同じアンケートの別の送信（またはリマインド）が動いているため、操作できません。終わってから、もう一度押してください。",
};

/** ジョブの操作（?op_done= で済んだことを知らせる） */
export type BroadcastOp = "pause" | "resume" | "cancel" | "retry_failed" | "mark_delivered" | "resend_unknown";
export const BROADCAST_OP_DONE_LABELS: Record<BroadcastOp, string> = {
  pause: "一時停止しました。送っている途中のまとまりは送り終えます。",
  resume: "再開しました。続きから送ります。",
  cancel: "取り消しました。",
  retry_failed: "失敗した相手に、もう一度送ります。",
  mark_delivered: "届いていたとして記録しました。",
  resend_unknown: "送り直す相手に入れました。まだ送っていません。「再開する」を押すと送ります。",
};
