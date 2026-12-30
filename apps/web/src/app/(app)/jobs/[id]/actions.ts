"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { getCurrentStaff } from "@/lib/auth";
import { auditLogData } from "@/lib/audit-log";
import { RATE_RULES, withRateLimit } from "@/lib/rate-limit";
import { logPermissionDenied, logSecurityEvent } from "@/lib/security-log";
import { isUuid } from "@/lib/uuid";
import { canAccessBroadcastJob } from "@/lib/jobs/broadcast-access";
import { recountBroadcast, type BroadcastCursor, type BroadcastScope } from "@/lib/jobs/broadcast-job";
import { restrictedPositionType } from "@/lib/permissions";
import { enqueueJobStep } from "@/lib/jobs/queue";
import type { BroadcastOp, BroadcastOpError } from "@/lib/jobs/labels";
import { accessibleApplicantWhere } from "@/lib/applicant-access";
import { isSurveyJobType } from "@/lib/jobs/line-job-types";
import { lockActiveSurveyJob, markSurveyRecipientsSent, prepareSurveyResend, type SurveyJobParams } from "@/lib/jobs/survey-job";

/**
 * LINE で送るジョブ（一斉送信・アンケートの送信・リマインド）の操作
 * （ADR-0003: 一時停止・再開・取り消し・失敗した相手へのやり直し・要確認の相手の扱い）。
 * フォームから呼ぶ。結果は進み具合のページへ戻して見せる（断ったときは ?op_error=）。
 * 送ることになる操作（再開・やり直し）は一斉送信の回数の制限に数え、送らない操作は数えない（監査ログの対象を分ける）。
 */

type Op = BroadcastOp;

/** 進み具合のページへ戻す。断ったときは ?op_error=、済んだときは ?op_done=（画面で結果を知らせる） */
function back(jobId: string, error?: BroadcastOpError, done?: Op): never {
  revalidatePath(`/jobs/${jobId}`);
  const query = error ? `?op_error=${error}` : done ? `?op_done=${done}` : "";
  redirect(`/jobs/${jobId}${query}`);
}

/** トランザクションの途中で、ジョブの状態がほかの操作で先に変わった（トランザクションごと戻す） */
class JobChanged extends Error {}
/** 同じアンケート・同じ種類の別のジョブが動いている（動くのは 1 つ。ADR-0003） */
class SurveyJobRunning extends Error {}

/** アンケートのジョブを動かし直す前に、同じアンケート・同じ種類の別のジョブが動いていないか確かめる */
async function assertNoOtherSurveyJob(tx: Prisma.TransactionClient, job: { id: string; type: string; params: Prisma.JsonValue }) {
  if (!isSurveyJobType(job.type)) return;
  if (await lockActiveSurveyJob(tx, job.type, (job.params as SurveyJobParams).surveyId, job.id)) throw new SurveyJobRunning();
}

/** 回数の制限の監査ログの対象（一斉送信は送信履歴、アンケートはアンケート。開始と同じ枠で数える） */
async function rateTargetOf(
  tx: Prisma.TransactionClient,
  job: { id: string; type: string; params: Prisma.JsonValue }
): Promise<{ targetType: "LineBroadcast" | "Survey"; targetId: string | undefined }> {
  if (isSurveyJobType(job.type)) return { targetType: "Survey", targetId: (job.params as SurveyJobParams).surveyId };
  const broadcast = await tx.lineBroadcast.findUnique({ where: { job_id: job.id }, select: { id: true } });
  return { targetType: "LineBroadcast", targetId: broadcast?.id };
}

/** 操作してよいジョブを読む。だめならページへ戻す（他人のジョブは存在しないのと同じ扱い） */
async function loadJob(formData: FormData) {
  const staff = await getCurrentStaff();
  if (!staff) redirect("/login");
  const jobId = String(formData.get("job_id") ?? "");
  if (!isUuid(jobId)) redirect("/jobs");
  const job = await prisma.backgroundJob.findUnique({ where: { id: jobId } });
  if (!job || !canAccessBroadcastJob(staff, job)) {
    if (job) await logPermissionDenied({ staffId: staff.id, permission: "send_line", reason: "not_owner", targetType: "/jobs" });
    redirect("/jobs");
  }
  // 操作する人の見てよい範囲が、ジョブを作ったときの範囲を含むときだけ（ADR-0003 の進み具合の画面）
  const own = restrictedPositionType(staff);
  if (own !== null && own !== ((job.scope as BroadcastScope).positionType ?? null)) {
    await logPermissionDenied({ staffId: staff.id, permission: "send_line", reason: "scope_mismatch", targetType: "/jobs" });
    back(job.id, "scope_mismatch");
  }
  return { staff, job };
}

