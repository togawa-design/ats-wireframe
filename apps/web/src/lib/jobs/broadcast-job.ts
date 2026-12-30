import "server-only";
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { Prisma, type BackgroundJob, type JobRecipientStatus } from "@/generated/prisma/client";
import { accessibleApplicantWhere } from "@/lib/applicant-access";
import { canSendLine, restrictedPositionType } from "@/lib/permissions";
import { logSecurityEvent } from "@/lib/security-log";
import { classifyLineError, multicastText, pushText, remainingMonthlyQuota, type LineFailure } from "@/lib/line/broadcast-api";
import { fillTemplate, hasPlaceholders } from "@/lib/line/template";
import { BROADCAST_STEP_BUDGET_MS, LEASE_MS, MULTICAST_MAX, PREPARE_BATCH, PUSH_CONCURRENCY, UNKNOWN_AFTER_MS } from "./config";
import { enqueueJobStep } from "./queue";
import { isSurveyJobType } from "./line-job-types";
import {
  markSurveyRecipientsSent,
  markSurveyRecipientsUnknown,
  releaseSurveyRecipients,
  reserveSurveyRecipients,
  surveyTargetWhere,
  syncSurveyRecipientsAfterStop,
  type SurveyJobParams,
} from "./survey-job";
// 型だけ（実行時に runner を読み込まない。runner がこのファイルを読み込むため）
import type { JobFailureReason, StepResult } from "./runner";

/** 一斉送信のジョブの条件（個人情報を入れない。本文は担当者が書いた文で、差し込み前のもの） */
export type BroadcastParams = { text: string; tagId: string | null };
/** 作成時の見てよい範囲（実行のたびに作成者の今の範囲と比べ、違えば止める） */
export type BroadcastScope = { positionType: string | null };
/** 準備の続きの位置と、当月の通数を確かめたか */
export type BroadcastCursor = { after?: string; done?: boolean; quotaChecked?: boolean };

/** 一時停止の理由（短い分類。画面とログで使う） */
export type BroadcastPauseReason = "quota_exceeded" | "line_auth_error" | "line_not_configured" | "paused_by_user" | "resend_ready";

/** 送信先の行の理由（短い分類。LINE の応答の本文は入れない） */
export type RecipientErrorCode = "rejected" | "not_eligible" | "expired" | "batch_changed" | "stopped" | "cancelled";

/** runner から受け取る、ジョブを止める・再試行させる操作（runner を読み込まずに済むように） */
export type BroadcastControls = {
  fail(reason: JobFailureReason): Promise<StepResult>;
  retry(): Promise<StepResult>;
};

/** LINE で送るジョブの名前（ログの文で使う） */
function jobName(job: Pick<BackgroundJob, "type">): string {
  if (job.type === "survey_send") return "アンケートの送信";
  if (job.type === "survey_remind") return "アンケートのリマインド";
  return "LINE の一斉送信";
}

/** ジョブの種類ごとの送信の対象（一斉送信・アンケートの送信・リマインド） */
function targetWhere(job: BackgroundJob, creator: Parameters<typeof accessibleApplicantWhere>[0]): Prisma.ApplicantWhereInput {
  if (isSurveyJobType(job.type)) return surveyTargetWhere(job.type, creator, job.params as SurveyJobParams, job.created_at, job.id);
  return broadcastTargetWhere(creator, job.params as BroadcastParams, job.created_at);
}

/** 送信の対象（ADR-0003 の流れの 5: ジョブの作成より前に登録された、見てよい、LINE 連携済みの新卒） */
export function broadcastTargetWhere(
  staff: Parameters<typeof accessibleApplicantWhere>[0],
  params: BroadcastParams,
  createdBefore: Date
): Prisma.ApplicantWhereInput {
  return {
    AND: [
      { hire_type: "new_grad", line_user_id: { not: null }, created_at: { lt: createdBefore } },
      params.tagId ? { tags: { some: { tag_id: params.tagId } } } : {},
      accessibleApplicantWhere(staff),
    ],
  };
}

