"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { isAdmin } from "@/lib/permissions";
import { auditLogData, logAuditEvent } from "@/lib/audit-log";
import { EARLIEST_START_MINUTE, LATEST_END_MINUTE, getBusinessHours, parseTime } from "@/lib/business-hours";
import { logPermissionDenied } from "@/lib/security-log";

export type UpdateBusinessHoursResult =
  | { ok: true }
  | { ok: false; error: string; field?: "weekdays" | "time" };

/**
 * 業務時間の設定を保存する（管理者のみ）。監視で使う。
 * 画面から直接呼ぶので、入力の誤りは例外にせず { ok: false, error } で返す。
 */
export async function updateBusinessHours(formData: FormData): Promise<UpdateBusinessHoursResult> {
  const staff = await getCurrentStaff();
  if (!staff) return { ok: false, error: "ログインが必要です" };
  if (!isAdmin(staff)) {
    await logPermissionDenied({ staffId: staff.id, permission: "admin", targetType: "BusinessHours" });
    return { ok: false, error: "この操作を行う権限がありません" };
  }

  const rawWeekdays = formData.getAll("weekdays").map(String);
  if (rawWeekdays.some((d) => !/^[0-6]$/.test(d)) || new Set(rawWeekdays).size !== rawWeekdays.length) {
    return { ok: false, error: "業務日の指定が正しくありません", field: "weekdays" };
  }
  const weekdays = rawWeekdays.map(Number).sort((a, b) => a - b);
  if (weekdays.length === 0) return { ok: false, error: "業務日を 1 つ以上選んでください", field: "weekdays" };

  const start = parseTime(String(formData.get("start") ?? ""));
  const end = parseTime(String(formData.get("end") ?? ""));
  if (start === null || end === null) {
    return { ok: false, error: "開始と終了の時刻を正しく入力してください", field: "time" };
  }
  if (start < EARLIEST_START_MINUTE || end > LATEST_END_MINUTE) {
    return { ok: false, error: "時刻は 7:00〜22:00 の範囲で入力してください", field: "time" };
  }
  if (start >= end) return { ok: false, error: "終了は開始より後の時刻にしてください", field: "time" };

  const before = await getBusinessHours();
  const after = { weekdays, startMinute: start, endMinute: end };
  const data = { weekdays, start_minute: start, end_minute: end, updated_by: staff.id };
  // 設定と監査ログ（変更前と変更後の値）は同じトランザクションで書く
  const audit = {
    staffId: staff.id,
    action: "business_hours_change",
    targetType: "BusinessHours",
    beforeValue: before,
    afterValue: after,
  } as const;
  await prisma.$transaction([
    prisma.businessHours.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data }),
    prisma.auditLog.create({ data: await auditLogData(audit) }),
  ]);
  await logAuditEvent(audit);

  revalidatePath("/masters/business-hours");
  return { ok: true };
}