/** 送らない操作の監査ログの行（回数の制限に数えない対象の種類にする） */
async function operationAudit(staffId: string, jobId: string, op: Op, extra?: Prisma.InputJsonObject) {
  return auditLogData({ staffId, action: "line_send", targetType: "BackgroundJob", targetId: jobId, afterValue: { op, ...extra } });
}

async function logOperated(staffId: string, job: { id: string; type: string }, op: Op) {
  await logSecurityEvent({
    event: "job.operated",
    result: "success",
    reason: op,
    message: "LINE で送るジョブを操作しました",
    staffId,
    jobType: job.type,
    jobId: job.id,
  });
}

async function enqueueOrLog(job: { id: string; type: string; created_by: string }, seq: number) {
  try {
    await enqueueJobStep({ jobId: job.id, seq, attempt: 0, nonce: Date.now() }, job.type as Parameters<typeof enqueueJobStep>[1]);
  } catch {
    await logSecurityEvent({
      event: "job.enqueue_failed",
      result: "failure",
      severity: "ERROR",
      message: "ジョブをキューに積めませんでした（掃除役が積み直す）",
      staffId: job.created_by,
      jobType: job.type,
      jobId: job.id,
    });
  }
}

/** 一時停止（送っている途中のまとまりは送り終える。次のまとまりからは送らない） */
export async function pauseBroadcast(formData: FormData) {
  const { staff, job } = await loadJob(formData);
  const changed = await prisma.$transaction(async (tx) => {
    const updated = await tx.backgroundJob.updateMany({
      where: { id: job.id, status: { in: ["queued", "running"] } },
      data: { status: "paused", pause_reason: "paused_by_user", paused_at: new Date(), next_seq: { increment: 1 }, lease_token: null, lease_until: null },
    });
    if (updated.count > 0) await tx.auditLog.create({ data: await operationAudit(staff.id, job.id, "pause") });
    return updated.count > 0;
  });
  if (!changed) back(job.id, "not_allowed_now");
  await logOperated(staff.id, job, "pause");
  back(job.id, undefined, "pause");
}

/**
 * 再開（一時停止から）。当月の通数を確かめ直し、続きから送る。送ることになるので回数の制限に数える。
 * 再開した時刻を started_at に書く（掃除役の「始まらないまま」の判定の起点）
 */
export async function resumeBroadcast(formData: FormData) {
  const { staff, job } = await loadJob(formData);
  if (job.status !== "paused") back(job.id, "not_allowed_now");
  const cursor = { ...((job.prepare_cursor ?? {}) as BroadcastCursor), quotaChecked: false };
  const started = await withRateLimit(
    staff,
    RATE_RULES.lineBroadcast,
    async (tx) => {
      const updated = await tx.backgroundJob.updateMany({
        where: { id: job.id, status: "paused", updated_at: job.updated_at },
        data: {
          status: "queued",
          pause_reason: null,
          paused_at: null,
          attempts: 0,
          prepare_cursor: cursor,
          started_at: new Date(),
          next_seq: { increment: 1 },
        },
      });
      if (updated.count === 0) return null;
      const fresh = await tx.backgroundJob.findUnique({ where: { id: job.id }, select: { next_seq: true } });
      return { nextSeq: fresh!.next_seq, target: await rateTargetOf(tx, job) };
    },
    (value) => (value ? { ...value.target, afterValue: { op: "resume", job_id: job.id } } : null)
  );
  if (!started.ok) back(job.id, "rate_limited");
  const value = started.value;
  if (!value) back(job.id, "not_allowed_now");
  await enqueueOrLog(job, value.nextSeq);
  back(job.id, undefined, "resume");
}