/** まとめて送る単位。multicast は同じリトライキーで最大 500 人、push は 1 人 */
type Group = {
  retryKey: string;
  mode: "multicast" | "push";
  rows: { id: string; applicantId: string; to: string; content: string }[];
  /** 今回が初めての試行か（前に結果の分からない試行があれば false。429 などで未送信に戻してよいかの判断に使う） */
  fresh: boolean;
  /** multicast から分けたばかりで、まだ送った時刻を書いていない */
  stamp?: boolean;
};

type GroupOutcome = { kind: "ok" } | { kind: "split" } | { kind: "stop"; failure: LineFailure };

/**
 * 一斉送信のジョブを 1 歩進める（ADR-0003 の流れの 5〜8）。時間の目安を超えたら次のタスクを積んで終える。
 * 呼ぶ前に runner が占有（lease）を取っている。占有を失ったら（一時停止・取り消し・期限切れ）すぐにやめる。
 */
export async function runBroadcastStep(job: BackgroundJob, token: string, controls: BroadcastControls): Promise<StepResult> {
  // 権限は実行のたびに作成者を DB から読み直す（経路の引数で担当者や範囲を受け取らない）
  const creator = await prisma.staff.findUnique({ where: { id: job.created_by } });
  if (!creator || !creator.is_active || !canSendLine(creator)) return controls.fail("creator_not_allowed");
  if (restrictedPositionType(creator) !== ((job.scope as BroadcastScope).positionType ?? null)) return controls.fail("scope_changed");
  if (isSurveyJobType(job.type)) {
    // アンケートが消された・下書きに戻された（画面では、動いているジョブがあれば断る）
    const survey = await prisma.survey.findUnique({ where: { id: (job.params as SurveyJobParams).surveyId }, select: { status: true } });
    if (!survey || survey.status !== "published") return controls.fail("survey_unavailable");
  }

  // アンケートの案内は差し込みのない本文（BroadcastParams と同じく text を持つ）
  const params = job.params as BroadcastParams;
  const where = targetWhere(job, creator);
  const deadline = Date.now() + BROADCAST_STEP_BUDGET_MS;
  let cursor = (job.prepare_cursor ?? {}) as BroadcastCursor;

  // 準備: 送信先を 1,000 件ずつ読んで行を作る（重複は飛ばす）。続きの位置はジョブに持つ
  while (!cursor.done) {
    if (Date.now() >= deadline) return continueLater(job, token);
    const rows = await prisma.applicant.findMany({
      where: cursor.after ? { AND: [where, { id: { gt: cursor.after } }] } : where,
      orderBy: { id: "asc" },
      take: PREPARE_BATCH,
      select: { id: true },
    });
    if (rows.length > 0) {
      await prisma.jobRecipient.createMany({
        data: rows.map((row) => ({ job_id: job.id, applicant_id: row.id })),
        skipDuplicates: true,
      });
    }
    const next: BroadcastCursor = rows.length < PREPARE_BATCH ? { done: true } : { after: rows[rows.length - 1].id };
    const data: Prisma.BackgroundJobUpdateManyMutationInput = { prepare_cursor: next };
    if (next.done) {
      const total = await prisma.jobRecipient.count({ where: { job_id: job.id } });
      data.total = total;
      await prisma.lineBroadcast.updateMany({ where: { job_id: job.id }, data: { recipient_count: total } });
    }
    if (!(await keepLease(job.id, token, data))) return "skipped";
    cursor = next;
  }

  // 当月の残りの通数を確かめる。足りなければ 1 通も送らずに止める（ADR-0003 の決定 5）
  if (!cursor.quotaChecked) {
    const pending = await prisma.jobRecipient.count({ where: { job_id: job.id, status: "pending" } });
    if (pending > 0) {
      let remaining: number | null;
      try {
        remaining = await remainingMonthlyQuota();
      } catch (error) {
        const reason = pauseReasonFor(classifyLineError(error));
        return reason ? pauseJob(job, token, reason) : controls.retry();
      }
      if (remaining !== null && pending > remaining) return pauseJob(job, token, "quota_exceeded");
    }
    cursor = { ...cursor, quotaChecked: true };
    if (!(await keepLease(job.id, token, { prepare_cursor: cursor }))) return "skipped";
  }

  // 送信
  // アンケートの本文はタイトルと LIFF の URL を文字のまま送る（タイトルに {{...}} があっても差し込まない。ADR-0003）
  const personalized = !isSurveyJobType(job.type) && hasPlaceholders(params.text);
  for (;;) {
    if (Date.now() >= deadline) return continueLater(job, token);
    // 一時停止・取り消しで占有が外されていたら、ここでやめる（占有も延ばす）
    if (!(await keepLease(job.id, token, { lease_until: new Date(Date.now() + LEASE_MS) }))) return "skipped";
    await expireStaleSending(job.id, job);

    const groups = (await retryGroups(job)) ?? (await freshGroups(job, token, params, where, personalized));
    if (groups === null) return finishBroadcast(job, token);
    if (groups.length === 0) continue; // 全員が対象外だった。次のまとまりへ

    const outcomes = await Promise.all(groups.map((group) => sendGroup(job, token, params, group)));
    const stop = outcomes.find((o): o is Extract<GroupOutcome, { kind: "stop" }> => o.kind === "stop");
    if (stop) {
      const reason = pauseReasonFor(stop.failure);
      if (reason) return pauseJob(job, token, reason);
      // レートの超過・500・時間切れ: 同じキーで、間隔を延ばして再試行（Cloud Tasks の再試行に任せる）
      return controls.retry();
    }
  }
}

