import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { AutoRefresh } from "@/components/auto-refresh";
import { FocusOnMount } from "@/components/focus-on-mount";
import { requireStaff } from "@/lib/auth";
import { canExport, restrictedPositionType } from "@/lib/permissions";
import { logPermissionDenied } from "@/lib/security-log";
import { isUuid } from "@/lib/uuid";
import { exportDefinitionForJobType, type ExportScope } from "@/lib/export/definitions";
import { EXPORT_FILE_TTL_MS } from "@/lib/jobs/config";
import { exportInvalidatedByDeletion } from "@/lib/jobs/export-validity";
import {
  DOWNLOAD_ERROR_LABELS,
  isExportExpired,
  isJobActive,
  JOB_FAILURE_FALLBACK,
  JOB_FAILURE_LABELS,
  JOB_STATUS_BADGE,
  JOB_STATUS_LABELS,
  type DownloadError,
} from "@/lib/jobs/labels";
import { canAccessBroadcastJob } from "@/lib/jobs/broadcast-access";
import { BroadcastJobView } from "./broadcast-view";
import { isLineJobType } from "@/lib/jobs/line-job-types";

const dateFormat = new Intl.DateTimeFormat("ja-JP", { dateStyle: "short", timeStyle: "short", timeZone: "Asia/Tokyo" });
const TTL_HOURS = EXPORT_FILE_TTL_MS / 3_600_000;

/**
 * ジョブの進み具合（ADR-0003）。動いている間は 4 秒ごとに読み直す。
 * 書き出しは作成した本人だけ、LINE で送るジョブ（一斉送信・アンケート）は送信履歴と同じ範囲（canAccessBroadcastJob）が見られる。
 */
export default async function JobPage({ params, searchParams }: PageProps<"/jobs/[id]">) {
  const staff = await requireStaff();
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const job = await prisma.backgroundJob.findUnique({ where: { id } });
  if (job && isLineJobType(job.type)) {
    if (!canAccessBroadcastJob(staff, job)) {
      await logPermissionDenied({ staffId: staff.id, permission: "send_line", reason: "not_owner", targetType: "/jobs" });
      notFound();
    }
    return <BroadcastJobView staff={staff} job={job} query={await searchParams} />;
  }
  if (job && job.created_by !== staff.id) {
    // 他人のジョブは、存在しないジョブと同じ扱い（記録だけ残す）
    await logPermissionDenied({ staffId: staff.id, permission: "export", reason: "not_owner", targetType: "/jobs" });
  }
  if (!job || job.created_by !== staff.id) notFound();

  const query = await searchParams;
  const rawError = typeof query.download_error === "string" ? query.download_error : undefined;
  const downloadError = rawError && rawError in DOWNLOAD_ERROR_LABELS ? (rawError as DownloadError) : undefined;

  const definition = exportDefinitionForJobType(job.type);
  const active = isJobActive(job.status);
  const expired = isExportExpired(job.expires_at);
  const allowed = canExport(staff) && restrictedPositionType(staff) === ((job.scope as ExportScope).positionType ?? null);
  // 期限内なのにファイルが無い・作成後に応募者の削除があった（ダウンロードの経路と同じ判定）
  const removed =
    job.status === "completed" && !expired && (!job.file_path || (await exportInvalidatedByDeletion(job.started_at)));
  const downloadable = job.status === "completed" && !expired && !removed && allowed;

  return (
    <div className="flex flex-col gap-6">
      <AutoRefresh active={active} />
      <div>
        <Link href="/jobs" className="inline-block py-3 text-sm text-muted-foreground underline-offset-4 hover:underline">
          <span aria-hidden="true">← </span>送信・書き出しの状況
        </Link>
        <h1 className="text-lg font-bold text-foreground">{definition?.label ?? "書き出し"}</h1>
      </div>

      {downloadError && (
        <FocusOnMount>
          <p role="alert" className="rounded-md border border-destructive/40 bg-card px-4 py-3 text-sm text-destructive">
            {DOWNLOAD_ERROR_LABELS[downloadError]}
          </p>
        </FocusOnMount>
      )}

      <Card className="border-border">
        <CardHeader>
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            状態
            <Badge variant={JOB_STATUS_BADGE[job.status]}>{JOB_STATUS_LABELS[job.status]}</Badge>
          </h2>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 text-sm">
          <div role="status" aria-live="polite">
            {job.status === "queued" && <p>作成の順番を待っています。この画面を閉じても、順番が来たら作り始めます。</p>}
            {job.status === "running" && <p>ファイルを作っています。この画面を閉じても作成は続きます。終わるとここからダウンロードできます。</p>}
            {active && <p className="mt-1 text-muted-foreground">作成中は、この画面を自動で更新します。</p>}
            {job.status === "completed" && !expired && !removed && (
              <p>
                {job.total.toLocaleString()} 件のファイルができました。
                {job.expires_at && `${dateFormat.format(job.expires_at)} まで（作成から ${TTL_HOURS} 時間）ダウンロードできます。`}
              </p>
            )}
            {job.status === "completed" && expired && (
              <p>保存期間（作成から {TTL_HOURS} 時間）が過ぎたため、ファイルは消えました。必要なら、もう一度書き出してください。</p>
            )}
            {removed && <p>{DOWNLOAD_ERROR_LABELS.deleted}</p>}
            {job.status === "completed" && !expired && !removed && !allowed && <p>{DOWNLOAD_ERROR_LABELS.scope_changed}</p>}
            {job.status === "failed" && (
              <p className="text-destructive">{JOB_FAILURE_LABELS[job.pause_reason ?? ""] ?? JOB_FAILURE_FALLBACK}</p>
            )}
          </div>

          {downloadable && (
            <div className="flex flex-col gap-1">
              {/* ファイルは権限を確かめる経路から渡す（署名付き URL は使わない） */}
              <Button asChild className="h-11 self-start px-4">
                <a href={`/api/files/exports/${job.id}`}>CSV をダウンロード</a>
              </Button>
              <p className="text-xs text-muted-foreground">ダウンロードも、書き出しの回数（1 時間に 10 回）に数えます。</p>
            </div>
          )}

          {(job.status === "failed" || expired || removed) && (
            <Link href="/analytics" className="inline-block py-2 text-sm text-primary underline-offset-4 hover:underline">
              分析・レポートから書き出す
            </Link>
          )}

          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-muted-foreground">
            <dt>頼んだ日時</dt>
            <dd>{dateFormat.format(job.created_at)}</dd>
            {job.finished_at && (
              <>
                <dt>終わった日時</dt>
                <dd>{dateFormat.format(job.finished_at)}</dd>
              </>
            )}
          </dl>
        </CardContent>
      </Card>
    </div>
  );
}
