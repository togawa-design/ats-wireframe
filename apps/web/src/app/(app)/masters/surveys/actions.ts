"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { accessibleApplicantWhere } from "@/lib/applicant-access";
import { getCurrentStaff } from "@/lib/auth";
import { assertCanSendLine } from "@/lib/permissions";
import { sendTextMessage, describeLineSendError } from "@/lib/line/client";
import { RATE_LIMIT_MESSAGE, RATE_RULES, withRateLimit } from "@/lib/rate-limit";
import { logSecurityEvent } from "@/lib/security-log";

/** 同じ相手にリマインドを続けて送らない間隔 */
const REMIND_INTERVAL_MS = 60 * 60_000;

/** 送信の結果（件数）を構造化ログに残す（監査ログは送る前に書いているので、結果はこちら） */
async function logSendFinished(staffId: string, surveyId: string, kind: "send" | "remind", succeeded: number, failed: number) {
  await logSecurityEvent({
    event: "line.sent",
    result: failed > 0 ? "failure" : "success",
    severity: failed > 0 ? "WARNING" : "INFO",
    reason: failed > 0 ? "partial_failure" : undefined,
    message: `アンケートの${kind === "send" ? "送信" : "リマインド"}を終えました（成功 ${succeeded} 件・失敗 ${failed} 件）`,
    staffId,
    targetType: "Survey",
    targetId: surveyId,
    succeeded,
    failed,
  });
}

export type SurveyActionResult = { ok: true } | { ok: false; error: string };
export type SurveySendResult =
  | { ok: true; successCount: number; failureCount: number; total: number }
  | { ok: false; error: string };

export type SurveyQuestionType = "text" | "single_choice" | "multi_choice";
export type SurveyQuestion = {
  id: string;
  type: SurveyQuestionType;
  label: string;
  options?: string[];
};

const QUESTION_TYPES: SurveyQuestionType[] = ["text", "single_choice", "multi_choice"];

/** FR036: アンケートを下書きとして作成する。 */
export async function createSurvey(formData: FormData): Promise<SurveyActionResult> {
  const staff = await getCurrentStaff();
  if (!staff) throw new Error("ログインが必要です");
  assertCanSendLine(staff);

  const title = String(formData.get("title") ?? "").trim();
  const description = String(formData.get("description") ?? "").trim();
  if (!title) return { ok: false, error: "タイトルを入力してください" };

  const questionCount = Number(formData.get("question_count") ?? 0);
  if (!Number.isInteger(questionCount) || questionCount < 1) {
    return { ok: false, error: "質問を1つ以上追加してください" };
  }

  const questions: SurveyQuestion[] = [];
  for (let i = 0; i < questionCount; i++) {
    const type = String(formData.get(`question_type_${i}`) ?? "");
    const label = String(formData.get(`question_label_${i}`) ?? "").trim();
    if (!label) return { ok: false, error: `質問${i + 1}の内容を入力してください` };
    if (!QUESTION_TYPES.includes(type as SurveyQuestionType)) {
      return { ok: false, error: `質問${i + 1}の回答形式を選択してください` };
    }

    if (type === "single_choice" || type === "multi_choice") {
      const options = String(formData.get(`question_options_${i}`) ?? "")
        .split("\n")
        .map((o) => o.trim())
        .filter(Boolean);
      if (options.length < 2) {
        return { ok: false, error: `質問${i + 1}の選択肢を2つ以上入力してください` };
      }
      questions.push({ id: `q${i + 1}`, type: type as SurveyQuestionType, label, options });
    } else {
      questions.push({ id: `q${i + 1}`, type: "text", label });
    }
  }

  await prisma.survey.create({
    data: { title, description: description || null, questions, status: "draft" },
  });

  revalidatePath("/masters/surveys");
  return { ok: true };
}

export async function deleteSurvey(id: string) {
  const staff = await getCurrentStaff();
  if (!staff) throw new Error("ログインが必要です");
  assertCanSendLine(staff);

  await prisma.survey.delete({ where: { id } });
  revalidatePath("/masters/surveys");
}

/** 公開するとLIFFページから回答を受け付けられるようになり、送信対象にできる。 */
export async function publishSurvey(id: string): Promise<SurveyActionResult> {
  const staff = await getCurrentStaff();
  if (!staff) throw new Error("ログインが必要です");
  assertCanSendLine(staff);

  await prisma.survey.update({ where: { id }, data: { status: "published" } });
  revalidatePath("/masters/surveys");
  revalidatePath(`/masters/surveys/${id}`);
  return { ok: true };
}