/** 取り消し。未送信の相手には送らない。送ったかもしれない相手は要確認にする（相手ごとの書き換えは掃除役） */
export async function cancelBroadcast(formData: FormData) {
  const { staff, job } = await loadJob(formData);
  const changed = await prisma.$transaction(async (tx) => {
    const updated = await tx.backgroundJob.updateMany({
      where: { id: job.id, status: { in: ["queued", "running", "paused"] } },
      data: {
        status: "cancelled",
        pause_reason: "cancelled_by_user",
        paused_at: null,
        finished_at: new Date(),
        next_seq: { increment: 1 },
        lease_token: null,
        lease_until: null,
      },
    });
    if (updated.count > 0) await tx.auditLog.create({ data: await operationAudit(staff.id, job.id, "cancel") });
    return updated.count > 0;
  });
  if (!changed) back(job.id, "not_allowed_now");
  // 未送信・送信中の相手の後始末（対象外・要確認にする）は掃除役が裏で行う（40 万人で数秒かかるため、画面の操作の中ではしない）。
  // 取り消したジョブは占有が外れ、ワーカーは動かないので、その間に送られることはない
  await logSecurityEvent({
    event: "job.cancelled",
    result: "success",
    reason: "cancelled_by_user",
    message: "LINE で送るジョブを取り消しました",
    staffId: staff.id,
    jobType: job.type,
    jobId: job.id,
  });
  back(job.id, undefined, "cancel");
}

/** 受け付けられなかった相手（failed）へ、もう一度送る。送ることになるので回数の制限に数える */
export async function retryFailedRecipients(formData: FormData) {
  const { staff, job } = await loadJob(formData);
  if (job.status !== "completed") back(job.id, "not_allowed_now");
  const cursor = { ...((job.prepare_cursor ?? {}) as BroadcastCursor), quotaChecked: false };
  const started = await withRateLimit(
    staff,
    RATE_RULES.lineBroadcast,
    async (tx) => {
      await assertNoOtherSurveyJob(tx, job);
      // 先に相手を未送信に戻す。1 人もいなければ（明細を消した後など）何も変えずに断る
      const rows = await tx.jobRecipient.updateMany({
        where: { job_id: job.id, status: "failed" },
        data: { status: "pending", retry_key: null, batch_size: null, sent_to: null, content: null, first_attempted_at: null, error_code: null },
      });
      if (rows.count === 0) return null;
      const updated = await tx.backgroundJob.updateMany({
        where: { id: job.id, status: "completed", updated_at: job.updated_at },
        data: {
          status: "queued",
          finished_at: null,
          pause_reason: null,
          attempts: 0,
          prepare_cursor: cursor,
          started_at: new Date(),
          next_seq: { increment: 1 },
        },
      });
      if (updated.count === 0) throw new JobChanged();
      const fresh = await tx.backgroundJob.findUnique({ where: { id: job.id }, select: { next_seq: true } });
      return { nextSeq: fresh!.next_seq, count: rows.count, target: await rateTargetOf(tx, job) };
    },
    (value) => (value ? { ...value.target, afterValue: { op: "retry_failed", job_id: job.id, count: value.count } } : null)
  ).catch((e: unknown) => {
    // ジョブの状態が先に変わった。戻した相手もトランザクションごと元に戻る
    if (e instanceof JobChanged) return { ok: true as const, value: null };
    if (e instanceof SurveyJobRunning) return { ok: true as const, value: "survey_job_running" as const };
    throw e;
  });
  if (!started.ok) back(job.id, "rate_limited");
  if (started.value === "survey_job_running") back(job.id, "survey_job_running");
  const value = started.value;
  if (!value) back(job.id, "not_allowed_now");
  await recountBroadcast(job.id);
  await enqueueOrLog(job, value.nextSeq);
  back(job.id, undefined, "retry_failed");
}

/**
 * 要確認（届いたか分からない）の相手を 1 人ずつ扱う。
 * - mark_delivered: 相手に届いていたと確かめた（送らない）
 * - resend_unknown: 届いていなかったと確かめた。未送信に戻し、ジョブを「送り直しの準備ができた」一時停止にする
 *   （送るのは再開を押したとき。自動では送らない: ADR-0003 の決定 4）
 */
