import "server-only";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@/generated/prisma/client";
import { RATE_RULES, withRateLimit } from "@/lib/rate-limit";
import { logSecurityEvent } from "@/lib/security-log";
import type { ExportDefinition, ExportParams, ExportScope } from "@/lib/export/definitions";
import { enqueueJobStep } from "./queue";

type Staff = { id: string; role: string };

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
    await enqueueJobStep({ jobId: job.id, seq: job.next_seq, attempt: job.attempts });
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
