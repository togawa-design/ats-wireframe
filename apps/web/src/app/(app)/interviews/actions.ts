"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import {
  assertCanRecordInterview,
  assertCanDeleteInterview,
  canRecordInterview,
  isRestrictedToOwnApplicants,
} from "@/lib/permissions";
import { APPLICANT_ACCESS_DENIED, accessibleApplicantWhere, assertSelectionsAccessible } from "@/lib/applicant-access";
import { isUuid } from "@/lib/uuid";
import { logPermissionDenied } from "@/lib/security-log";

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

export type InterviewCandidate = { selectionId: string; label: string };
export type SearchCandidatesResult = { ok: true; candidates: InterviewCandidate[] } | { ok: false; error: string };

/** 面接記録の応募者の候補を、氏名・カナ・メールの一部で探す（最大 20 件）。全員を画面に読み込まないため。 */
const CANDIDATE_LIMIT = 20;

export async function searchInterviewCandidates(query: unknown): Promise<SearchCandidatesResult> {
  const staff = await getCurrentStaff();
  if (!staff) return { ok: false, error: "ログインし直してください" };
  if (!canRecordInterview(staff)) {
    await logPermissionDenied({ staffId: staff.id, permission: "record_interview", targetType: "InterviewCandidates" });
    return { ok: false, error: "面接を記録する権限がありません" };
  }
  if (typeof query !== "string") return { ok: true, candidates: [] };
  // 空白で区切った語を、どれも含む応募者を探す（「山田 太郎」で姓と名にまたがって当たる）。タブ・改行は空白とみなし、ほかの制御文字は除く
  const terms = query.replace(/[\t\n\r]/g, " ").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 50).split(/\s+/).filter(Boolean).slice(0, 3);
  if (terms.length === 0) return { ok: true, candidates: [] };
  const selections = await prisma.selection.findMany({
    where: {
      applicant: {
        AND: [
          accessibleApplicantWhere(staff),
          ...terms.map((q) => ({
            OR: [
              { last_name: { contains: q, mode: "insensitive" as const } },
              { first_name: { contains: q, mode: "insensitive" as const } },
              { last_name_kana: { contains: q, mode: "insensitive" as const } },
              { first_name_kana: { contains: q, mode: "insensitive" as const } },
              { email: { contains: q, mode: "insensitive" as const } },
            ],
          })),
        ],
      },
    },
    select: { id: true, applicant: { select: { last_name: true, first_name: true, email: true } } },
    orderBy: [{ applicant: { created_at: "desc" } }, { id: "desc" }],
    take: CANDIDATE_LIMIT,
  });
  return {
    ok: true,
    candidates: selections.map((s) => ({
      selectionId: s.id,
      label: `${s.applicant.last_name} ${s.applicant.first_name}（${s.applicant.email}）`,
    })),
  };
}
