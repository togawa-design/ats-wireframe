import Link from "next/link";
import { GuardedForm } from "@/components/guarded-form";
import { prisma } from "@/lib/prisma";
import type { BackgroundJob } from "@/generated/prisma/client";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AutoRefresh } from "@/components/auto-refresh";
import { FocusOnMount } from "@/components/focus-on-mount";
import { accessibleApplicantWhere } from "@/lib/applicant-access";
import { isUuid } from "@/lib/uuid";
import type { BroadcastCursor } from "@/lib/jobs/broadcast-job";
import { isSurveyJobType } from "@/lib/jobs/line-job-types";
import type { SurveyJobParams } from "@/lib/jobs/survey-job";
import {
  BROADCAST_FAILURE_FALLBACK,
  BROADCAST_OP_DONE_LABELS,
  BROADCAST_OP_ERROR_LABELS,
  BROADCAST_REASON_LABELS,
  JOB_STATUS_BADGE,
  SURVEY_FAILURE_FALLBACK,
  SURVEY_REASON_LABELS,
  RECIPIENT_ERROR_LABELS,
  jobStatusLabel,
  jobTypeLabel,
  type BroadcastOp,
  type BroadcastOpError,
} from "@/lib/jobs/labels";
import { cancelBroadcast, pauseBroadcast, resolveUnknownRecipient, resumeBroadcast, retryFailedRecipients } from "./actions";
import { ConfirmSubmit } from "./confirm-submit";

type Staff = Parameters<typeof accessibleApplicantWhere>[0];

const dateFormat = new Intl.DateTimeFormat("ja-JP", { dateStyle: "short", timeStyle: "short", timeZone: "Asia/Tokyo" });
/** 失敗・要確認の一覧の 1 ページの人数 */
const LIST_PAGE = 50;
/** 一覧の人数を数える上限。これを超えたら「n 人以上」と出す（表示のたびに全件を数えない） */
const LIST_COUNT_CAP = 1000;
/** 対応が要る止まり方（設定の誤り）。バッジを目立たせる */
const NEEDS_ACTION = new Set(["line_auth_error", "line_not_configured"]);

/** 一覧のページ送りの位置（応募者ではなく送信先の行の ID）。形が違えば最初から */
function afterParam(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" && isUuid(value) ? value : undefined;
}

/** 失敗・要確認の相手の一覧。見てよい応募者だけを出す（作成した後に範囲が変わった人のため） */
async function recipientList(staff: Staff, jobId: string, status: "failed" | "unknown", after: string | undefined) {
  const where = { job_id: jobId, status, applicant: accessibleApplicantWhere(staff) };
  const [rows, total] = await Promise.all([
    prisma.jobRecipient.findMany({
      where: after ? { ...where, id: { gt: after } } : where,
      orderBy: { id: "asc" },
      take: LIST_PAGE + 1,
      select: {
        id: true,
        error_code: true,
        applicant: { select: { id: true, last_name: true, first_name: true } },
      },
    }),
    prisma.jobRecipient.count({ where, take: LIST_COUNT_CAP + 1 }),
  ]);
  const items = rows.slice(0, LIST_PAGE);
  const totalLabel = total > LIST_COUNT_CAP ? `${LIST_COUNT_CAP.toLocaleString()} 人以上` : `${total.toLocaleString()} 人`;
  return { items, total, totalLabel, next: rows.length > LIST_PAGE ? items[items.length - 1].id : null };
}

/** 止まった理由の言葉。当月の上限は、受付済みの人がいれば「途中で止めた」に分ける */
function reasonText(job: BackgroundJob): string | null {
  // アンケートは送信済みの人を除いて送るので、二重に届く心配の言葉を出さない
  const survey = isSurveyJobType(job.type);
  const fallback = survey ? SURVEY_FAILURE_FALLBACK : BROADCAST_FAILURE_FALLBACK;
  if (!job.pause_reason) return job.status === "failed" ? fallback : null;
  if (job.pause_reason === "quota_exceeded" && job.succeeded > 0) return BROADCAST_REASON_LABELS.quota_exceeded_midway;
  return (survey ? SURVEY_REASON_LABELS[job.pause_reason] : undefined) ?? BROADCAST_REASON_LABELS[job.pause_reason] ?? fallback;
}

