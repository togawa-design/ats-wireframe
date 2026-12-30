"use server";

import { randomBytes } from "node:crypto";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { assertApplicantAccessible } from "@/lib/applicant-access";
import { auditLogData, logAuditEvent } from "@/lib/audit-log";
import { getCurrentStaff } from "@/lib/auth";
import { assertCanManage, canAccessPositionType } from "@/lib/permissions";
import { deleteApplicantFiles } from "@/lib/firebase/storage";
import { purgeExportFiles } from "@/lib/jobs/sweeper";
import { logPermissionDenied, logSecurityEvent } from "@/lib/security-log";
import { createDefaultSelection } from "@/lib/selection";
import type { ApplicantType, HireType, PositionType } from "@/generated/prisma/client";

const LINE_TOKEN_EXPIRES_IN_MS = 24 * 60 * 60 * 1000; // 24時間

export async function createApplicant(formData: FormData) {
  const staff = await getCurrentStaff();
  if (!staff) throw new Error("ログインが必要です");
  assertCanManage(staff);

  const last_name = String(formData.get("last_name") ?? "").trim();
  const first_name = String(formData.get("first_name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim();
  if (!last_name || !first_name) throw new Error("氏名を入力してください");
  if (!email) throw new Error("メールアドレスを入力してください");

  const school_id = String(formData.get("school_id") ?? "") || null;
  const graduationYearRaw = String(formData.get("graduation_year") ?? "").trim();
  const applicant_type = String(formData.get("applicant_type") ?? "new_grad") as ApplicantType;
  const hire_type = String(formData.get("hire_type") ?? "new_grad") as HireType;
  const positionTypeRaw = String(formData.get("position_type") ?? "");
  const tagIds = formData.getAll("tag_ids").map(String).filter(Boolean);
  if (positionTypeRaw && positionTypeRaw !== "sogo" && positionTypeRaw !== "gino") {
    throw new Error("職種区分が不正です");
  }
  // 自分が扱えない職種区分の応募者は作れない（FR095）
  if (!canAccessPositionType(staff, (positionTypeRaw || null) as PositionType | null)) {
    await logPermissionDenied({ staffId: staff.id, permission: "applicant_access", targetType: "Applicant" });
    throw new Error("この職種区分の応募者は登録できません");
  }

  const applicant = await prisma.applicant.create({
    data: {
      last_name,
      first_name,
      email,
      school_id,
      graduation_year: graduationYearRaw ? Number(graduationYearRaw) : null,
      applicant_type,
      hire_type,
      position_type: (positionTypeRaw || null) as PositionType | null,
    },
  });

  if (tagIds.length > 0) {
    await prisma.applicantTag.createMany({
      data: tagIds.map((tag_id) => ({
        applicant_id: applicant.id,
        tag_id,
        tagged_by: staff.id,
      })),
    });
  }

  // 応募登録と同時に、デフォルト選考フローの最初のステージでSelectionを作成する。
  await createDefaultSelection(applicant.id);

  revalidatePath("/applicants");
  revalidatePath("/selections");
}

export async function deleteApplicant(id: string) {
  const staff = await getCurrentStaff();
  if (!staff) throw new Error("ログインが必要です");
  assertCanManage(staff);
  await assertApplicantAccessible(staff, id);

  // 削除と監査ログ（security.html の delete_applicant）は同じトランザクションで書く。
  // 消した人の氏名などは監査ログにも残さない（削除の意味がなくなるため）。id だけを残す
  const audit = { staffId: staff.id, action: "delete_applicant", targetType: "Applicant", targetId: id } as const;
  await prisma.$transaction([
    prisma.applicant.delete({ where: { id } }),
    prisma.auditLog.create({ data: await auditLogData(audit) }),
  ]);
  // 構造化ログには、業務時間外かどうかも付く（logAuditEvent の中で判定。失敗しても例外にならない）
  await logAuditEvent(audit);

  // ファイルは DB の削除の後に消す。先に消すと、DB の削除が失敗したときに書類だけが失われる。
  // 消せなかったときは ERROR のログを残し、削除そのものは成功として扱う（DB からは消えている）
  try {
    await deleteApplicantFiles(id);
  } catch {
    await logSecurityEvent({
      event: "applicant.deleted",
      result: "failure",
      severity: "ERROR",
      reason: "file_cleanup_failed",
      message: "応募者は削除したが、書類のファイルを消せませんでした（手で消す必要あり）",
      staffId: staff.id,
      targetType: "Applicant",
      targetId: id,
    });
  }
  // 裏で作った書き出しのファイルに、消した人が残らないようにすべて消す（ADR-0003）。
  // 作成中のものは、作り終えたときに削除を確かめて作り直す
  try {
    await purgeExportFiles();
  } catch {
    await logSecurityEvent({
      event: "applicant.deleted",
      result: "failure",
      severity: "ERROR",
      reason: "export_cleanup_failed",
      message: "応募者は削除したが、書き出しのファイルを消せませんでした（手で消す必要あり）",
      staffId: staff.id,
      targetType: "Applicant",
      targetId: id,
    });
  }
  revalidatePath("/applicants");
}

/** LINE友だち登録・紐付け用のワンタイムトークンを発行する(FR030)。 */
export async function issueLineRegistrationToken(applicantId: string) {
  const staff = await getCurrentStaff();
  if (!staff) throw new Error("ログインが必要です");
  assertCanManage(staff);
  await assertApplicantAccessible(staff, applicantId);

  const token = randomBytes(32).toString("hex");
  const now = new Date();
  // 発行し直したら、前に発行した未使用のリンクは使えなくする（誤って渡したリンクを残さない）
  await prisma.$transaction([
    prisma.lineRegistrationToken.updateMany({
      where: { applicant_id: applicantId, used_at: null },
      data: { used_at: now },
    }),
    prisma.lineRegistrationToken.create({
      data: {
        token,
        applicant_id: applicantId,
        expires_at: new Date(now.getTime() + LINE_TOKEN_EXPIRES_IN_MS),
      },
    }),
  ]);

  revalidatePath("/applicants");
}
