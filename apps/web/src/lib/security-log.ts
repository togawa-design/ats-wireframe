import "server-only";
import { createHash } from "node:crypto";
import { headers } from "next/headers";
import { clientIpFromForwardedFor } from "@/lib/client-ip";

/**
 * 全社の監視ルール §3.2 の構造化ログ（アプリログ）を標準出力に JSON 1 行で書く。
 * Cloud Run では Cloud Logging が JSON を解析し、severity・各フィールドで検索・集計できる。
 *
 * 監査ログ（AuditLog テーブル, FR088）は「誰が何をしたか」を画面で見るための記録で、staff_id が必須。
 * ログイン失敗のように担当者が特定できない事象はこちらにだけ出す。
 *
 * MUST NOT: パスワード・トークン・API キー・氏名・電話・メールアドレスを渡さないこと。
 * 利用者の ID は uid としてハッシュ化して出す。
 */

export type SecurityEvent =
  // 認証
  | "auth.login"
  | "auth.logout"
  | "auth.failed"
  // 権限拒否（permission-denied）
  | "permission.denied"
  // 回数の制限で断った
  | "rate.limited"
  // データのエクスポート
  | "data.exported"
  // 管理者操作（ユーザー管理）
  | "staff.invited"
  | "staff.role_changed"
  | "staff.position_access_changed"
  | "staff.activated"
  | "staff.deactivated"
  // 業務上の重要操作（監査ログと同じ事象）
  | "selection.status_changed"
  | "selection.offered"
  | "selection.accepted"
  | "line.sent"
  | "applicant.edited"
  | "applicant.deleted"
  // 設定の変更
  | "settings.business_hours_changed"
  // 裏で動かす処理（ADR-0003）
  | "job.finished"
  | "job.failed"
  | "job.paused"
  | "job.cancelled"
  | "job.operated"
  | "job.stalled"
  | "job.enqueue_failed"
  | "job.sweeper_ran"
  // メンテナンスモード（ADR-0004）
  | "maintenance.bypass_used"
  // メンテナンス中の LINE の受信（ADR-0004 の 4 節）
  | "line.inbox_stored"
  | "line.inbox_imported"
  | "line.inbox_failed"
  | "line.webhook_rejected";

export type SecurityLogEntry = {
  event: SecurityEvent;
  result: "success" | "failure";
  /** 人が読む短い説明。個人情報を入れない */
  message: string;
  /** 省略時: failure なら WARNING、success なら INFO */
  severity?: "INFO" | "NOTICE" | "WARNING" | "ERROR";
  /** 操作した担当者の ID（Staff.id）。ハッシュ化して uid に出す */
  staffId?: string;
  /** 失敗の理由（例: invalid_token, not_registered）。機械で集計できる短い値にする */
  reason?: string;
  /** 権限拒否のとき: 求められた権限（例: manage, admin） */
  permission?: string;
  /** 操作の対象（例: Staff, /users）。個人を特定できる値は入れない */
  targetType?: string;
  targetId?: string;
  /** 業務時間外の操作か（監視で使う） */
  outsideBusinessHours?: boolean;
  /** 送信などをまとめて行ったときの成功・失敗の件数（失敗の割合で通知できるように、文とは別に出す） */
  succeeded?: number;
  failed?: number;
  /** 裏で動かす処理の種類・ID・対象の件数（ADR-0003 の監視の項目） */
  jobType?: string;
  jobId?: string;
  total?: number;
  /** LINE の受信の取り込み（ADR-0004）: 記録済みで除いた件数・応募者がいない件数・時間の枠で打ち切ったか・残った一番古いものの経過時間 */
  duplicate?: number;
  skipped?: number;
  truncated?: boolean;
  oldestFailedHours?: number;
};

/** 利用者の ID を、照合はできるが元に戻せない値にする（ルール §3.2 の「uid（ハッシュ可）」）。 */
export function hashId(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 16);
}

/** リクエストのヘッダーから ip と requestId を取る。リクエストの外（テスト等）では空を返す。 */
async function requestContext(): Promise<{ ip?: string; requestId?: string }> {
  try {
    const h = await headers();
    const ip = h.has("x-forwarded-for") ? clientIpFromForwardedFor(h.get("x-forwarded-for")) : undefined;
    // Cloud Run は X-Cloud-Trace-Context: TRACE_ID/SPAN_ID;o=1 を付ける
    const trace = h.get("x-cloud-trace-context")?.split("/")[0];
    const requestId = h.get("x-request-id") || trace || undefined;
    return { ip, requestId };
  } catch {
    return {};
  }
}

/** 構造化ログを 1 行出す。ログ出力の失敗で本来の処理を止めないよう、例外は投げない。 */
export async function logSecurityEvent(entry: SecurityLogEntry): Promise<void> {
  try {
    const { ip, requestId } = await requestContext();
    const line = {
      severity: entry.severity ?? (entry.result === "failure" ? "WARNING" : "INFO"),
      message: entry.message,
      event: entry.event,
      result: entry.result,
      uid: entry.staffId ? hashId(entry.staffId) : undefined,
      reason: entry.reason,
      permission: entry.permission,
      targetType: entry.targetType,
      targetId: entry.targetId,
      outsideBusinessHours: entry.outsideBusinessHours,
      succeeded: entry.succeeded,
      failed: entry.failed,
      jobType: entry.jobType,
      jobId: entry.jobId,
      total: entry.total,
      duplicate: entry.duplicate,
      skipped: entry.skipped,
      truncated: entry.truncated,
      oldestFailedHours: entry.oldestFailedHours,
      requestId,
      ip,
    };
    console.log(JSON.stringify(line));
  } catch {
    // ログが出せなくても業務処理は続ける
  }
}

/** 権限拒否を記録する（ページ・API・Server Action の権限チェックで拒否したとき）。 */
export function logPermissionDenied(params: {
  staffId?: string;
  permission: string;
  /** 権限そのものではない理由で断ったとき（例: cross_site） */
  reason?: string;
  targetType?: string;
  targetId?: string;
}): Promise<void> {
  return logSecurityEvent({
    event: "permission.denied",
    result: "failure",
    message: "権限の無い操作を拒否しました",
    ...params,
  });
}

/** 認証失敗を記録する。reason は invalid_token / not_registered などの短い値。 */
export function logAuthFailed(params: {
  reason: string;
  staffId?: string;
  targetType?: string;
}): Promise<void> {
  return logSecurityEvent({
    event: "auth.failed",
    result: "failure",
    message: "認証に失敗しました",
    ...params,
  });
}
