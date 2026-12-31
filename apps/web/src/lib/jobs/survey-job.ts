import "server-only";
import { prisma } from "@/lib/prisma";
import type { BackgroundJob, Prisma } from "@/generated/prisma/client";
import { accessibleApplicantWhere } from "@/lib/applicant-access";
import { REMIND_INTERVAL_MS } from "./config";
import type { SurveyJobType } from "./line-job-types";

/**
 * アンケートの送信・リマインドのジョブ（ADR-0003 の 4 つ目）。
 * 送る仕組み（準備・確保・multicast・リトライキー・一時停止など）は一斉送信と同じ（broadcast-job.ts）。
 * ここにあるのは、アンケートだけの部分: 送信の対象と、送信先の台帳（SurveyRecipient）の確保・解放。
 *
 * - 送信: 送る直前に SurveyRecipient を sending で作って確保する（ほかのジョブが確保した相手には送らない）。
 *   受け付けたら sent、届いたか分からなければ unknown（行を残し、次の送信に入れない）、
 *   受け付けられなかった・送らなかったら行を消す（次の送信の対象に戻す）
 * - リマインド: 受付済み（sent）で回答が無く、案内から 1 時間たち、1 時間以内にリマインドしていない相手。
 *   送る直前に reminded_at を書いて確保し、受け付けられなかった・送らなかったら元に戻す
 */

/** アンケートのジョブの条件（個人情報を入れない。本文は作成時のタイトルと LIFF の URL で作った案内） */
export type SurveyJobParams = { surveyId: string; text: string; tagId: string | null };

type Db = Prisma.TransactionClient | typeof prisma;
type Staff = Parameters<typeof accessibleApplicantWhere>[0];

/** LINE で送れる、見てよい応募者（一斉送信と同じ。新卒・LINE 連携済み・ジョブの作成より前の登録） */
function baseWhere(staff: Staff, tagId: string | null, createdBefore: Date): Prisma.ApplicantWhereInput[] {
  return [
    { hire_type: "new_grad", line_user_id: { not: null }, created_at: { lt: createdBefore } },
    tagId ? { tags: { some: { tag_id: tagId } } } : {},
    accessibleApplicantWhere(staff),
  ];
}

/**
 * 送信の対象。まだ台帳に無い相手（このジョブが確保した行は除外しない。要確認を送り直すときに使う）。
 * jobId を渡さないとき（ジョブを作る前の確認）は、台帳にある相手をすべて除く
 */
export function surveySendWhere(staff: Staff, params: SurveyJobParams, createdBefore: Date, jobId?: string): Prisma.ApplicantWhereInput {
  const others: Prisma.SurveyRecipientWhereInput = jobId
    ? { survey_id: params.surveyId, OR: [{ job_id: null }, { job_id: { not: jobId } }] }
    : { survey_id: params.surveyId };
  return { AND: [...baseWhere(staff, params.tagId, createdBefore), { survey_recipients: { none: others } }] };
}

/** リマインドの対象。受付済みで回答が無く、案内から 1 時間たち、1 時間以内にリマインドしていない相手 */
export function surveyRemindWhere(staff: Staff, params: SurveyJobParams, createdBefore: Date, now = new Date()): Prisma.ApplicantWhereInput {
  const cutoff = new Date(now.getTime() - REMIND_INTERVAL_MS);
  return {
    AND: [
      ...baseWhere(staff, null, createdBefore),
      {
        survey_recipients: {
          some: {
            survey_id: params.surveyId,
            status: "sent",
            sent_at: { lt: cutoff },
            OR: [{ reminded_at: null }, { reminded_at: { lt: cutoff } }],
          },
        },
      },
      { survey_responses: { none: { survey_id: params.surveyId } } },
    ],
  };
}

export function surveyTargetWhere(type: SurveyJobType, staff: Staff, params: SurveyJobParams, createdBefore: Date, jobId?: string) {
  return type === "survey_send" ? surveySendWhere(staff, params, createdBefore, jobId) : surveyRemindWhere(staff, params, createdBefore);
}

