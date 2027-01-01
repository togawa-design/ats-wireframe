import "server-only";
import { prisma } from "@/lib/prisma";
import { logSecurityEvent } from "@/lib/security-log";
import { MAX_ATTEMPTS, PAUSED_MAX_MS, QUEUED_MAX_WAIT_MS, RECIPIENT_RETENTION_MS, STALL_MS } from "./config";
import { expireStaleSending, stopRecipients } from "./broadcast-job";
import { isLineJobType, LINE_JOB_TYPES } from "./line-job-types";
import { deleteExportCsv } from "./export-storage";
import { enqueueJobStep } from "./queue";
import { logJobFailed, removeExportFile } from "./runner";
import { lastWindowEnd, waitedExcludingMaintenance } from "@/lib/maintenance/jobs";
import type { MaintenanceWindow } from "@/lib/maintenance/state-schema";

/** 1 回の掃除で扱う件数の上限（ADR-0003 の計算量: 1 回の件数に上限を付ける） */
const BATCH = 100;
/** 送信先の明細を 1 回の DELETE で消す件数と、1 回の掃除で消す件数の上限 */
const RECIPIENT_DELETE_CHUNK = 5000;
const RECIPIENT_DELETE_MAX = 50_000;
/**
 * メンテナンスを切った後、各インスタンスが持つ状態（15 秒）が切に変わるまでの猶予。
 * この間に積み直して、まだ入の値を持つインスタンスに後回しにされたジョブも、回数に数えない
 */
const MAINTENANCE_END_GRACE_MS = 60_000;

export type SweepResult = { resumed: number; failed: number; filesDeleted: number; cancelled: number; recipientsDeleted: number };

/**
 * 掃除役（ADR-0003。Cloud Scheduler から 5 分ごとの目安で呼ばれる）。
 * 1. 止まっているジョブ（占有が切れたまま・キューに積めなかったまま STALL_MS たった）を積み直す。回数の上限を超えたら failed
 * 2. 期限を過ぎた書き出しのファイル、失敗・取り消しで残ったファイル、作り始めた後に応募者が消されたファイルを消す
 *    （ダウンロードはどれも拒否しているので、ここは後片付け）
 * 3. 一斉送信: 一時停止中の送ったかもしれない行を 23 時間で要確認に、30 日を超えた一時停止を取り消し、
 *    終わってから 30 日を超えた送信先の明細（本文・LINE の ID）を消す
 *
 * メンテナンス（ADR-0004 の 5 節）: 呼ばれるのは切と確かめられたときだけ（経路が判定する）。
 * windows は実際に入れた期間。直近の終了より前に最後に更新されたジョブは、メンテナンスで後回しにされたものとして、
 * STALL_MS を待たず、試行の回数を増やさずに積み直す。順番待ちの 24 時間は、メンテナンスの期間を除いて数える。
 */