export async function resolveUnknownRecipient(formData: FormData) {
  const { staff, job } = await loadJob(formData);
  const recipientId = String(formData.get("recipient_id") ?? "");
  const op = formData.get("op") === "resend_unknown" ? "resend_unknown" : "mark_delivered";
  if (!isUuid(recipientId)) back(job.id, "not_allowed_now");
  // 送り直しは、終わったジョブか一時停止中のジョブだけ（動いている間・取り消した後は受けない）
  if (op === "resend_unknown" && !["completed", "paused", "failed"].includes(job.status)) back(job.id, "not_allowed_now");

  const changed = await prisma.$transaction(async (tx) => {
    // 今も見てよい応募者の行だけ（一覧と同じ条件）
    const row = await tx.jobRecipient.findFirst({
      where: { id: recipientId, job_id: job.id, status: "unknown", applicant: accessibleApplicantWhere(staff) },
      select: { id: true, applicant_id: true, content: true },
    });
    if (!row) return false;
    const updated = await tx.jobRecipient.updateMany({
      where: { id: row.id, status: "unknown" },
      data:
        op === "mark_delivered"
          ? { status: "sent", error_code: "marked_delivered" }
          : { status: "pending", retry_key: null, batch_size: null, sent_to: null, content: null, first_attempted_at: null, error_code: null },
    });
    if (updated.count === 0) return false;
    if (op === "mark_delivered" && isSurveyJobType(job.type)) {
      // アンケートは台帳を受付済みにする（リマインドの対象になる）
      await markSurveyRecipientsSent(tx, job, [row.applicant_id]);
    } else if (op === "mark_delivered") {
      // 届いていたので、応募者の LINE の履歴にも残す（本文は送ったときのもの。multicast は差し込みのない本文）
      const broadcast = await tx.lineBroadcast.findUnique({ where: { job_id: job.id }, select: { id: true, template_text: true } });
      if (broadcast) {
        await tx.lineMessage.createMany({
          data: [
            {
              applicant_id: row.applicant_id,
              broadcast_id: broadcast.id,
              direction: "outbound",
              message_type: "text",
              content: row.content ?? broadcast.template_text,
            },
          ],
          skipDuplicates: true,
        });
      }
    }
    // リマインドは、確保のときに書いた時刻を消して送り直せるようにする（送信は台帳の行を残したまま取り直す）
    if (op === "resend_unknown") await prepareSurveyResend(tx, job, row.applicant_id);
    if (op === "resend_unknown" && job.status === "paused") {
      // 読んだ後に取り消されていないか、トランザクションの中で確かめる
      const still = await tx.backgroundJob.updateMany({ where: { id: job.id, status: "paused" }, data: { pause_reason: job.pause_reason } });
      if (still.count === 0) throw new JobChanged();
    }
    if (op === "resend_unknown" && job.status !== "paused") {
      // 終わったアンケートのジョブを一時停止に戻す前に、同じアンケート・同じ種類の別のジョブが動いていないか確かめる（動くのは 1 つ）
      await assertNoOtherSurveyJob(tx, job);
      const moved = await tx.backgroundJob.updateMany({
        where: { id: job.id, status: { in: ["completed", "failed"] } },
        data: {
          status: "paused",
          pause_reason: "resend_ready",
          paused_at: new Date(),
          finished_at: null,
          next_seq: { increment: 1 },
          lease_token: null,
          lease_until: null,
        },
      });
      if (moved.count === 0) throw new JobChanged();
    }
    // 明細は 30 日で消えるので、誰の扱いかを応募者の ID でも残す
    await tx.auditLog.create({
      data: await operationAudit(staff.id, job.id, op, { recipient_id: row.id, applicant_id: row.applicant_id }),
    });
    return true;
  }).catch((e: unknown) => {
    if (e instanceof JobChanged) return false;
    if (e instanceof SurveyJobRunning) return "survey_job_running" as const;
    throw e;
  });
  if (changed === "survey_job_running") back(job.id, "survey_job_running");
  if (!changed) back(job.id, "not_allowed_now");
  await recountBroadcast(job.id);
  await logOperated(staff.id, job, op);
  back(job.id, undefined, op);
}