function surveyIdOf(job: BackgroundJob): string {
  return (job.params as SurveyJobParams).surveyId;
}

/**
 * 送る直前に台帳を確保する（送信先の行の確保と同じトランザクションで呼ぶ）。確保できた応募者の ID を返す。
 * - 送信: 行を sending で作る。ほかのジョブ・前の送信の行があれば確保しない（このジョブの要確認の行は取り直す）
 * - リマインド: reminded_at を書く。条件（受付済み・未回答・1 時間）を満たさなくなっていれば確保しない
 */
export async function reserveSurveyRecipients(tx: Db, job: BackgroundJob, applicantIds: string[]): Promise<Set<string>> {
  if (applicantIds.length === 0) return new Set();
  const surveyId = surveyIdOf(job);
  const now = new Date();
  if (job.type === "survey_send") {
    const rows = await tx.$queryRaw<{ applicant_id: string }[]>`
      INSERT INTO "SurveyRecipient" (survey_id, applicant_id, status, job_id, sent_at)
      SELECT ${surveyId}::uuid, a, 'sending'::survey_recipient_status, ${job.id}::uuid, ${now}
      FROM unnest(${applicantIds}::uuid[]) AS a
      ON CONFLICT (survey_id, applicant_id) DO UPDATE
        SET status = 'sending'::survey_recipient_status, sent_at = EXCLUDED.sent_at
        WHERE "SurveyRecipient".job_id = ${job.id}::uuid AND "SurveyRecipient".status <> 'sent'::survey_recipient_status
      RETURNING applicant_id`;
    return new Set(rows.map((r) => r.applicant_id));
  }
  const cutoff = new Date(now.getTime() - REMIND_INTERVAL_MS);
  const rows = await tx.$queryRaw<{ applicant_id: string }[]>`
    UPDATE "SurveyRecipient" AS s SET reminded_at = ${now}, reminded_job_id = ${job.id}::uuid
    WHERE s.survey_id = ${surveyId}::uuid
      AND s.applicant_id = ANY(${applicantIds}::uuid[])
      AND s.status = 'sent'::survey_recipient_status
      AND s.sent_at < ${cutoff}
      AND (s.reminded_at IS NULL OR s.reminded_at < ${cutoff})
      AND NOT EXISTS (SELECT 1 FROM "SurveyResponse" r WHERE r.survey_id = s.survey_id AND r.applicant_id = s.applicant_id)
    RETURNING s.applicant_id`;
  return new Set(rows.map((r) => r.applicant_id));
}

/**
 * 受け付けられなかった・送らなかった相手の確保を外す（次の送信・リマインドの対象に戻す）。
 * 送信はこのジョブが作った、受付済みでない行を消す。リマインドはこのジョブが書いた reminded_at を消す
 * （reminded_job_id で見分ける。後から別のジョブが書いた印は消さない）
 */
export async function releaseSurveyRecipients(db: Db, job: BackgroundJob, applicantIds: string[]): Promise<void> {
  if (applicantIds.length === 0) return;
  const surveyId = surveyIdOf(job);
  if (job.type === "survey_send") {
    await db.surveyRecipient.deleteMany({
      where: { survey_id: surveyId, applicant_id: { in: applicantIds }, job_id: job.id, status: { not: "sent" } },
    });
    return;
  }
  await db.surveyRecipient.updateMany({
    where: { survey_id: surveyId, applicant_id: { in: applicantIds }, reminded_job_id: job.id },
    data: { reminded_at: null, reminded_job_id: null },
  });
}

/** 届いたか分からない（送信だけ。行を残して次の送信に入れない） */
export async function markSurveyRecipientsUnknown(db: Db, job: BackgroundJob, applicantIds: string[]): Promise<void> {
  if (job.type !== "survey_send" || applicantIds.length === 0) return;
  await db.surveyRecipient.updateMany({
    where: { survey_id: surveyIdOf(job), applicant_id: { in: applicantIds }, job_id: job.id, status: "sending" },
    data: { status: "unknown" },
  });
}