export async function runSweep(now = new Date(), windows: MaintenanceWindow[] = []): Promise<SweepResult> {
  const result: SweepResult = { resumed: 0, failed: 0, filesDeleted: 0, cancelled: 0, recipientsDeleted: 0 };
  // 終了時刻は切り替えた端末の時計。今より先なら（時計が進んでいる）使わず、今までの数え方にする。
  // 使うと、その間は止まったジョブがすべて「後回しにされたもの」になり、回数の上限が効かなくなるため
  const windowEnd = lastWindowEnd(windows);
  const lastEnd = windowEnd && windowEnd.getTime() <= now.getTime() ? windowEnd : null;
  // 終わった直後は、STALL_MS より新しくても、終了より前に更新されたものを拾う
  const cutoff = new Date(Math.max(now.getTime() - STALL_MS, lastEnd?.getTime() ?? 0));

  const stalled = await prisma.backgroundJob.findMany({
    where: {
      status: { in: ["queued", "running"] },
      updated_at: { lt: cutoff },
      OR: [{ lease_until: null }, { lease_until: { lt: now } }],
    },
    orderBy: { updated_at: "asc" },
    take: BATCH,
  });
  for (const job of stalled) {
    // 順番待ち（一度も始まっていない）は、キューが混んでいるだけのこともあるので回数に数えず積み直す。
    // ただし作成から QUEUED_MAX_WAIT_MS を超えたら止める。始まった後に占有が切れたものは回数に数える
    const queued = job.status === "queued";
    // メンテナンスで後回しにされた（直近の終了より前に最後に更新された）ものは、回数に数えない。
    // 切った直後は、まだ入の値を持つインスタンスが後回しにすることがあるので、少しの猶予を足す
    const deferred = lastEnd !== null && job.updated_at.getTime() < lastEnd.getTime() + MAINTENANCE_END_GRACE_MS;
    const attempts = queued || deferred ? job.attempts : job.attempts + 1;
    // 順番待ちの起点は、再開した一斉送信なら再開した時刻（started_at）、まだ始まっていなければ作成した時刻。
    // 待った時間からメンテナンスの期間を除く
    const waitingSince = (job.started_at ?? job.created_at).getTime();
    const giveUp = queued
      ? waitedExcludingMaintenance(windows, waitingSince, now.getTime()) > QUEUED_MAX_WAIT_MS
      : attempts >= MAX_ATTEMPTS;
    if (giveUp) {
      // 占有も消す（占有が切れたまま動き続けている古い呼び出しが、結果を「完了」で上書きしないように）
      const updated = await prisma.backgroundJob.updateMany({
        where: { id: job.id, updated_at: job.updated_at },
        data: {
          status: "failed",
          pause_reason: "stalled",
          finished_at: now,
          next_seq: { increment: 1 },
          lease_token: null,
          lease_until: null,
        },
      });
      if (updated.count > 0) {
        if (job.file_path) await removeExportFile(job, job.file_path);
        if (isLineJobType(job.type)) await stopRecipients(job.id, "stopped");
        await logJobFailed(job, "stalled");
        result.failed++;
      }
      continue;
    }
    // 取り合わないよう、読んだ時点の更新時刻を条件にして回数を進めてから積む（更新時刻も進むので、次の掃除まで積み直さない）
    const updated = await prisma.backgroundJob.updateMany({
      where: { id: job.id, updated_at: job.updated_at },
      data: { attempts },
    });
    if (updated.count === 0) continue;
    try {
      // 回数が変わらない積み直し（順番待ち・メンテナンスの後）は、タスクの名前が前と重ならないように時刻を足す
      const sameAttempt = attempts === job.attempts;
      await enqueueJobStep({ jobId: job.id, seq: job.next_seq, attempt: attempts, ...(sameAttempt ? { nonce: now.getTime() } : {}) }, job.type);
      result.resumed++;
      await logSecurityEvent({
        event: "job.stalled",
        result: deferred ? "success" : "failure",
        reason: deferred ? "maintenance" : job.status === "queued" ? "not_started" : "lease_expired",
        message: deferred ? "メンテナンスで止めていたジョブを積み直しました" : "止まっていたジョブを積み直しました",
        staffId: job.created_by,
        jobType: job.type,
        jobId: job.id,
      });
    } catch {
      await logSecurityEvent({
        event: "job.enqueue_failed",
        result: "failure",
        severity: "ERROR",
        message: "止まっていたジョブを積み直せませんでした",
        staffId: job.created_by,
        jobType: job.type,
        jobId: job.id,
      });
    }
  }

  // 期限を過ぎたファイル、失敗・取り消しで消し残したファイル、作り始めた後に応募者が消されたファイル
  // （応募者の削除のときの purgeExportFiles の取りこぼしと、件数の上限を超えた残り）。
  // 1 件ずつ消し、失敗は記録して次へ進む。消せない行が続いても他が後回しにならないよう、古い順に読む
  const latestDeletion = await prisma.auditLog.findFirst({
    where: { action: "delete_applicant" },
    orderBy: { created_at: "desc" },
    select: { created_at: true },
  });
  const leftovers = await prisma.backgroundJob.findMany({
    where: {
      file_path: { not: null },
      OR: [
        { expires_at: { lt: now } },
        { status: { in: ["failed", "cancelled"] } },
        ...(latestDeletion ? [{ status: "completed" as const, started_at: { lte: latestDeletion.created_at } }] : []),
      ],
    },
    select: { id: true, type: true, created_by: true, file_path: true },
    orderBy: { updated_at: "asc" },
    take: BATCH,
  });
  for (const job of leftovers) {
    if (await removeExportFile(job, job.file_path!)) result.filesDeleted++;
  }

  await sweepBroadcasts(now, result);

  await logSecurityEvent({
    event: "job.sweeper_ran",
    result: "success",
    message: `掃除役が動きました（積み直し ${result.resumed} 件・失敗 ${result.failed} 件・ファイルの削除 ${result.filesDeleted} 件・取り消し ${result.cancelled} 件・明細の削除 ${result.recipientsDeleted} 件）`,
    succeeded: result.resumed,
    failed: result.failed,
    total: result.filesDeleted,
  });
  return result;
}

