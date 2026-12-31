import "server-only";
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import type { BackgroundJob } from "@/generated/prisma/client";
import { canExport, restrictedPositionType } from "@/lib/permissions";
import { logSecurityEvent } from "@/lib/security-log";
import { exportDefinitionForJobType, type ExportParams, type ExportScope } from "@/lib/export/definitions";
import { DELETION_CLOCK_MARGIN_MS, EXPORT_FILE_TTL_MS, LEASE_MS, MAX_ATTEMPTS } from "./config";
import { deleteExportCsv, ExportStorageNotConfigured, exportObjectPath, writeExportCsv } from "./export-storage";
import { runBroadcastStep, stopRecipients } from "./broadcast-job";
import { isLineJobType } from "./line-job-types";

/**
 * ワーカーの 1 回の呼び出しの結果。
 * - done: 進めた（終わった）
 * - skipped: 何もしなくてよかった（終わったジョブ・古い通し番号・重複した配信）。Cloud Tasks に再試行させない
 * - busy: ほかの呼び出しが占有している。少し後に再試行させる
 * - retry: 失敗した。再試行させる（回数の上限を超えたらジョブを failed にして skipped と同じ扱い）
 */
export type StepResult = "done" | "skipped" | "busy" | "retry";

const ACTIVE = ["queued", "running"] as const;
/** 書き出しの途中で応募者が消されたときに、作り直す回数の上限 */
const MAX_REGENERATIONS = 3;

/** 止めた理由（短い分類。画面とログで使う。例外の文は入れない） */
export type JobFailureReason =
  | "unknown_type"
  | "creator_not_allowed"
  | "scope_changed"
  | "not_configured"
  | "applicant_deleted_during_export"
  | "too_many_attempts"
  | "stalled"
  /** アンケートのジョブで、アンケートが消された・下書きに戻された */
  | "survey_unavailable";

/**
 * ジョブを 1 歩進める（ADR-0003 の流れ）。
 * 通し番号が今の番号と違えば何もしない（重複した鎖を止める）。占有（lease）を取った呼び出しだけが進め、
 * 結果を書くときも占有を条件にする（占有が切れた後の古い呼び出しが上書きしないように）。
 */
export async function runJobStep(jobId: string, seq: number): Promise<StepResult> {
  const job = await prisma.backgroundJob.findUnique({ where: { id: jobId } });
  if (!job || !(ACTIVE as readonly string[]).includes(job.status) || job.next_seq !== seq) return "skipped";

  const token = randomUUID();
  const now = new Date();
  const leased = await prisma.backgroundJob.updateMany({
    where: {
      id: jobId,
      next_seq: seq,
      status: { in: [...ACTIVE] },
      OR: [{ lease_until: null }, { lease_until: { lt: now } }],
    },
    data: {
      lease_token: token,
      lease_until: new Date(now.getTime() + LEASE_MS),
      status: "running",
      started_at: job.started_at ?? now,
    },
  });
  if (leased.count === 0) return "busy";

  try {
    if (isLineJobType(job.type)) {
      return await runBroadcastStep(job, token, {
        fail: (reason) => failJob(job, token, reason),
        retry: () => recordAttemptFailure(job, token, null),
      });
    }
    return await runExportStep(job, token);
  } catch (e) {
    return recordAttemptFailure(job, token, e instanceof ExportStorageNotConfigured ? "not_configured" : null);
  }
}

