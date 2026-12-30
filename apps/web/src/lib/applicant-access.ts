import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { isRestrictedToOwnApplicants, restrictedPositionType } from "@/lib/permissions";
import { logPermissionDenied } from "@/lib/security-log";
import { isUuid } from "@/lib/uuid";

type Staff = Parameters<typeof restrictedPositionType>[0] & { id: string };

/**
 * スタッフが見てよい応募者に絞る条件（FR086 面接官は担当の応募者だけ、FR095 職種区分）。
 * 応募者の詳細画面と同じ条件。ファイルの配信と、応募者を扱う更新の操作（Server Action）で使う。
 */
export function accessibleApplicantWhere(staff: Staff): Prisma.ApplicantWhereInput {
  const conditions: Prisma.ApplicantWhereInput[] = [];
  if (isRestrictedToOwnApplicants(staff)) conditions.push({ selection: { assigned_to: staff.id } });
  const positionType = restrictedPositionType(staff);
  if (positionType) {
    // 職種区分が未設定の応募者は全員が見られる
    conditions.push({ OR: [{ position_type: positionType }, { position_type: null }] });
  }
  return { AND: conditions };
}

/**
 * accessibleApplicantWhere と同じ条件の SQL（Prisma の where で書けない集計で使う）。
 * applicant は "Applicant" の別名。条件を変えるときは、accessibleApplicantWhere と一緒に変える。
 */
export function accessibleApplicantSql(staff: Staff, applicant: string): Prisma.Sql {
  const a = Prisma.raw(`"${applicant.replace(/"/g, "")}"`);
  const conditions: Prisma.Sql[] = [];
  if (isRestrictedToOwnApplicants(staff)) {
    conditions.push(
      Prisma.sql`EXISTS (SELECT 1 FROM "Selection" s WHERE s.applicant_id = ${a}.id AND s.assigned_to = ${staff.id}::uuid)`
    );
  }
  const positionType = restrictedPositionType(staff);
  if (positionType) {
    conditions.push(Prisma.sql`(${a}.position_type = ${positionType}::position_type OR ${a}.position_type IS NULL)`);
  }
  return conditions.length ? Prisma.join(conditions, " AND ") : Prisma.sql`TRUE`;
}

/** 拒否したときに投げる例外の文。存在するかどうかを知らせないため、見つからないときと同じ文にする。 */
export const APPLICANT_ACCESS_DENIED = "対象の応募者が見つからないか、操作する権限がありません";

/** スタッフがその応募者を扱ってよいか。id の形が違えば false。 */
export async function canAccessApplicant(staff: Staff, applicantId: string): Promise<boolean> {
  if (!isUuid(applicantId)) return false;
  const count = await prisma.applicant.count({
    where: { AND: [{ id: applicantId }, accessibleApplicantWhere(staff)] },
  });
  return count === 1;
}

/** 扱ってよくなければ permission.denied を記録して例外を投げる（更新の操作の先頭で呼ぶ）。 */
export async function assertApplicantAccessible(staff: Staff, applicantId: string): Promise<void> {
  if (await canAccessApplicant(staff, applicantId)) return;
  await logPermissionDenied({
    staffId: staff.id,
    permission: "applicant_access",
    targetType: "Applicant",
    targetId: isUuid(applicantId) ? applicantId : undefined,
  });
  throw new Error(APPLICANT_ACCESS_DENIED);
}

/**
 * 選考（Selection）の id のすべてについて、その応募者を扱ってよいか確かめる。1 つでも駄目なら、
 * permission.denied を記録して例外を投げる（一部だけ更新しない）。
 */
export async function assertSelectionsAccessible(staff: Staff, selectionIds: string[]): Promise<void> {
  const ids = [...new Set(selectionIds)];
  const allValid = ids.length > 0 && ids.every(isUuid);
  const count = allValid
    ? await prisma.selection.count({
        where: { id: { in: ids }, applicant: accessibleApplicantWhere(staff) },
      })
    : 0;
  if (allValid && count === ids.length) return;
  await logPermissionDenied({
    staffId: staff.id,
    permission: "applicant_access",
    targetType: "Selection",
    // 1 件のときだけ id を残す（一括のときは件数が多くなりうるので残さない）
    targetId: ids.length === 1 && isUuid(ids[0]) ? ids[0] : undefined,
  });
  throw new Error(APPLICANT_ACCESS_DENIED);
}