/** LINE で送るジョブ（一斉送信・アンケート）の後片付け（runSweep の 3） */
async function sweepBroadcasts(now: Date, result: SweepResult): Promise<void> {
  // 一時停止中のジョブ。動いているジョブは、送信の本体が毎回要確認への切り替えをする
  const paused = await prisma.backgroundJob.findMany({
    where: { type: { in: [...LINE_JOB_TYPES] }, status: "paused" },
    select: { id: true, type: true, created_by: true, updated_at: true, paused_at: true },
    orderBy: { updated_at: "asc" },
    take: BATCH,
  });
  for (const job of paused) {
    // 30 日を超えた一時停止は取り消す（古い本文を後から送らないように。ADR-0003）
    if ((job.paused_at ?? job.updated_at).getTime() < now.getTime() - PAUSED_MAX_MS) {
      const cancelled = await prisma.backgroundJob.updateMany({
        where: { id: job.id, status: "paused", updated_at: job.updated_at },
        data: { status: "cancelled", pause_reason: "paused_too_long", finished_at: now, next_seq: { increment: 1 } },
      });
      if (cancelled.count > 0) {
        await stopRecipients(job.id, "cancelled");
        result.cancelled++;
        await logSecurityEvent({
          event: "job.cancelled",
          result: "success",
          reason: "paused_too_long",
          message: "一時停止のまま 30 日を超えた LINE の送信を取り消しました",
          staffId: job.created_by,
          jobType: job.type,
          jobId: job.id,
        });
      }
      continue;
    }
    await expireStaleSending(job.id);
  }

  // 取り消した・失敗したジョブに残っている未送信・送信中の相手を片付ける（取り消しの操作は状態だけを変えるため）
  const leftovers = await prisma.backgroundJob.findMany({
    where: {
      type: { in: [...LINE_JOB_TYPES] },
      status: { in: ["cancelled", "failed"] },
      // アンケートは、送信先の後始末の後に台帳の後始末の前で落ちると、台帳に送信中が残る。それも拾う
      OR: [{ recipients: { some: { status: { in: ["pending", "sending"] } } } }, { survey_recipients: { some: { status: "sending" } } }],
    },
    select: { id: true, status: true },
    orderBy: { updated_at: "asc" },
    take: BATCH,
  });
  for (const job of leftovers) {
    await stopRecipients(job.id, job.status === "cancelled" ? "cancelled" : "stopped");
  }

  // 終わってから 30 日を超えたジョブの送信先の明細を消す（ジョブの行と件数は残す）
  const cutoff = new Date(now.getTime() - RECIPIENT_RETENTION_MS);
  const expired = await prisma.backgroundJob.findMany({
    where: {
      type: { in: [...LINE_JOB_TYPES] },
      status: { in: ["completed", "failed", "cancelled"] },
      finished_at: { lt: cutoff },
      recipients: { some: {} },
    },
    select: { id: true },
    orderBy: { finished_at: "asc" },
    take: BATCH,
  });
  for (const job of expired) {
    for (;;) {
      if (result.recipientsDeleted >= RECIPIENT_DELETE_MAX) return;
      const deleted = await prisma.$executeRaw`
        DELETE FROM "JobRecipient"
        WHERE id IN (SELECT id FROM "JobRecipient" WHERE job_id = ${job.id}::uuid LIMIT ${RECIPIENT_DELETE_CHUNK})`;
      result.recipientsDeleted += deleted;
      if (deleted < RECIPIENT_DELETE_CHUNK) break;
    }
  }
}

/**
 * 残っている書き出しのファイルを消す（応募者を削除したとき。ADR-0003）。
 * 画面の操作の中で動くので 1 回の件数に上限を付ける。上限を超えた分と、作り終える直前の削除で
 * 残った分は、掃除役が「作り始めた後に削除があったファイル」として消す（ダウンロードはどちらも拒否する）。
 * 作成中のジョブは、作り終えたときに削除を確かめて作り直す（runner）。
 * 失敗したら例外（呼び出し側で ERROR のログを出す）。
 */
export async function purgeExportFiles(): Promise<number> {
  // 作成中（running）の行は触らない。アップロードが終わるまでファイルはまだ無く、
  // ここで file_path を NULL にすると後片付けから漏れる。作成中のものは runner が削除を確かめて作り直す
  const jobs = await prisma.backgroundJob.findMany({
    where: { file_path: { not: null }, status: { not: "running" } },
    select: { id: true, file_path: true },
    orderBy: { updated_at: "asc" },
    take: BATCH,
  });
  const results = await Promise.allSettled(jobs.map((job) => deleteExportCsv(job.file_path!)));
  const deleted = jobs.filter((_, i) => results[i].status === "fulfilled");
  for (const job of deleted) {
    await prisma.backgroundJob.updateMany({ where: { id: job.id, file_path: job.file_path }, data: { file_path: null } });
  }
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) throw failed.reason;
  return deleted.length;
}