/** 書き出し（ADR-0003 の CSV の書き出し）。1 回の呼び出しで最後まで作る（40 万件で 1 分以内の見込み） */
async function runExportStep(job: BackgroundJob, token: string): Promise<StepResult> {
  const definition = exportDefinitionForJobType(job.type);
  if (!definition) return failJob(job, token, "unknown_type");

  // 権限は実行のたびに作成者を DB から読み直す（経路の引数で担当者や範囲を受け取らない）
  const creator = await prisma.staff.findUnique({ where: { id: job.created_by } });
  if (!creator || !creator.is_active || !canExport(creator)) return failJob(job, token, "creator_not_allowed");
  const scope = job.scope as ExportScope;
  // 作成時より範囲が変わっていたら止める（狭まったのに広い範囲で作らない。広がった分も作成者は頼んでいない）
  if (restrictedPositionType(creator) !== (scope.positionType ?? null)) return failJob(job, token, "scope_changed");

  const path = exportObjectPath(job.id);
  for (let round = 0; round < MAX_REGENERATIONS; round++) {
    // 作る前にパスと作成を始めた時刻を書く（後片付けの対象から漏らさない。ダウンロードはこの時刻より後の削除で拒否する）。
    // 占有を失っていたら書かずにやめる（期限切れの古い呼び出しが、ほかの呼び出しのファイルを上書きしないように）
    const roundStart = new Date();
    const kept = await prisma.backgroundJob.updateMany({
      where: { id: job.id, lease_token: token },
      data: { file_path: path, started_at: roundStart },
    });
    if (kept.count === 0) return "skipped";
    const seenBefore = await recentDeletionIds(roundStart);
    const total = await writeExportCsv(path, definition.headers, definition.rows(scope, job.params as ExportParams));
    // 作っている間に応募者が消されたら、消した人の情報が残らないように作り直す（ADR-0003）。
    // 監査ログの時刻はアプリの時計なので、少し前からの削除で、作り始めに見えていなかったものも数える
    if (await hasNewDeletion(roundStart, seenBefore)) continue;

    const finishedAt = new Date();
    const done = await prisma.backgroundJob.updateMany({
      where: { id: job.id, lease_token: token },
      data: {
        status: "completed",
        total,
        succeeded: total,
        finished_at: finishedAt,
        expires_at: new Date(finishedAt.getTime() + EXPORT_FILE_TTL_MS),
        next_seq: { increment: 1 },
        lease_token: null,
        lease_until: null,
      },
    });
    if (done.count === 0) return "skipped";
    await logSecurityEvent({
      event: "job.finished",
      result: "success",
      message: "書き出しのファイルを作りました",
      staffId: job.created_by,
      jobType: job.type,
      jobId: job.id,
      total,
      succeeded: total,
      failed: 0,
    });
    return "done";
  }
  return failJob(job, token, "applicant_deleted_during_export");
}

/** 時計のずれの分を含めた、作り始めの少し前からの削除を探す条件（索引 audit_action_created_idx を使う） */
const deletionsSince = (roundStart: Date) => ({
  action: "delete_applicant" as const,
  created_at: { gte: new Date(roundStart.getTime() - DELETION_CLOCK_MARGIN_MS) },
});

/** 数分の間の削除の件数の上限。超えた分は「新しい削除」に見えて作り直す側に倒れる（安全側） */
const SEEN_DELETIONS_LIMIT = 1000;

/** 作り始めの少し前から後の、応募者の削除の監査ログの ID */
async function recentDeletionIds(roundStart: Date): Promise<string[]> {
  const rows = await prisma.auditLog.findMany({
    where: deletionsSince(roundStart),
    select: { id: true },
    orderBy: { created_at: "desc" },
    take: SEEN_DELETIONS_LIMIT,
  });
  return rows.map((r) => r.id);
}

/** 作り始めに見えていなかった削除が 1 件でもあるか */
async function hasNewDeletion(roundStart: Date, seenBefore: string[]): Promise<boolean> {
  const found = await prisma.auditLog.findFirst({
    where: { ...deletionsSince(roundStart), id: { notIn: seenBefore } },
    select: { id: true },
  });
  return found !== null;
}