/** 送信済みの相手がいる場合、回答との整合性が崩れるため下書きには戻せない。 */
export async function unpublishSurvey(id: string): Promise<SurveyActionResult> {
  const staff = await getCurrentStaff();
  if (!staff) throw new Error("ログインが必要です");
  assertCanSendLine(staff);

  const recipientCount = await prisma.surveyRecipient.count({ where: { survey_id: id } });
  if (recipientCount > 0) {
    return { ok: false, error: "送信済みのため下書きには戻せません" };
  }

  await prisma.survey.update({ where: { id }, data: { status: "draft" } });
  revalidatePath("/masters/surveys");
  revalidatePath(`/masters/surveys/${id}`);
  return { ok: true };
}

function buildLiffUrl(surveyId: string): string {
  const liffId = process.env.NEXT_PUBLIC_SURVEY_LIFF_ID;
  if (!liffId) throw new Error("NEXT_PUBLIC_SURVEY_LIFF_ID が設定されていません");
  return `https://liff.line.me/${liffId}?surveyId=${surveyId}`;
}

/**
 * FR036: タグで絞り込んだ応募者にアンケートのLIFFリンクを送信する。
 * 既に送信済みの応募者は対象から除く(再送はremindSurveyで行う)。
 * LINE機能は新卒のみ対象(FR115: 中途は非表示)。
 */
export async function sendSurvey(surveyId: string, formData: FormData): Promise<SurveySendResult> {
  const staff = await getCurrentStaff();
  if (!staff) throw new Error("ログインが必要です");
  assertCanSendLine(staff);

  const survey = await prisma.survey.findUnique({ where: { id: surveyId } });
  if (!survey) return { ok: false, error: "アンケートが見つかりません" };
  if (survey.status !== "published") {
    return { ok: false, error: "公開してから送信してください" };
  }

  let liffUrl: string;
  try {
    liffUrl = buildLiffUrl(surveyId);
  } catch (e) {
    return { ok: false, error: describeLineSendError(e) };
  }

  const tagId = String(formData.get("tag_id") ?? "") || undefined;
  const recipients = await prisma.applicant.findMany({
    where: {
      hire_type: "new_grad",
      line_user_id: { not: null },
      ...(tagId ? { tags: { some: { tag_id: tagId } } } : {}),
      survey_recipients: { none: { survey_id: surveyId } },
      // 送れるのは、自分が見てよい応募者だけ（職種区分・面接官の担当）
      AND: [accessibleApplicantWhere(staff)],
    },
    select: { id: true, line_user_id: true },
  });

  // 回数の制限を確かめ、送る前に監査ログを書く（途中で止まっても、誰が始めたかが残る）。
  // 送信先は送る前に SurveyRecipient を書いて確保する。同じアンケートの送信が並んで動いても、
  // 確保できた相手にだけ送るので、同じ人に 2 回届かない（一意制約で重複を飛ばす）
  const started = await withRateLimit(
    staff,
    RATE_RULES.lineBroadcast,
    (tx) =>
      tx.surveyRecipient.createManyAndReturn({
        data: recipients.map((r) => ({ survey_id: surveyId, applicant_id: r.id })),
        skipDuplicates: true,
        select: { applicant_id: true },
      }),
    // 確保できた相手が 0 件なら、記録せず回数も使わない
    (claimed) =>
      claimed.length === 0
        ? null
        : { targetType: "Survey", targetId: surveyId, afterValue: { kind: "send", recipient_count: claimed.length } }
  );
  if (!started.ok) return { ok: false, error: RATE_LIMIT_MESSAGE.line_broadcast };
  if (started.value.length === 0) {
    return { ok: false, error: "送信できる相手がいません（対象の全員に送信済みか、ほかの送信が進んでいます）" };
  }
  const claimed = new Set(started.value.map((r) => r.applicant_id));
  const targets = recipients.filter((r) => claimed.has(r.id));

  const text = `アンケート「${survey.title}」にご協力ください。\n${liffUrl}`;
  let successCount = 0;
  let failureCount = 0;

  for (const recipient of targets) {
    try {
      // LINEのpush APIはレート制限があるため逐次送信する
      await sendTextMessage(recipient.line_user_id!, text);
      successCount++;
    } catch {
      // 送れなかった相手は確保を外し、次の送信の対象に戻す
      await prisma.surveyRecipient.deleteMany({ where: { survey_id: surveyId, applicant_id: recipient.id } });
      failureCount++;
    }
  }
  await logSendFinished(staff.id, surveyId, "send", successCount, failureCount);

  revalidatePath(`/masters/surveys/${surveyId}`);
  return { ok: true, successCount, failureCount, total: targets.length };
}

