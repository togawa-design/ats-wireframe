"use server";

import { revalidatePath } from "next/cache";
import { toSearchTerms } from "@/lib/search-term";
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
import { parseJstDateTimeLocal } from "@/lib/jst";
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
  // 画面の入力は時差を持たないので、日本時間として読む（サーバーの時刻の設定に左右されない）
  const scheduledAt = parseJstDateTimeLocal(scheduledAtRaw);
  if (!scheduledAt) throw new Error("面接予定日時が不正です");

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
      scheduled_at: scheduledAt,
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
  // 空白で区切った語を、どれも含む応募者を探す（「山田 太郎」で姓と名にまたがって当たる）。
  // 語ごとに、氏名・カナかメールに含まれるか。検索専用の列で pg_bigm の索引を使う（ADR-0002）
  const terms = toSearchTerms(query);
  if (terms.length === 0) return { ok: true, candidates: [] };
  const selections = await prisma.selection.findMany({
    where: {
      applicant: {
        AND: [
          accessibleApplicantWhere(staff),
          ...terms.map((term) => ({
            OR: [{ search_name: { contains: term } }, { search_email: { contains: term } }],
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