function pauseReasonFor(failure: LineFailure): BroadcastPauseReason | null {
  if (failure === "quota") return "quota_exceeded";
  if (failure === "auth") return "line_auth_error";
  if (failure === "not_configured") return "line_not_configured";
  return null;
}

/** 占有を持っている間だけ書く。持っていなければ false */
async function keepLease(jobId: string, token: string, data: Prisma.BackgroundJobUpdateManyMutationInput): Promise<boolean> {
  const kept = await prisma.backgroundJob.updateMany({ where: { id: jobId, lease_token: token }, data });
  return kept.count > 0;
}

/**
 * 前の試行で結果が分からなかった行（sending）を、同じリトライキー・同じ宛先・同じ本文で送り直すまとまり。
 * まとまりの人数が送ったときと違えば（応募者の削除など）、同じキーでは送らず要確認にする。無ければ null。
 */
async function retryGroups(job: BackgroundJob): Promise<Group[] | null> {
  const jobId = job.id;
  const first = await prisma.jobRecipient.findFirst({
    where: { job_id: jobId, status: "sending" },
    orderBy: [{ first_attempted_at: "asc" }, { id: "asc" }],
  });
  if (!first) return null;
  // push の行は本文を持つ（差し込みのある本文・multicast を分けた行）。multicast の行は本文を持たない。
  // 人数（batch_size）では決めない（1 人だけの multicast もあるため）
  const isPush = first.content !== null;
  const rows = isPush
    ? await prisma.jobRecipient.findMany({
        where: { job_id: jobId, status: "sending", content: { not: null } },
        orderBy: [{ first_attempted_at: "asc" }, { id: "asc" }],
        take: PUSH_CONCURRENCY,
      })
    : await prisma.jobRecipient.findMany({ where: { job_id: jobId, status: "sending", retry_key: first.retry_key } });

  if (!isPush && rows.length !== first.batch_size) {
    await settle(job, rows.map((r) => r.id), "unknown", "batch_changed");
    return [];
  }
  if (isPush) {
    return rows.map((r) => ({
      retryKey: r.retry_key!,
      mode: "push",
      rows: [{ id: r.id, applicantId: r.applicant_id, to: r.sent_to!, content: r.content! }],
      // multicast から分けたばかりの行は、まだ 1 度も送っていない
      fresh: r.first_attempted_at === null,
      stamp: r.first_attempted_at === null,
    }));
  }
  return [
    {
      retryKey: first.retry_key!,
      mode: "multicast",
      rows: rows.map((r) => ({ id: r.id, applicantId: r.applicant_id, to: r.sent_to!, content: "" })),
      fresh: false,
    },
  ];
}

/**
 * 未送信（pending）の行から、次に送るまとまりを作る。送る直前に対象のままかを確かめ、外れていれば対象外にする。
 * 送る前に、リトライキー・宛先・本文を DB に書いて確定する（ADR-0003 の二重に送らないこと）。無ければ null。
 */
