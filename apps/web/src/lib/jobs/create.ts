import "server-only";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@/generated/prisma/client";
import { RATE_RULES, withRateLimit } from "@/lib/rate-limit";
import { logSecurityEvent } from "@/lib/security-log";
import type { ExportDefinition, ExportParams, ExportScope } from "@/lib/export/definitions";
import { restrictedPositionType } from "@/lib/permissions";
import { broadcastTargetWhere, type BroadcastParams, type BroadcastScope } from "./broadcast-job";
import { enqueueJobStep } from "./queue";
import { lockActiveSurveyJob, surveyTargetWhere, type SurveyJobParams } from "./survey-job";
import type { SurveyJobType } from "./line-job-types";

type Staff = { id: string; role: string };
type BroadcastStaff = Parameters<typeof broadcastTargetWhere>[0] & Staff;

/**
 * 書き出しのジョブを作る（ADR-0003）。件数に比例する処理はしない。
 * - 同じ操作の ID（idempotency_key）で 2 回呼ばれたら、同じジョブを返す（回数も使わない）
 * - 回数の制限（書き出し 1 時間に 10 回）を確かめ、ジョブの行と監査ログを同じトランザクションで書く
 * - タスクを積むのはトランザクションの後。積めなければ job.enqueue_failed を出し、掃除役が積み直す
 */
export async function createExportJob(
  staff: Staff,
  definition: ExportDefinition,
  scope: ExportScope,
  params: ExportParams,
  idempotencyKey: string
): Promise<{ ok: true; jobId: string } | { ok: false; reason: "rate_limited" | "invalid" }> {
  const existing = await findByKey(staff.id, idempotencyKey);
  if (existing) return sameRequest(existing, definition, params) ? { ok: true, jobId: existing.id } : { ok: false, reason: "invalid" };

  let started;
  try {
    started = await withRateLimit(
      staff,
      RATE_RULES.export,
      (tx) =>
        tx.backgroundJob.create({
          data: {
            type: definition.jobType,
            created_by: staff.id,
            idempotency_key: idempotencyKey,
            params,
            scope,
          },
          select: { id: true, next_seq: true, attempts: true },
        }),
      (job) => ({ targetType: definition.targetType, targetId: job.id, afterValue: { kind: "job" } })
    );
  } catch (e) {
    // 同じ操作が同時に 2 回届いた。先に作られた方を返す
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const raced = await findByKey(staff.id, idempotencyKey);
      if (raced) return sameRequest(raced, definition, params) ? { ok: true, jobId: raced.id } : { ok: false, reason: "invalid" };
    }
    throw e;
  }
  if (!started.ok) return { ok: false, reason: "rate_limited" };

  const job = started.value;
  try {
    await enqueueJobStep({ jobId: job.id, seq: job.next_seq, attempt: job.attempts }, definition.jobType);
  } catch {
    await logSecurityEvent({
      event: "job.enqueue_failed",
      result: "failure",
      severity: "ERROR",
      message: "ジョブをキューに積めませんでした（掃除役が積み直す）",
      staffId: staff.id,
      jobType: definition.jobType,
      jobId: job.id,
    });
  }
  return { ok: true, jobId: job.id };
}

async function findByKey(staffId: string, idempotencyKey: string) {
  return prisma.backgroundJob.findUnique({
    where: { created_by_idempotency_key: { created_by: staffId, idempotency_key: idempotencyKey } },
    select: { id: true, type: true, params: true },
  });
}

/** 同じ操作の ID で、種類と条件も同じか（違えば、別の操作に ID が使い回された。前のジョブには移さない） */
function sameRequest(job: { type: string; params: unknown }, definition: ExportDefinition, params: ExportParams): boolean {
  const saved = (job.params ?? {}) as ExportParams;
  return job.type === definition.jobType && saved.from === params.from && saved.to === params.to;
}

/** ロックの中の結果: 重複していた（作らない）か、作った */
type BroadcastStart =
  | { duplicateOf: string }
  /** 同じ操作の ID のジョブが、先に（同時に届いた別の要求で）作られていた */
  | { sameKey: { id: string; type: string; params: unknown } }
  | { job: { id: string; next_seq: number; attempts: number }; broadcastId: string };

/** 一斉送信のジョブを作れなかった理由 */
export type BroadcastCreateFailure =
  | { ok: false; reason: "rate_limited" | "invalid" | "no_recipients" }
  /** 同じ本文・同じ条件の一斉送信が、まだ終わっていない（confirmDuplicate で、それでも送れる） */
  | { ok: false; reason: "duplicate"; jobId: string };

