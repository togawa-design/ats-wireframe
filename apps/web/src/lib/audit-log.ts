import "server-only";
import { headers } from "next/headers";
import { prisma } from "@/lib/prisma";
import type { AuditAction, Prisma } from "@/generated/prisma/client";
import { isOutsideBusinessHoursNow } from "@/lib/business-hours";
import { logSecurityEvent, type SecurityEvent } from "@/lib/security-log";
import { clientIpFromForwardedFor } from "@/lib/client-ip";

/** 監査ログの action を、監視ルール §3.2 の構造化ログの event 名に対応づける。 */
const EVENT_BY_ACTION: Record<AuditAction, SecurityEvent> = {
  login: "auth.login",
  logout: "auth.logout",
  export: "data.exported",
  document_export: "data.exported",
  status_change: "selection.status_changed",
  offer: "selection.offered",
  acceptance: "selection.accepted",
  line_send: "line.sent",
  edit_applicant: "applicant.edited",
  delete_applicant: "applicant.deleted",
  business_hours_change: "settings.business_hours_changed",
};

/** 業務時間外かどうかを構造化ログに付ける操作（security.html の異常検知: export・delete_applicant） */
const OUTSIDE_HOURS_ACTIONS: ReadonlySet<AuditAction> = new Set(["export", "delete_applicant"]);

/** 構造化ログの severity。省略したものは INFO */
const SEVERITY_BY_ACTION: Partial<Record<AuditAction, "NOTICE">> = {
  business_hours_change: "NOTICE",
};

type AuditLogParams = {
  staffId: string;
  action: AuditAction;
  targetType?: string;
  targetId?: string;
  beforeValue?: Prisma.InputJsonValue;
  afterValue?: Prisma.InputJsonValue;
};

/** AuditLog の 1 行の中身を作る。ほかの更新と同じトランザクションで書くときに使う。 */
export async function auditLogData(params: AuditLogParams): Promise<Prisma.AuditLogUncheckedCreateInput> {
  const headersList = await headers();
  const ipAddress = clientIpFromForwardedFor(headersList.get("x-forwarded-for"));
  return {
    staff_id: params.staffId,
    action: params.action,
    target_type: params.targetType,
    target_id: params.targetId,
    before_value: params.beforeValue,
    after_value: params.afterValue,
    ip_address: ipAddress,
  };
}

/** AuditLog に書いたのと同じ事象を、構造化ログにも出す（before/after の値は出さない）。 */
export async function logAuditEvent(params: AuditLogParams): Promise<void> {
  await logSecurityEvent({
    severity: SEVERITY_BY_ACTION[params.action],
    outsideBusinessHours: OUTSIDE_HOURS_ACTIONS.has(params.action) ? await isOutsideBusinessHoursNow() : undefined,
    event: EVENT_BY_ACTION[params.action],
    result: "success",
    message: `監査ログ: ${params.action}`,
    staffId: params.staffId,
    targetType: params.targetType,
    targetId: params.targetId,
  });
}

/**
 * FR088: 重要操作を監査ログ(AuditLog)に記録する。INSERT ONLYで削除・更新は行わない。
 * あわせて同じ事象を構造化ログ（event 付き）にも出す（監視ルール §3.2。before/after の値は出さない）。
 */
export async function recordAuditLog(params: AuditLogParams) {
  await prisma.auditLog.create({ data: await auditLogData(params) });
  await logAuditEvent(params);
}