/**
 * ジョブを失敗で終える。
 * 一斉送信: 未送信の相手は送らず（対象外）、送ったかもしれない相手は要確認にする。
 * 書き出し: ファイルは消し、消せたときだけ file_path を NULL にする
 * （消せなければ file_path を残し、掃除役が消し直す。個人情報のファイルを行き場なく残さない）。
 * 保存先の設定がない（not_configured）ときはファイルを書けていないので、パスを残さない
 * （残すと、掃除役が消せないファイルを 5 分ごとに消そうとして ERROR を出し続ける）。
 */
async function failJob(job: BackgroundJob, token: string, reason: JobFailureReason): Promise<StepResult> {
  const isExport = !isLineJobType(job.type);
  const fileMayExist = isExport && reason !== "not_configured";
  const path = exportObjectPath(job.id);
  const updated = await prisma.backgroundJob.updateMany({
    where: { id: job.id, lease_token: token },
    data: {
      status: "failed",
      pause_reason: reason,
      finished_at: new Date(),
      file_path: fileMayExist ? path : null,
      next_seq: { increment: 1 },
      lease_token: null,
      lease_until: null,
    },
  });
  if (updated.count > 0) {
    if (fileMayExist) await removeExportFile(job, path);
    if (!isExport) await stopRecipients(job.id, "stopped");
    await logJobFailed(job, reason);
  }
  return "skipped";
}

/** ファイルを消し、消せたら file_path を NULL にする。消せなければ ERROR のログ（掃除役が消し直す） */
export async function removeExportFile(job: Pick<BackgroundJob, "id" | "type" | "created_by">, path: string): Promise<boolean> {
  try {
    await deleteExportCsv(path);
  } catch {
    await logSecurityEvent({
      event: "job.failed",
      result: "failure",
      severity: "ERROR",
      reason: "export_file_cleanup_failed",
      message: "書き出しのファイルを消せませんでした（掃除役が消し直す）",
      staffId: job.created_by,
      jobType: job.type,
      jobId: job.id,
    });
    return false;
  }
  await prisma.backgroundJob.updateMany({ where: { id: job.id, file_path: path }, data: { file_path: null } });
  return true;
}

/** 例外で終わった呼び出し。回数を数え、上限までは再試行させる */
async function recordAttemptFailure(job: BackgroundJob, token: string, reason: JobFailureReason | null): Promise<StepResult> {
  if (reason) return failJob(job, token, reason);
  // 回数は DB から読み直す（一斉送信は、進んだら途中で 0 に戻すので、読み込んだときの値は古い）
  const current = await prisma.backgroundJob.findFirst({ where: { id: job.id, lease_token: token }, select: { attempts: true } });
  if (!current) return "skipped";
  const attempts = current.attempts + 1;
  if (attempts >= MAX_ATTEMPTS) return failJob(job, token, "too_many_attempts");
  await prisma.backgroundJob.updateMany({
    where: { id: job.id, lease_token: token },
    data: { attempts, lease_token: null, lease_until: null },
  });
  return "retry";
}

/**
 * 利用者の権限・範囲が変わった、作成中に応募者の削除が続いた、アンケートが消された、は業務の上で起きる止め方なので WARNING にする。
 * それ以外（設定の誤り・何度も失敗した・進まなくなった）は通知が要る失敗なので ERROR
 * （kanshi の「処理の失敗」のアラートは、event のある構造化ログの ERROR 以上で通知する）。
 */
const EXPECTED_STOPS: readonly JobFailureReason[] = [
  "creator_not_allowed",
  "scope_changed",
  "applicant_deleted_during_export",
  "survey_unavailable",
];

export async function logJobFailed(job: Pick<BackgroundJob, "id" | "type" | "created_by">, reason: JobFailureReason) {
  await logSecurityEvent({
    event: "job.failed",
    result: "failure",
    severity: EXPECTED_STOPS.includes(reason) ? "WARNING" : "ERROR",
    reason,
    message: "裏で動かす処理を止めました",
    staffId: job.created_by,
    jobType: job.type,
    jobId: job.id,
  });
}
