"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import {
  assertCanRecordInterview,
  assertCanDeleteInterview,
  isRestrictedToOwnApplicants,
} from "@/lib/permissions";
import { APPLICANT_ACCESS_DENIED, assertSelectionsAccessible } from "@/lib/applicant-access";
import { isUuid } from "@/lib/uuid";

export async function createInterview(formData: FormData) {
  const staff = await getCurrentStaff();
  if (!staff) throw new Error("ログインが必要です");
  assertCanRecordInterview(staff);

  const selection_id = String(formData.get("selection_id") ?? "");
  // 面接官は自分の面接だけを記録できる（FR086 面接官は担当学生の評価入力のみ）
  const interviewer_id = isRestrictedToOwnApplicants(staff)
    ? staff.id
    : String(formData.get("interviewer_id") ?? "");
  const scheduledAtRaw = String(formData.get("scheduled_at") ?? "");
  if (!selection_id) throw new Error("応募者(選考)を選択してください");
  if (!interviewer_id) throw new Error("面接官を選択してください");
  if (!scheduledAtRaw) throw new Error("面接予定日時を入力してください");

  const scoreRaw = String(formData.get("score") ?? "").trim();
  const notes = String(formData.get("notes") ?? "").trim();

  await assertSelectionsAccessible(staff, [selection_id]);
  if (!isUuid(interviewer_id)) throw new Error("面接官が見つかりません");
  const interviewer = await prisma.staff.findFirst({
    where: { id: interviewer_id, is_active: true, role: { not: "viewer" } },
    select: { id: true },
  });
  if (!interviewer) throw new Error("面接官が見つかりません");

  const selection = await prisma.selection.findUniqueOrThrow({
    where: { id: selection_id },
    select: { current_stage_id: true },
  });

  await prisma.interview.create({
    data: {
      selection_id,
      stage_id: selection.current_stage_id,
      interviewer_id,
      scheduled_at: new Date(scheduledAtRaw),
      score: scoreRaw ? Number(scoreRaw) : null,
      notes: notes || null,
    },
  });

  revalidatePath("/interviews");
}

export async function deleteInterview(id: string) {
  const staff = await getCurrentStaff();
  if (!staff) throw new Error("ログインが必要です");
  assertCanDeleteInterview(staff);
  if (!isUuid(id)) throw new Error(APPLICANT_ACCESS_DENIED);
  const interview = await prisma.interview.findUnique({ where: { id }, select: { selection_id: true } });
  // 見つからないときも、権限が無いときと同じ文にする（存在を知らせない）
  if (!interview) throw new Error(APPLICANT_ACCESS_DENIED);
  await assertSelectionsAccessible(staff, [interview.selection_id]);

  await prisma.interview.delete({ where: { id } });
  revalidatePath("/interviews");
}