/**
 * LINE の一斉送信のジョブを作る（ADR-0003 の流れの 1〜4）。送信先を数えたり作ったりはしない（ワーカーの準備で行う）。
 * - 同じ操作の ID で 2 回呼ばれたら、同じジョブを返す（回数も使わない）
 * - 送れる相手が 1 人もいなければ作らない（回数も使わない）
 * - 同じ担当者の、同じ本文・同じ条件の一斉送信が終わっていなければ、確かめてもらう（二重に送らないように。回数は使わない）
 * - 回数の制限（一斉送信 1 分に 1 回、管理者は 3 回）を確かめ、ジョブ・送信履歴・監査ログを同じトランザクションで書く
 */
export async function createBroadcastJob(
  staff: BroadcastStaff,
  params: BroadcastParams,
  idempotencyKey: string,
  options: { confirmDuplicate: boolean }
): Promise<{ ok: true; jobId: string } | BroadcastCreateFailure> {
  const existing = await findByKey(staff.id, idempotencyKey);
  if (existing) return sameBroadcast(existing, params) ? { ok: true, jobId: existing.id } : { ok: false, reason: "invalid" };

  const anyone = await prisma.applicant.findFirst({ where: broadcastTargetWhere(staff, params, new Date()), select: { id: true } });
  if (!anyone) return { ok: false, reason: "no_recipients" };

  const scope: BroadcastScope = { positionType: restrictedPositionType(staff) };
  let started;
  try {
    started = await withRateLimit<BroadcastStart>(
      staff,
      RATE_RULES.lineBroadcast,
      async (tx) => {
        const job = await tx.backgroundJob.create({
          data: { type: "line_broadcast", created_by: staff.id, idempotency_key: idempotencyKey, params, scope },
          select: { id: true, next_seq: true, attempts: true },
        });
        // 送信履歴（FR033）は今までどおり 1 回の操作で 1 行。件数は準備・送信の進みに合わせてワーカーが書く
        const broadcast = await tx.lineBroadcast.create({
          data: { template_text: params.text, tag_id: params.tagId, recipient_count: 0, sent_count: 0, sent_by: staff.id, job_id: job.id },
          select: { id: true },
        });
        return { job, broadcastId: broadcast.id };
      },
      // 回数の制限は送信履歴（LineBroadcast）の line_send で数える（アンケートの送信と同じ枠）。重複で作らなかったときは数えない
      (value) =>
        !("job" in value)
          ? null
          : { targetType: "LineBroadcast", targetId: value.broadcastId, afterValue: { kind: "job", job_id: value.job.id } },
      // 重複の確認は、担当者ごとのロック（回数の制限）の中で、回数を数える前に行う
      // （2 つのタブから同時に送っても両方が通らないように。確認は回数の上限より先に知らせる）
      async (tx) => {
        // 同じ操作の ID が同時に 2 回届いても、ロックの中で先に作られた方を見つけて同じジョブを返す
        const sameKey = await tx.backgroundJob.findUnique({
          where: { created_by_idempotency_key: { created_by: staff.id, idempotency_key: idempotencyKey } },
          select: { id: true, type: true, params: true },
        });
        if (sameKey) return { sameKey };
        if (options.confirmDuplicate) return null;
        const running = await tx.backgroundJob.findFirst({
          where: {
            type: "line_broadcast",
            created_by: staff.id,
            status: { in: ["queued", "running", "paused"] },
            params: { equals: params },
          },
          select: { id: true },
          orderBy: { created_at: "desc" },
        });
        return running ? { duplicateOf: running.id } : null;
      }
    );
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const raced = await findByKey(staff.id, idempotencyKey);
      if (raced) return sameBroadcast(raced, params) ? { ok: true, jobId: raced.id } : { ok: false, reason: "invalid" };
    }
    throw e;
  }
  if (!started.ok) return { ok: false, reason: "rate_limited" };
  const value = started.value;
  if ("duplicateOf" in value) return { ok: false, reason: "duplicate", jobId: value.duplicateOf };
  if ("sameKey" in value) return sameBroadcast(value.sameKey, params) ? { ok: true, jobId: value.sameKey.id } : { ok: false, reason: "invalid" };

  const { job } = value;
  try {
    await enqueueJobStep({ jobId: job.id, seq: job.next_seq, attempt: job.attempts }, "line_broadcast");
  } catch {
    await logSecurityEvent({
      event: "job.enqueue_failed",
      result: "failure",
      severity: "ERROR",
      message: "ジョブをキューに積めませんでした（掃除役が積み直す）",
      staffId: staff.id,
      jobType: "line_broadcast",
      jobId: job.id,
    });
  }
  return { ok: true, jobId: job.id };
}

function sameBroadcast(job: { type: string; params: unknown }, params: BroadcastParams): boolean {
  const saved = (job.params ?? {}) as Partial<BroadcastParams>;
  return job.type === "line_broadcast" && saved.text === params.text && (saved.tagId ?? null) === params.tagId;
}