async function freshGroups(
  job: BackgroundJob,
  token: string,
  params: BroadcastParams,
  where: Prisma.ApplicantWhereInput,
  personalized: boolean
): Promise<Group[] | null> {
  const pending = await prisma.jobRecipient.findMany({
    where: { job_id: job.id, status: "pending" },
    orderBy: { id: "asc" },
    take: personalized ? PUSH_CONCURRENCY : MULTICAST_MAX,
    select: { id: true, applicant_id: true },
  });
  if (pending.length === 0) return null;

  const eligible = await prisma.applicant.findMany({
    where: { AND: [{ id: { in: pending.map((p) => p.applicant_id) } }, where] },
    select: { id: true, line_user_id: true, last_name: true, first_name: true },
  });
  const byId = new Map(eligible.map((a) => [a.id, a]));
  const gone = pending.filter((p) => !byId.get(p.applicant_id)?.line_user_id);
  if (gone.length > 0) await settle(job, gone.map((p) => p.id), "skipped", "not_eligible", "pending");

  const rows = pending
    .filter((p) => byId.get(p.applicant_id)?.line_user_id)
    .map((p) => {
      const applicant = byId.get(p.applicant_id)!;
      return {
        id: p.id,
        applicantId: p.applicant_id,
        to: applicant.line_user_id!,
        content: personalized ? fillTemplate(params.text, applicant) : params.text,
      };
    });
  if (rows.length === 0) return [];

  const planned: Group[] = personalized
    ? rows.map((row) => ({ retryKey: randomUUID(), mode: "push", rows: [row], fresh: true }))
    : [{ retryKey: randomUUID(), mode: "multicast", rows, fresh: true }];
  const groups: Group[] = [];
  for (const group of planned) {
    const claimed = await claim(job, token, group, personalized);
    if (claimed) groups.push(claimed);
  }
  return groups;
}

/**
 * 行を sending にして、リトライキー・宛先・本文（push のときだけ）・まとまりの人数を書く。
 * 占有を持っている間に、まだ未送信の行だけを確保し、確保できた行だけのまとまりを返す
 * （取り消し・一時停止・ほかの呼び出しが先に動いていたら送らない）。1 行も確保できなければ null。
 */
async function claim(job: BackgroundJob, token: string, group: Group, storeContent: boolean): Promise<Group | null> {
  const jobId = job.id;
  const claimed = await prisma.$transaction(async (tx) => {
    // 先に送信先の行を確保する（占有を持っているときだけ）。占有を失った古い呼び出しは、ここで 0 件になり、台帳に触れない
    const taken = await claimRows(tx, jobId, token, group.retryKey, group.rows, storeContent);
    if (!isSurveyJobType(job.type) || taken.length === 0) return taken;
    // アンケートは、確保できた相手の台帳を同じトランザクションで確保する（ほかのジョブが確保した相手・条件を外れた相手には送らない）
    const takenIds = new Set(taken.map((c) => c.id));
    const takenRows = group.rows.filter((r) => takenIds.has(r.id));
    const reserved = await reserveSurveyRecipients(tx, job, takenRows.map((r) => r.applicantId));
    const lost = takenRows.filter((r) => !reserved.has(r.applicantId)).map((r) => r.id);
    if (lost.length > 0) {
      const skipped = await tx.jobRecipient.updateMany({
        where: { id: { in: lost }, status: "sending", retry_key: group.retryKey },
        data: { status: "skipped", error_code: "not_eligible", retry_key: null, sent_to: null, content: null, batch_size: null },
      });
      if (skipped.count > 0) await tx.backgroundJob.update({ where: { id: jobId }, data: { skipped: { increment: skipped.count } } });
    }
    const lostIds = new Set(lost);
    return taken.filter((c) => !lostIds.has(c.id));
  });
  if (claimed.length === 0) return null;
  if (claimed.length === group.rows.length) return group;
  // 一部だけ確保できた。人数を書き直し（送り直すときの確かめに使う）、確保できた行だけを送る
  const kept = new Set(claimed.map((c) => c.id));
  await prisma.jobRecipient.updateMany({
    where: { id: { in: [...kept] }, retry_key: group.retryKey, status: "sending" },
    data: { batch_size: kept.size },
  });
  return { ...group, rows: group.rows.filter((r) => kept.has(r.id)) };
}