/** LINE が受け付けた・担当者が届いていたと確かめた（送信だけ。リマインドは確保のときに書いた reminded_at のまま） */
export async function markSurveyRecipientsSent(db: Db, job: BackgroundJob, applicantIds: string[]): Promise<void> {
  if (job.type !== "survey_send" || applicantIds.length === 0) return;
  await db.surveyRecipient.updateMany({
    where: { survey_id: surveyIdOf(job), applicant_id: { in: applicantIds }, job_id: job.id },
    data: { status: "sent" },
  });
}

/**
 * 要確認の相手を送り直す準備（送るのは再開を押したとき）。送信は台帳の行を残したまま（確保のときに取り直す）。
 * リマインドは reminded_at を消して、確保の条件を満たすようにする
 */
export async function prepareSurveyResend(db: Db, job: BackgroundJob, applicantId: string): Promise<void> {
  if (job.type !== "survey_remind") return;
  await db.surveyRecipient.updateMany({
    where: { survey_id: surveyIdOf(job), applicant_id: applicantId, reminded_job_id: job.id },
    data: { reminded_at: null, reminded_job_id: null },
  });
}

/**
 * ジョブを止めた後（取り消し・失敗）に、送信先の状態に台帳を合わせる。行ごとの後始末より件数が多いので、まとめて行う。
 * 対象外・失敗になった相手の確保を外し、要確認になった相手は台帳も要確認にする
 */
export async function syncSurveyRecipientsAfterStop(job: BackgroundJob): Promise<void> {
  const surveyId = surveyIdOf(job);
  if (job.type === "survey_send") {
    await prisma.$executeRaw`
      DELETE FROM "SurveyRecipient" AS s USING "JobRecipient" AS r
      WHERE s.survey_id = ${surveyId}::uuid AND s.job_id = ${job.id}::uuid AND s.status <> 'sent'::survey_recipient_status
        AND r.job_id = ${job.id}::uuid AND r.applicant_id = s.applicant_id
        AND r.status IN ('failed'::job_recipient_status, 'skipped'::job_recipient_status)`;
    await prisma.$executeRaw`
      UPDATE "SurveyRecipient" AS s SET status = 'unknown'::survey_recipient_status
      FROM "JobRecipient" AS r
      WHERE s.survey_id = ${surveyId}::uuid AND s.job_id = ${job.id}::uuid AND s.status = 'sending'::survey_recipient_status
        AND r.job_id = ${job.id}::uuid AND r.applicant_id = s.applicant_id AND r.status = 'unknown'::job_recipient_status`;
    return;
  }
  await prisma.$executeRaw`
    UPDATE "SurveyRecipient" AS s SET reminded_at = NULL, reminded_job_id = NULL
    FROM "JobRecipient" AS r
    WHERE s.survey_id = ${surveyId}::uuid AND s.reminded_job_id = ${job.id}::uuid
      AND r.job_id = ${job.id}::uuid AND r.applicant_id = s.applicant_id
      AND r.status IN ('failed'::job_recipient_status, 'skipped'::job_recipient_status)`;
}

/**
 * アンケートごとのロック（トランザクションの終わりまで）を取り、同じアンケート・同じ種類の動いているジョブを返す。
 * 動いているジョブは、アンケートと種類ごとに 1 つ（ADR-0003）。作成と、終わったジョブの送り直しで使う。
 * type が null なら、送信・リマインドのどちらでも（アンケートの削除・下書きに戻すときに使う）
 */
export async function lockActiveSurveyJob(
  tx: Prisma.TransactionClient,
  type: string | null,
  surveyId: string,
  exceptJobId?: string
): Promise<string | null> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`survey-job:${surveyId}`}, 0))`;
  const running = await tx.backgroundJob.findFirst({
    where: {
      type: type === null ? { in: ["survey_send", "survey_remind"] } : (type as "survey_send" | "survey_remind"),
      target_id: surveyId,
      status: { in: ["queued", "running", "paused"] },
      ...(exceptJobId ? { id: { not: exceptJobId } } : {}),
    },
    select: { id: true },
    orderBy: { created_at: "desc" },
  });
  return running?.id ?? null;
}
