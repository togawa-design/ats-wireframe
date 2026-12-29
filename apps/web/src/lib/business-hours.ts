import "server-only";
import { prisma } from "@/lib/prisma";
export * from "./business-hours-core";
import { DEFAULT_BUSINESS_HOURS, isWithinBusinessHours, type BusinessHoursValue } from "./business-hours-core";

/** 業務時間の設定を読む。まだ保存されていなければ既定（平日 9〜19 時）。 */
export async function getBusinessHours(): Promise<BusinessHoursValue> {
  const row = await prisma.businessHours.findUnique({ where: { id: 1 } });
  if (!row) return DEFAULT_BUSINESS_HOURS;
  return { weekdays: row.weekdays, startMinute: row.start_minute, endMinute: row.end_minute };
}

/**
 * 今が業務時間外か。設定を読めないときは true（知らせる側に倒す）。例外は投げない
 * （削除の後に呼ぶので、ここで止まるとログやファイルの削除が行われなくなるため）。
 */
export async function isOutsideBusinessHoursNow(now: Date = new Date()): Promise<boolean> {
  try {
    return !isWithinBusinessHours(now, await getBusinessHours());
  } catch {
    return true;
  }
}