/** 未送信の行を sending にして確保する（占有を持っているときだけ）。確保できた行の ID を返す */
async function claimRows(
  tx: Prisma.TransactionClient,
  jobId: string,
  token: string,
  retryKey: string,
  rows: Group["rows"],
  storeContent: boolean
): Promise<{ id: string }[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const to = rows.map((r) => r.to);
  const contents = rows.map((r) => (storeContent ? r.content : null));
  const now = new Date();
  return tx.$queryRaw<{ id: string }[]>`
    UPDATE "JobRecipient" AS r
    SET status = 'sending'::job_recipient_status,
        retry_key = ${retryKey}::uuid,
        batch_size = ${rows.length},
        sent_to = v.sent_to,
        content = v.content,
        first_attempted_at = COALESCE(r.first_attempted_at, ${now}),
        error_code = NULL,
        updated_at = ${now}
    FROM unnest(${ids}::uuid[], ${to}::text[], ${contents}::text[]) AS v(id, sent_to, content)
    WHERE r.id = v.id
      AND r.status = 'pending'::job_recipient_status
      AND EXISTS (SELECT 1 FROM "BackgroundJob" j WHERE j.id = ${jobId}::uuid AND j.lease_token = ${token}::uuid)
    RETURNING r.id`;
}

/** 1 つのまとまりを送り、結果を書く */
async function sendGroup(job: BackgroundJob, token: string, params: BroadcastParams, group: Group): Promise<GroupOutcome> {
  if (group.stamp) {
    // 分けた行は送る直前に時刻を書く（この後の 500・時間切れでは「届いたか分からない」として扱うため）
    await prisma.jobRecipient.updateMany({
      where: { id: { in: group.rows.map((r) => r.id) }, first_attempted_at: null },
      data: { first_attempted_at: new Date() },
    });
  }
  try {
    if (group.mode === "multicast") {
      await multicastText(group.rows.map((r) => r.to), params.text, group.retryKey);
    } else {
      await pushText(group.rows[0].to, group.rows[0].content, group.retryKey);
    }
  } catch (error) {
    const failure = classifyLineError(error);
    if (failure === "accepted") return markSent(job, params, group);
    if (failure === "bad_request") {
      // multicast がエラーを返したときは、そのまとまりの誰にも送られていない。
      // 1 件の不正な ID で全員が失敗しないよう、1 人ずつの push に分けて送り直す（ADR-0003 の LINE の送り方）
      if (group.mode === "multicast" && group.rows.length > 1) {
        await splitIntoPushes(group, params.text);
        return { kind: "split" };
      }
      await settle(job, group.rows.map((r) => r.id), "failed", "rejected", "sending");
      return { kind: "ok" };
    }
    // 受け付けられていない（レート・当月の上限・設定の誤り）なら、初めての試行の行は未送信に戻す。
    // 500・時間切れは届いたか分からないので sending のまま（同じキーで送り直す）
    if (group.fresh && failure !== "transient") await releaseToPending(job, token, group);
    return { kind: "stop", failure };
  }
  return markSent(job, params, group);
}

/**
 * multicast のまとまりを、1 人ずつの push（新しいキー、本文つき）に書き換える。次の繰り返しで送る。
 * multicast の 400 は誰にも送られていないので、分けた行はまだ 1 度も送っていない（first_attempted_at を空にして、
 * 429 などで受け付けられなければ未送信に戻せるようにする）
 */
async function splitIntoPushes(group: Group, text: string): Promise<void> {
  const ids = group.rows.map((r) => r.id);
  const keys = group.rows.map(() => randomUUID());
  await prisma.$executeRaw`
    UPDATE "JobRecipient" AS r
    SET retry_key = v.retry_key, batch_size = 1, content = ${text}, first_attempted_at = NULL, updated_at = ${new Date()}
    FROM unnest(${ids}::uuid[], ${keys}::uuid[]) AS v(id, retry_key)
    WHERE r.id = v.id AND r.status = 'sending'::job_recipient_status AND r.retry_key = ${group.retryKey}::uuid`;
}