/** アンケートのジョブを作れなかった理由 */
export type SurveyJobCreateFailure =
  | { ok: false; reason: "rate_limited" | "invalid" | "no_recipients" }
  /** 同じアンケートの同じ種類（送信・リマインド）のジョブが、まだ終わっていない */
  | { ok: false; reason: "running"; jobId: string };

type SurveyStart =
  | { running: string }
  | { sameKey: { id: string; type: string; params: unknown } }
  | { job: { id: string; next_seq: number; attempts: number } };

/**
 * アンケートの送信・リマインドのジョブを作る（ADR-0003 の 4 つ目）。送信先を数えたり作ったりはしない（ワーカーの準備で行う）。
 * - 同じ操作の ID で 2 回呼ばれたら、同じジョブを返す（回数も使わない）
 * - 送れる相手が 1 人もいなければ作らない（回数も使わない）
 * - 動いているジョブは、アンケートと種類ごとに 1 つ（ADR-0003 の二重に送らないこと）。
 *   担当者ごとのロック（回数の制限）に加えて、アンケートごとのロックの中で確かめる（別の担当者が同時に押しても 1 つ）
 * - 回数の制限（一斉送信と同じ枠）を確かめ、ジョブと監査ログを同じトランザクションで書く
 */
export async function createSurveyJob(
  staff: BroadcastStaff,
  type: SurveyJobType,
  params: SurveyJobParams,
  idempotencyKey: string
): Promise<{ ok: true; jobId: string } | SurveyJobCreateFailure> {
  const existing = await findByKey(staff.id, idempotencyKey);
  if (existing) return sameSurveyJob(existing, type, params) ? { ok: true, jobId: existing.id } : { ok: false, reason: "invalid" };

  const anyone = await prisma.applicant.findFirst({ where: surveyTargetWhere(type, staff, params, new Date()), select: { id: true } });
  if (!anyone) return { ok: false, reason: "no_recipients" };

  const scope: BroadcastScope = { positionType: restrictedPositionType(staff) };
  let started;
  try {
    started = await withRateLimit<SurveyStart>(
      staff,
      RATE_RULES.lineBroadcast,
      async (tx) => {
        const job = await tx.backgroundJob.create({
          data: { type, created_by: staff.id, idempotency_key: idempotencyKey, params, scope, target_id: params.surveyId },
          select: { id: true, next_seq: true, attempts: true },
        });
        return { job };
      },
      // 回数の制限はアンケートの line_send で数える（一斉送信と同じ枠）
      (value) =>
        !("job" in value)
          ? null
          : {
              targetType: "Survey",
              targetId: params.surveyId,
              afterValue: { kind: type === "survey_send" ? "send" : "remind", job_id: value.job.id },
            },
      async (tx) => {
        const sameKey = await tx.backgroundJob.findUnique({
          where: { created_by_idempotency_key: { created_by: staff.id, idempotency_key: idempotencyKey } },
          select: { id: true, type: true, params: true },
        });
        if (sameKey) return { sameKey };
        // アンケートごとのロック（トランザクションの終わりまで）。別の担当者の同時の要求も、ここで 1 つずつになる
        const running = await lockActiveSurveyJob(tx, type, params.surveyId);
        return running ? { running } : null;
      }
    );
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const raced = await findByKey(staff.id, idempotencyKey);
      if (raced) return sameSurveyJob(raced, type, params) ? { ok: true, jobId: raced.id } : { ok: false, reason: "invalid" };
    }
    throw e;
  }
  if (!started.ok) return { ok: false, reason: "rate_limited" };
  const value = started.value;
  if ("running" in value) return { ok: false, reason: "running", jobId: value.running };
  if ("sameKey" in value) return sameSurveyJob(value.sameKey, type, params) ? { ok: true, jobId: value.sameKey.id } : { ok: false, reason: "invalid" };

  const { job } = value;
  try {
    await enqueueJobStep({ jobId: job.id, seq: job.next_seq, attempt: job.attempts }, type);
  } catch {
    await logSecurityEvent({
      event: "job.enqueue_failed",
      result: "failure",
      severity: "ERROR",
      message: "ジョブをキューに積めませんでした（掃除役が積み直す）",
      staffId: staff.id,
      jobType: type,
      jobId: job.id,
    });
  }
  return { ok: true, jobId: job.id };
}

function sameSurveyJob(job: { type: string; params: unknown }, type: SurveyJobType, params: SurveyJobParams): boolean {
  const saved = (job.params ?? {}) as Partial<SurveyJobParams>;
  return job.type === type && saved.surveyId === params.surveyId && (saved.tagId ?? null) === params.tagId;
}
