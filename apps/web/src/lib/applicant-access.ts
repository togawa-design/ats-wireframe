import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { isRestrictedToOwnApplicants, restrictedPositionType } from "@/lib/permissions";

type Staff = Parameters<typeof restrictedPositionType>[0] & { id: string };

/**
 * スタッフが見てよい応募者に絞る条件（FR086 面接官は担当の応募者だけ、FR095 職種区分）。
 * 応募者の詳細画面と同じ条件。今はファイルの配信で使う。更新の操作にも、次の作業で同じ条件を入れる。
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