/** 受け付けられていない初めての試行を、未送信に戻す（占有を持っているときだけ。引き継いだ呼び出しの行を戻さない） */
async function releaseToPending(job: BackgroundJob, token: string, group: Group): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const released = await tx.jobRecipient.updateManyAndReturn({
      where: { id: { in: group.rows.map((r) => r.id) }, status: "sending", retry_key: group.retryKey, job: { lease_token: token } },
      data: { status: "pending", retry_key: null, batch_size: null, sent_to: null, content: null, first_attempted_at: null },
      select: { applicant_id: true },
    });
    // アンケートは台帳の確保も外す（次に送るときに取り直す）
    if (isSurveyJobType(job.type)) await releaseSurveyRecipients(tx, job, released.map((r) => r.applicant_id));
  });
}

/**
 * LINE が受け付けた（2xx か 409）。状態の更新・送信履歴（LineMessage）の追加・件数の加算を同じトランザクションで行う。
 * 進んだので、再試行の回数は 0 に戻す。
 */
async function markSent(job: BackgroundJob, params: BroadcastParams, group: Group): Promise<GroupOutcome> {
  const ids = group.rows.map((r) => r.id);
  await prisma.$transaction(async (tx) => {
    // 送っている間に応募者が削除された行は、外部キーで一緒に消えている。今もある行だけを受付済みにする
    const updated = await tx.$queryRaw<{ id: string }[]>`
      UPDATE "JobRecipient" SET status = 'sent'::job_recipient_status, error_code = NULL, updated_at = ${new Date()}
      WHERE id = ANY(${ids}::uuid[]) AND status = 'sending'::job_recipient_status AND retry_key = ${group.retryKey}::uuid
      RETURNING id`;
    if (updated.length === 0) return;
    const sentIds = new Set(updated.map((u) => u.id));
    if (isSurveyJobType(job.type)) {
      // アンケートは台帳を受付済みにする（送信履歴の LineMessage は今までどおり書かない）
      await markSurveyRecipientsSent(tx, job, group.rows.filter((r) => sentIds.has(r.id)).map((r) => r.applicantId));
      await tx.backgroundJob.update({ where: { id: job.id }, data: { succeeded: { increment: updated.length }, attempts: 0 } });
      return;
    }
    const broadcast = await tx.lineBroadcast.findUnique({ where: { job_id: job.id }, select: { id: true } });
    // 履歴は今もいる応募者の分だけ（消えた応募者の分を書くと外部キーで全体が戻り、受け付けられた人まで要確認になる）
    const alive = new Set(
      (
        await tx.applicant.findMany({
          where: { id: { in: group.rows.filter((r) => sentIds.has(r.id)).map((r) => r.applicantId) } },
          select: { id: true },
        })
      ).map((a) => a.id)
    );
    if (broadcast && alive.size > 0) {
      await tx.lineMessage.createMany({
        data: group.rows.filter((r) => sentIds.has(r.id) && alive.has(r.applicantId)).map((r) => ({
          applicant_id: r.applicantId,
          broadcast_id: broadcast.id,
          direction: "outbound" as const,
          message_type: "text" as const,
          content: group.mode === "push" ? r.content : params.text,
        })),
        skipDuplicates: true,
      });
    }
    if (broadcast) await tx.lineBroadcast.update({ where: { id: broadcast.id }, data: { sent_count: { increment: updated.length } } });
    await tx.backgroundJob.update({ where: { id: job.id }, data: { succeeded: { increment: updated.length }, attempts: 0 } });
  });
  return { kind: "ok" };
}

const COUNTER: Partial<Record<JobRecipientStatus, "failed" | "unknown" | "skipped">> = {
  failed: "failed",
  unknown: "unknown",
  skipped: "skipped",
};

/** 行を失敗・要確認・対象外にして、ジョブの件数を足す（件数は終わるときに数え直す）。アンケートは台帳も合わせる */
async function settle(
  job: BackgroundJob,
  ids: string[],
  status: "failed" | "unknown" | "skipped",
  code: RecipientErrorCode,
  from?: JobRecipientStatus
): Promise<number> {
  if (ids.length === 0) return 0;
  return prisma.$transaction(async (tx) => {
    const updated = await tx.jobRecipient.updateManyAndReturn({
      where: { id: { in: ids }, ...(from ? { status: from } : { status: { in: ["pending", "sending"] } }) },
      data: { status, error_code: code },
      select: { applicant_id: true },
    });
    if (updated.length === 0) return 0;
    await tx.backgroundJob.update({ where: { id: job.id }, data: { [COUNTER[status]!]: { increment: updated.length } } });
    if (isSurveyJobType(job.type)) {
      const applicantIds = updated.map((u) => u.applicant_id);
      if (status === "unknown") await markSurveyRecipientsUnknown(tx, job, applicantIds);
      else await releaseSurveyRecipients(tx, job, applicantIds);
    }
    return updated.length;
  });
}

