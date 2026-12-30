"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { assertCanSendLine, canSendLine } from "@/lib/permissions";
import { describeLineSendError } from "@/lib/line/client";
import { RATE_LIMIT_MESSAGE } from "@/lib/rate-limit";
import { logPermissionDenied } from "@/lib/security-log";
import { createSurveyJob } from "@/lib/jobs/create";
import type { SurveyJobType } from "@/lib/jobs/line-job-types";
import { lockActiveSurveyJob } from "@/lib/jobs/survey-job";
import { canAccessBroadcastJob } from "@/lib/jobs/broadcast-access";
import { isUuid } from "@/lib/uuid";

export type SurveyActionResult = { ok: true } | { ok: false; error: string };
/** 送信・リマインドを始めた結果。始めたらジョブの進み具合のページへ移る */
export type SurveyStartResult = { ok: true; jobId: string } | { ok: false; error: string; runningJobId?: string };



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

  // 送信・リマインドの途中で消すと、送った相手の記録（台帳）も消える。終わるか取り消すまで消さない。
  // ジョブの作成と同じアンケートごとのロックの中で確かめて消す（確かめた後に作られないように）
  await prisma.$transaction(async (tx) => {
    if (await lockActiveSurveyJob(tx, null, id)) return;
    await tx.survey.delete({ where: { id } });
  });
  revalidatePath("/masters/surveys");
  // 動いているジョブがあって消さなかったときは、詳細を読み直して「進み具合を見る」の表示に切り替える
  revalidatePath(`/masters/surveys/${id}`);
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

  // ジョブの作成と同じアンケートごとのロックの中で確かめて戻す
  const refused = await prisma.$transaction(async (tx) => {
    if (await lockActiveSurveyJob(tx, null, id)) return "送信・リマインドのジョブが終わっていないため、下書きには戻せません";
    if ((await tx.surveyRecipient.count({ where: { survey_id: id } })) > 0) return "送信済みのため下書きには戻せません";
    await tx.survey.update({ where: { id }, data: { status: "draft" } });
    return null;
  });
  if (refused) return { ok: false, error: refused };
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
 * FR036: アンケートの案内（LIFF のリンク）の送信・未回答者へのリマインドを始める（ADR-0003 の 4 つ目）。
 * ここでは送らない。ジョブを作って裏で送り、画面は進み具合のページへ移る。
 * - 送信: タグで絞り込んだ、まだ送っていない応募者（LINE 機能は新卒のみ。FR115）
 * - リマインド: 受付済みで回答が無く、案内やリマインドから 1 時間たった応募者
 * クライアントから直接呼ぶので、失敗は例外にせず { ok: false } で返す。
 */
async function startSurveyJob(type: SurveyJobType, surveyId: string, formData: FormData): Promise<SurveyStartResult> {
  const staff = await getCurrentStaff();
  if (!staff) return { ok: false, error: "ログインが必要です" };
  if (!canSendLine(staff)) {
    await logPermissionDenied({ staffId: staff.id, permission: "send_line", targetType: "Survey" });
    return { ok: false, error: "LINE を送信する権限がありません" };
  }
  if (!isUuid(surveyId)) return { ok: false, error: "アンケートが見つかりません" };

  const survey = await prisma.survey.findUnique({ where: { id: surveyId }, select: { title: true, status: true } });
  if (!survey) return { ok: false, error: "アンケートが見つかりません" };
  if (survey.status !== "published") {
    return { ok: false, error: type === "survey_send" ? "公開してから送信してください" : "公開中のアンケートだけリマインドできます" };
  }

  let liffUrl: string;
  try {
    liffUrl = buildLiffUrl(surveyId);
  } catch (e) {
    return { ok: false, error: describeLineSendError(e) };
  }

  const tagRaw = type === "survey_send" ? String(formData.get("tag_id") ?? "") : "";
  if (tagRaw && !isUuid(tagRaw)) return { ok: false, error: "送信対象のタグを選び直してください" };
  const idempotencyKey = String(formData.get("idempotency_key") ?? "");
  if (!isUuid(idempotencyKey)) return { ok: false, error: "画面を開き直してから、もう一度送信してください" };

  // 本文は作成時のタイトルで作る（送っている途中でタイトルを変えても、同じ案内を送る）
  const text =
    type === "survey_send"
      ? `アンケート「${survey.title}」にご協力ください。\n${liffUrl}`
      : `【リマインド】アンケート「${survey.title}」にまだご回答いただいていません。\n${liffUrl}`;
  const created = await createSurveyJob(staff, type, { surveyId, text, tagId: tagRaw || null }, idempotencyKey);
  if (created.ok) {
    revalidatePath(`/masters/surveys/${surveyId}`);
    return { ok: true, jobId: created.jobId };
  }
  switch (created.reason) {
    case "rate_limited":
      return { ok: false, error: RATE_LIMIT_MESSAGE.line_broadcast };
    case "no_recipients":
      return {
        ok: false,
        error:
          type === "survey_send"
            ? "送信できる相手がいません（対象の全員に送信済みか、送信中です）"
            : "リマインドできる相手がいません（未回答で、案内やリマインドを送ってから 1 時間たった相手がいません）",
      };
    case "running": {
      const name = type === "survey_send" ? "送信" : "リマインド";
      // 見られないジョブ（範囲の限られた人から見た、ほかの担当者のジョブ）は ID もリンクも返さない
      const running = await prisma.backgroundJob.findUnique({ where: { id: created.jobId }, select: { type: true, created_by: true } });
      if (!running || !canAccessBroadcastJob(staff, running)) {
        return { ok: false, error: `ほかの担当者のこのアンケートの${name}が、まだ終わっていません。終わるまで待つか、管理者に確認してください` };
      }
      return { ok: false, error: `このアンケートの${name}が、まだ終わっていません`, runningJobId: created.jobId };
    }
    default:
      return { ok: false, error: "画面を開き直してから、もう一度送信してください" };
  }
}

export async function startSurveySend(surveyId: string, formData: FormData): Promise<SurveyStartResult> {
  return startSurveyJob("survey_send", surveyId, formData);
}

export async function startSurveyRemind(surveyId: string, formData: FormData): Promise<SurveyStartResult> {
  return startSurveyJob("survey_remind", surveyId, formData);
}