/** FR036: 未回答者だけにリマインドを再送する。 */
export async function remindSurvey(surveyId: string): Promise<SurveySendResult> {
  const staff = await getCurrentStaff();
  if (!staff) throw new Error("ログインが必要です");
  assertCanSendLine(staff);

  const survey = await prisma.survey.findUnique({ where: { id: surveyId } });
  if (!survey) return { ok: false, error: "アンケートが見つかりません" };
  if (survey.status !== "published") {
    return { ok: false, error: "公開中のアンケートだけリマインドできます" };
  }

  let liffUrl: string;
  try {
    liffUrl = buildLiffUrl(surveyId);
  } catch (e) {
    return { ok: false, error: describeLineSendError(e) };
  }

  const unresponded = await prisma.surveyRecipient.findMany({
    where: {
      survey_id: surveyId,
      applicant: {
        // 送信と同じく、LINE は新卒・連携済みの応募者だけ（FR115）
        hire_type: "new_grad",
        line_user_id: { not: null },
        survey_responses: { none: { survey_id: surveyId } },
        AND: [accessibleApplicantWhere(staff)],
      },
    },
    include: { applicant: { select: { id: true, line_user_id: true } } },
  });

  // 回数の制限を確かめ、送る前に監査ログを書く（リマインドも送信として記録する）。
  // 送る相手は、送る前に reminded_at を書いて確保する。直近 REMIND_INTERVAL_MS の間にリマインドした相手は除く
  // （リマインドが並んで動いても、同じ人に続けて届かないように）
  const lineUserOf = new Map(unresponded.map((r) => [r.id, r.applicant.line_user_id!]));
  const previousRemindedAt = new Map(unresponded.map((r) => [r.id, r.reminded_at]));
  const claimedAt = new Date();
  const started = await withRateLimit(
    staff,
    RATE_RULES.lineBroadcast,
    (tx) =>
      tx.surveyRecipient.updateManyAndReturn({
        where: {
          id: { in: unresponded.map((r) => r.id) },
          // 案内を送ってから（送信中の確保を含む）1 時間たっていない相手は除く。
          // 数万件の送信の途中でリマインドを押しても、案内より先にリマインドが届かないように
          sent_at: { lt: new Date(Date.now() - REMIND_INTERVAL_MS) },
          OR: [{ reminded_at: null }, { reminded_at: { lt: new Date(Date.now() - REMIND_INTERVAL_MS) } }],
        },
        data: { reminded_at: claimedAt },
        select: { id: true },
      }),
    (claimed) =>
      claimed.length === 0
        ? null
        : { targetType: "Survey", targetId: surveyId, afterValue: { kind: "remind", recipient_count: claimed.length } }
  );
  if (!started.ok) return { ok: false, error: RATE_LIMIT_MESSAGE.line_broadcast };
  if (started.value.length === 0) {
    return { ok: false, error: "リマインドできる相手がいません（案内やリマインドを送ってから 1 時間たっていない相手は除きます）" };
  }
  const targets = started.value;

  const text = `【リマインド】アンケート「${survey.title}」にまだご回答いただいていません。\n${liffUrl}`;
  let successCount = 0;
  let failureCount = 0;

  for (const recipient of targets) {
    try {
      await sendTextMessage(lineUserOf.get(recipient.id)!, text);
      successCount++;
    } catch {
      // 送れなかった相手は reminded_at を元に戻し、すぐ再実行できるようにする（別の送信が書き換えていたら触らない）
      await prisma.surveyRecipient.updateMany({
        where: { id: recipient.id, reminded_at: claimedAt },
        data: { reminded_at: previousRemindedAt.get(recipient.id) ?? null },
      });
      failureCount++;
    }
  }
  await logSendFinished(staff.id, surveyId, "remind", successCount, failureCount);

  revalidatePath(`/masters/surveys/${surveyId}`);
  return { ok: true, successCount, failureCount, total: targets.length };
}