/** 結果が分からないまま 23 時間を超えた行は要確認にする（リトライキーが切れると二重に届くため、送らない） */
export async function expireStaleSending(jobId: string, known?: BackgroundJob): Promise<number> {
  const updated = await prisma.jobRecipient.updateManyAndReturn({
    where: { job_id: jobId, status: "sending", first_attempted_at: { lt: new Date(Date.now() - UNKNOWN_AFTER_MS) } },
    data: { status: "unknown", error_code: "expired" },
    select: { applicant_id: true },
  });
  if (updated.length === 0) return 0;
  await prisma.backgroundJob.update({ where: { id: jobId }, data: { unknown: { increment: updated.length } } });
  const job = known ?? (await prisma.backgroundJob.findUnique({ where: { id: jobId } }));
  if (job && isSurveyJobType(job.type)) await markSurveyRecipientsUnknown(prisma, job, updated.map((u) => u.applicant_id));
  return updated.length;
}

/**
 * 相手の状態ごとの件数を数え直して、ジョブと送信履歴に書く。
 * 受付済み（sent）は戻らないので、受付数は減らさない（応募者の削除・30 日の明細の削除で行が減っても、送った記録を残す）。
 * 全体の人数は今ある行の数にする（送る前に削除された応募者を外す。受付数を下回らないようにする）。
 * 明細が 1 行も無ければ（消した後）何も書かない。
 */
export async function recountBroadcast(jobId: string): Promise<Record<JobRecipientStatus, number>> {
  const groups = await prisma.jobRecipient.groupBy({ by: ["status"], where: { job_id: jobId }, _count: { _all: true } });
  const counts: Record<JobRecipientStatus, number> = { pending: 0, sending: 0, sent: 0, failed: 0, unknown: 0, skipped: 0 };
  for (const g of groups) counts[g.status] = g._count._all;
  if (groups.length === 0) return counts;
  // 全体の人数も今ある行で数え直す（送る前に削除された応募者の行は外部キーで消えるので、全体から外す）
  const rows = Object.values(counts).reduce((sum, n) => sum + n, 0);
  await prisma.$executeRaw`
    UPDATE "BackgroundJob"
    SET succeeded = GREATEST(succeeded, ${counts.sent}), failed = ${counts.failed}, unknown = ${counts.unknown},
        skipped = ${counts.skipped}, total = GREATEST(${rows}, GREATEST(succeeded, ${counts.sent}) + ${counts.failed + counts.unknown + counts.skipped}),
        updated_at = ${new Date()}
    WHERE id = ${jobId}::uuid`;
  await prisma.$executeRaw`
    UPDATE "LineBroadcast" SET sent_count = GREATEST(sent_count, ${counts.sent}) WHERE job_id = ${jobId}::uuid`;
  return counts;
}

/**
 * ジョブを止めたとき（失敗・取り消し）の送信先の後始末。未送信は送らない（対象外）、
 * 送ったかもしれない行は結果が分からない（要確認）。件数を数え直す。
 */
export async function stopRecipients(jobId: string, code: "stopped" | "cancelled"): Promise<void> {
  await prisma.jobRecipient.updateMany({ where: { job_id: jobId, status: "pending" }, data: { status: "skipped", error_code: code } });
  // 1 人ずつに分けた後、まだ 1 度も送っていない行は送っていないので「止めた」（要確認にしない）
  await prisma.jobRecipient.updateMany({
    where: { job_id: jobId, status: "sending", first_attempted_at: null },
    data: { status: "skipped", error_code: code },
  });
  await prisma.jobRecipient.updateMany({ where: { job_id: jobId, status: "sending" }, data: { status: "unknown", error_code: "stopped" } });
  // アンケートは台帳を送信先の状態に合わせる（送らなかった相手の確保を外し、要確認は要確認に）
  const job = await prisma.backgroundJob.findUnique({ where: { id: jobId } });
  if (job && isSurveyJobType(job.type)) await syncSurveyRecipientsAfterStop(job);
  await recountBroadcast(jobId);
}