export async function BroadcastJobView({
  staff,
  job,
  query,
}: {
  staff: Staff;
  job: BackgroundJob;
  query: Record<string, string | string[] | undefined>;
}) {
  const finished = job.status === "completed" || job.status === "failed" || job.status === "cancelled";
  const isSurvey = isSurveyJobType(job.type);
  const surveyParams = isSurvey ? (job.params as SurveyJobParams) : null;
  const kindName = jobTypeLabel(job.type, undefined);
  const [broadcast, survey, detailRow] = await Promise.all([
    isSurvey
      ? null
      : prisma.lineBroadcast.findUnique({
          where: { job_id: job.id },
          select: { template_text: true, tag: { select: { name: true } }, sender: { select: { name: true } } },
        }),
    // アンケートの送信・リマインドは、アンケート・送信対象のタグ・頼んだ人を出す（消えていたら出さない）
    surveyParams
      ? Promise.all([
          prisma.survey.findUnique({ where: { id: surveyParams.surveyId }, select: { id: true, title: true } }),
          surveyParams.tagId ? prisma.tag.findUnique({ where: { id: surveyParams.tagId }, select: { name: true } }) : null,
          prisma.staff.findUnique({ where: { id: job.created_by }, select: { name: true } }),
        ]).then(([s, tag, sender]) => ({ survey: s, tagName: tag?.name ?? null, senderName: sender?.name ?? null }))
      : null,
    // 明細はジョブが終わってから 30 日で消す。終わったジョブだけ、1 行でも残っているかを見る（見てよい範囲に関係なく）
    finished && (job.failed > 0 || job.unknown > 0)
      ? prisma.jobRecipient.findFirst({ where: { job_id: job.id }, select: { id: true } })
      : null,
  ]);
  const failedAfter = afterParam(query.failed_after);
  const unknownAfter = afterParam(query.unknown_after);
  const [failedList, unknownList] = await Promise.all([
    job.failed > 0 ? recipientList(staff, job.id, "failed", failedAfter) : null,
    job.unknown > 0 ? recipientList(staff, job.id, "unknown", unknownAfter) : null,
  ]);
  const rawError = typeof query.op_error === "string" ? query.op_error : undefined;
  const opError = rawError && rawError in BROADCAST_OP_ERROR_LABELS ? (rawError as BroadcastOpError) : undefined;
  const rawDone = typeof query.op_done === "string" ? query.op_done : undefined;
  const opDone = rawDone && rawDone in BROADCAST_OP_DONE_LABELS ? (rawDone as BroadcastOp) : undefined;

  const cursor = (job.prepare_cursor ?? {}) as BroadcastCursor;
  const active = job.status === "queued" || job.status === "running";
  const prepared = Boolean(cursor.done);
  const preparing = !prepared && active;
  const remaining = Math.max(0, job.total - job.succeeded - job.failed - job.unknown - job.skipped);
  const reason = reasonText(job);
  const detailsGone = finished && detailRow === null && (job.failed > 0 || job.unknown > 0);
  const canResend = job.status === "completed" || job.status === "paused" || job.status === "failed";
  const badgeVariant = job.status === "paused" && NEEDS_ACTION.has(job.pause_reason ?? "") ? "destructive" : JOB_STATUS_BADGE[job.status];

  const pageHref = (key: "failed_after" | "unknown_after", value: string | null) => {
    const params = new URLSearchParams();
    if (key !== "failed_after" && failedAfter) params.set("failed_after", failedAfter);
    if (key !== "unknown_after" && unknownAfter) params.set("unknown_after", unknownAfter);
    if (value) params.set(key, value);
    const qs = params.toString();
    return `/jobs/${job.id}${qs ? `?${qs}` : ""}`;
  };

  return (
    <div className="flex flex-col gap-6">
      <AutoRefresh active={active} />
      <div>
        <Link href="/jobs" className="inline-block py-3 text-sm text-muted-foreground underline-offset-4 hover:underline">
          <span aria-hidden="true">← </span>送信・書き出しの状況
        </Link>
        <h1 className="text-lg font-bold text-foreground">{kindName}</h1>
      </div>

      {opError && (
        <FocusOnMount>
          <p role="alert" className="rounded-md border border-destructive/40 bg-card px-4 py-3 text-sm text-destructive">
            {BROADCAST_OP_ERROR_LABELS[opError]}
          </p>
        </FocusOnMount>
      )}
      {opDone && !opError && (
        <FocusOnMount>
          <p role="status" className="rounded-md border border-border bg-card px-4 py-3 text-sm">
            {BROADCAST_OP_DONE_LABELS[opDone]}
          </p>
        </FocusOnMount>
      )}

      <Card className="border-border">
        <CardHeader>
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            状態
            <Badge variant={badgeVariant}>{jobStatusLabel(job.type, job.status)}</Badge>
          </h2>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 text-sm">
          {/* 読み上げは状態と理由だけ（件数は 4 秒ごとに変わるので外に出す） */}
          <div role="status" aria-live="polite" className="flex flex-col gap-1">
            {job.status === "queued" && <p>送信の順番を待っています。この画面を閉じても、順番が来たら送り始めます。</p>}
            {job.status === "running" && (preparing ? <p>送る相手を数えています。</p> : <p>送っています。</p>)}
            {job.status === "running" && <p>この画面を閉じても、送信は続きます。</p>}
            {job.status === "completed" && <p>送信を終えました。</p>}
            {!active && !prepared && <p>送る相手を数え終わる前に止まりました。</p>}
            {reason && <p className={job.status === "failed" ? "text-destructive" : undefined}>{reason}</p>}
          </div>
          {active && <p className="text-muted-foreground">送信中は、この画面を自動で更新します。</p>}

          {prepared && (
            <>
              <p className="text-base font-semibold tabular-nums">
                受付 {job.succeeded.toLocaleString()} 人 ／ 全 {job.total.toLocaleString()} 人
              </p>
              <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 tabular-nums">
                <dt className="text-muted-foreground">受付済み</dt>
                <dd>{job.succeeded.toLocaleString()} 人</dd>
                {remaining > 0 && !finished && (
                  <>
                    <dt className="text-muted-foreground">これから送る</dt>
                    <dd>{remaining.toLocaleString()} 人</dd>
                  </>
                )}
                <dt className="text-muted-foreground">失敗</dt>
                <dd>{job.failed.toLocaleString()} 人</dd>
                <dt className="text-muted-foreground">要確認（届いたか分からない）</dt>
                <dd>{job.unknown.toLocaleString()} 人</dd>
                <dt className="text-muted-foreground">送らなかった</dt>
                <dd>{job.skipped.toLocaleString()} 人</dd>
              </dl>
              <p className="text-xs text-muted-foreground">「受付済み」は LINE が受け付けた数です（相手が読んだかどうかではありません）。</p>
              {finished && remaining > 0 && (
                <p className="text-xs text-muted-foreground">
                  まだ送っていなかった {remaining.toLocaleString()} 人には送りません。人数の内訳は数分以内に数え直します（送る前に削除された応募者も含みます）。
                </p>
              )}
            </>
          )}

          <div className="flex flex-wrap gap-3">
            {active && (
              <GuardedForm action={pauseBroadcast}>
                <input type="hidden" name="job_id" value={job.id} />
                <ConfirmSubmit variant="outline" className="h-11 px-4" pendingLabel="止めています...">
                  一時停止
                </ConfirmSubmit>
              </GuardedForm>
            )}
            {job.status === "paused" && (
              <GuardedForm action={resumeBroadcast} kind="line">
                <input type="hidden" name="job_id" value={job.id} />
                <ConfirmSubmit
                  className="h-11 px-4"
                  confirmText={`${kindName}を再開しますか？まだ送っていない相手に、続きから送ります。`}
                  pendingLabel="再開しています..."
                >
                  再開する
                </ConfirmSubmit>
              </GuardedForm>
            )}
            {job.status === "completed" && job.failed > 0 && !detailsGone && (
              <GuardedForm action={retryFailedRecipients} kind="line">
                <input type="hidden" name="job_id" value={job.id} />
                <ConfirmSubmit
                  variant="outline"
                  className="h-11 px-4"
                  confirmText={`失敗した ${job.failed.toLocaleString()} 人に、もう一度送りますか？`}
                  pendingLabel="受け付けています..."
                >
                  失敗した相手にもう一度送る
                </ConfirmSubmit>
              </GuardedForm>
            )}
            {(active || job.status === "paused") && (
              <GuardedForm action={cancelBroadcast}>
                <input type="hidden" name="job_id" value={job.id} />
                <ConfirmSubmit
                  variant="outline"
                  className="h-11 px-4 text-destructive hover:text-destructive"
                  confirmText={`${kindName}を取り消しますか？まだ送っていない相手には送りません。取り消すと元に戻せません。`}
                  pendingLabel="取り消しています..."
                >
                  取り消す
                </ConfirmSubmit>
              </GuardedForm>
            )}
            {(job.status === "failed" || job.status === "cancelled") && !isSurvey && (
              <Link href="/line-send" className="inline-block py-3 text-sm text-primary underline-offset-4 hover:underline">
                LINE 送信の画面へ
              </Link>
            )}
          </div>

          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-muted-foreground">
            {survey && (
              <>
                <dt>アンケート</dt>
                <dd className="min-w-0 break-words">
                  {survey.survey ? (
                    <Link href={`/masters/surveys/${survey.survey.id}`} className="inline-block py-3 text-primary underline-offset-4 hover:underline">
                      {survey.survey.title}
                    </Link>
                  ) : (
                    "（削除されたアンケート）"
                  )}
                </dd>
              </>
            )}
            {job.type === "survey_remind" ? (
              <>
                <dt>送信対象</dt>
                <dd>案内を受け付けた未回答の人</dd>
              </>
            ) : (
              <>
                <dt>送信対象</dt>
                <dd>
                  {survey
                    ? surveyParams?.tagId
                      ? (survey.tagName ?? "（削除されたタグ）")
                      : "全員(新卒・LINE連携済み・未送信)"
                    : (broadcast?.tag?.name ?? "全員(新卒・LINE連携済み)")}
                </dd>
              </>
            )}
            {(broadcast || survey?.senderName) && (
              <>
                <dt>送った人</dt>
                <dd>{broadcast ? broadcast.sender.name : survey?.senderName}</dd>
              </>
            )}
            <dt>頼んだ日時</dt>
            <dd>{dateFormat.format(job.created_at)}</dd>
            {job.finished_at && (
              <>
                <dt>終わった日時</dt>
                <dd>{dateFormat.format(job.finished_at)}</dd>
              </>
            )}
          </dl>
          {broadcast && (
            <div className="flex flex-col gap-1">
              <h3 className="text-sm font-semibold">本文（差し込み前）</h3>
              <p className="max-w-xl whitespace-pre-wrap break-words rounded-md border border-border px-3 py-2">{broadcast.template_text}</p>
            </div>
          )}
        </CardContent>
      </Card>

      {detailsGone && (
        <p className="text-sm text-muted-foreground">
          送った相手ごとの記録は、送信が終わってから 30 日で消えるため、人数だけを出しています。
        </p>
      )}

      {unknownList && unknownList.total > 0 && (
        <Card className="border-border">
          <CardHeader>
            <h2 className="text-sm font-semibold">要確認の相手（{unknownList.totalLabel}）</h2>
            <p className="text-sm text-muted-foreground">
              届いたか分からない相手です。二重に届かないよう、自動では送り直しません。相手に確かめてから選んでください。
              {job.status === "cancelled" && " 取り消したため、送り直しはできません。"}
              {active && " 送り直しは、送信が終わるか一時停止してから選べます。"}
            </p>
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>応募者</TableHead>
                    <TableHead>理由</TableHead>
                    <TableHead>操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {unknownList.items.map((row) => {
                    const name = `${row.applicant.last_name} ${row.applicant.first_name}`;
                    return (
                      <TableRow key={row.id}>
                        <TableCell>
                          <Link href={`/applicants/${row.applicant.id}`} className="inline-block py-3 text-primary underline-offset-4 hover:underline">
                            {name}
                          </Link>
                        </TableCell>
                        <TableCell className="min-w-48 whitespace-normal text-sm text-muted-foreground">
                          {RECIPIENT_ERROR_LABELS[row.error_code ?? ""] ?? "—"}
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap gap-2">
                            <GuardedForm action={resolveUnknownRecipient}>
                              <input type="hidden" name="job_id" value={job.id} />
                              <input type="hidden" name="recipient_id" value={row.id} />
                              <input type="hidden" name="op" value="mark_delivered" />
                              <ConfirmSubmit
                                variant="outline"
                                className="h-11 px-3"
                                aria-label={`${name}さんには届いていた`}
                                confirmText={`${name}さんには届いていたとして記録しますか？送り直しはしません。元に戻せません。`}
                              >
                                届いていた
                              </ConfirmSubmit>
                            </GuardedForm>
                            {canResend && (
                              <GuardedForm action={resolveUnknownRecipient}>
                                <input type="hidden" name="job_id" value={job.id} />
                                <input type="hidden" name="recipient_id" value={row.id} />
                                <input type="hidden" name="op" value="resend_unknown" />
                                <ConfirmSubmit variant="outline" className="h-11 px-3" aria-label={`${name}さんに送り直す`}>
                                  送り直す
                                </ConfirmSubmit>
                              </GuardedForm>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
            <ListNav
              label="要確認の相手のページ送り"
              shown={unknownList.items.length}
              total={unknownList.totalLabel}
              firstHref={unknownAfter ? pageHref("unknown_after", null) : null}
              nextHref={unknownList.next ? pageHref("unknown_after", unknownList.next) : null}
            />
          </CardContent>
        </Card>
      )}

      {failedList && failedList.total > 0 && (
        <Card className="border-border">
          <CardHeader>
            <h2 className="text-sm font-semibold">失敗した相手（{failedList.totalLabel}）</h2>
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>応募者</TableHead>
                    <TableHead>理由</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {failedList.items.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell>
                        <Link href={`/applicants/${row.applicant.id}`} className="inline-block py-3 text-primary underline-offset-4 hover:underline">
                          {row.applicant.last_name} {row.applicant.first_name}
                        </Link>
                      </TableCell>
                      <TableCell className="whitespace-normal text-sm text-muted-foreground">
                        {RECIPIENT_ERROR_LABELS[row.error_code ?? ""] ?? "—"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <ListNav
              label="失敗した相手のページ送り"
              shown={failedList.items.length}
              total={failedList.totalLabel}
              firstHref={failedAfter ? pageHref("failed_after", null) : null}
              nextHref={failedList.next ? pageHref("failed_after", failedList.next) : null}
            />
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function ListNav({
  label,
  shown,
  total,
  firstHref,
  nextHref,
}: {
  label: string;
  shown: number;
  total: string;
  firstHref: string | null;
  nextHref: string | null;
}) {
  if (!firstHref && !nextHref) return null;
  const linkClass = buttonVariants({ variant: "outline", className: "h-11 px-4" });
  return (
    <nav aria-label={label} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
      <p className="text-muted-foreground">
        全 {total}（このページに {shown.toLocaleString()} 人）
      </p>
      <div className="flex gap-2">
        {firstHref && (
          <Link href={firstHref} className={linkClass}>
            最初へ
          </Link>
        )}
        {nextHref && (
          <Link href={nextHref} className={linkClass}>
            次へ
          </Link>
        )}
      </div>
    </nav>
  );
}