/** 一時停止（占有を外し、通し番号を進めて、残っているタスクを止める） */
async function pauseJob(job: BackgroundJob, token: string, reason: BroadcastPauseReason): Promise<StepResult> {
  const paused = await prisma.backgroundJob.updateMany({
    where: { id: job.id, lease_token: token },
    data: { status: "paused", pause_reason: reason, paused_at: new Date(), next_seq: { increment: 1 }, lease_token: null, lease_until: null },
  });
  if (paused.count > 0) await recountBroadcast(job.id);
  if (paused.count > 0) {
    await logSecurityEvent({
      event: "job.paused",
      result: "failure",
      // LINE の設定の誤り（認証・設定なし）だけ通知が要る（ERROR）。それ以外（当月の上限など）は画面で担当者が気づいて直す（WARNING）
      severity: reason === "line_auth_error" || reason === "line_not_configured" ? "ERROR" : "WARNING",
      reason,
      message: `${jobName(job)}を一時停止しました`,
      staffId: job.created_by,
      jobType: job.type,
      jobId: job.id,
    });
  }
  return "skipped";
}

/** 時間の目安を超えた。通し番号を進めて占有を外し、次の一歩を積む */
async function continueLater(job: BackgroundJob, token: string): Promise<StepResult> {
  const released = await prisma.backgroundJob.updateMany({
    where: { id: job.id, lease_token: token },
    data: { next_seq: { increment: 1 }, lease_token: null, lease_until: null },
  });
  if (released.count === 0) return "skipped";
  try {
    await enqueueJobStep({ jobId: job.id, seq: job.next_seq + 1, attempt: 0 }, job.type);
  } catch {
    await logSecurityEvent({
      event: "job.enqueue_failed",
      result: "failure",
      severity: "ERROR",
      message: "ジョブの次の一歩をキューに積めませんでした（掃除役が積み直す）",
      staffId: job.created_by,
      jobType: job.type,
      jobId: job.id,
    });
  }
  return "done";
}

/** 未送信も送信中も無い。件数を確定して完了にする */
async function finishBroadcast(job: BackgroundJob, token: string): Promise<StepResult> {
  const counts = await recountBroadcast(job.id);
  const done = await prisma.backgroundJob.updateMany({
    where: { id: job.id, lease_token: token },
    data: {
      status: "completed",
      finished_at: new Date(),
      next_seq: { increment: 1 },
      lease_token: null,
      lease_until: null,
      attempts: 0,
    },
  });
  if (done.count === 0) return "skipped";
  const total = counts.sent + counts.failed + counts.unknown + counts.skipped;
  const survey = isSurveyJobType(job.type);
  const broadcast = survey ? null : await prisma.lineBroadcast.findUnique({ where: { job_id: job.id }, select: { id: true } });
  const troubled = counts.failed + counts.unknown;
  await logSecurityEvent({
    event: "job.finished",
    result: "success",
    message: `${jobName(job)}を終えました`,
    staffId: job.created_by,
    jobType: job.type,
    jobId: job.id,
    total,
    succeeded: counts.sent,
    failed: counts.failed,
  });
  // 監視の項目（kanshi）: LINE の送信の結果の件数。失敗・要確認があれば WARNING（通知はしない）
  await logSecurityEvent({
    event: "line.sent",
    result: troubled > 0 ? "failure" : "success",
    severity: troubled > 0 ? "WARNING" : "INFO",
    reason: troubled > 0 ? "partial_failure" : undefined,
    message: `${jobName(job)}を終えました（受付 ${counts.sent} 件・失敗 ${counts.failed} 件・要確認 ${counts.unknown} 件）`,
    staffId: job.created_by,
    targetType: survey ? "Survey" : "LineBroadcast",
    targetId: survey ? (job.params as SurveyJobParams).surveyId : broadcast?.id,
    jobType: job.type,
    jobId: job.id,
    total,
    succeeded: counts.sent,
    failed: counts.failed,
  });
  return "done";
}
