import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PageNav } from "@/components/page-nav";
import { AutoRefresh } from "@/components/auto-refresh";
import { requireStaff } from "@/lib/auth";
import { cursorArgs, pageHref, parseCursor, splitPage } from "@/lib/pagination";
import { exportDefinitionForJobType, exportJobThreshold } from "@/lib/export/definitions";
import { canExport } from "@/lib/permissions";
import { EXPORT_FILE_TTL_MS } from "@/lib/jobs/config";
import { isExportExpired, isJobActive, JOB_STATUS_BADGE, jobStatusLabel, jobTypeLabel } from "@/lib/jobs/labels";
import type { BackgroundJob } from "@/generated/prisma/client";
import { isLineJobType } from "@/lib/jobs/line-job-types";

/** 一覧の状態の言葉。完了でもファイルが無いもの（期限切れ・削除）は分けて出す */
function statusLabel(job: BackgroundJob): { label: string; variant: "default" | "secondary" | "outline" | "destructive" } {
  const isExport = !isLineJobType(job.type);
  if (isExport && job.status === "completed" && isExportExpired(job.expires_at)) return { label: "期限切れ", variant: "outline" };
  if (isExport && job.status === "completed" && !job.file_path) return { label: "ファイル削除済み", variant: "outline" };
  return { label: jobStatusLabel(job.type, job.status), variant: JOB_STATUS_BADGE[job.status] };
}

const dateFormat = new Intl.DateTimeFormat("ja-JP", { dateStyle: "short", timeStyle: "short", timeZone: "Asia/Tokyo" });

/** 自分が頼んだ LINE の送信（一斉送信・アンケート）と書き出し（裏で動かすもの）の一覧。50 件ずつ（ADR-0003 の進み具合の画面） */
export default async function JobsPage({ searchParams }: PageProps<"/jobs">) {
  const staff = await requireStaff();
  const params = await searchParams;
  const cursor = parseCursor(params);
  const where = { created_by: staff.id };
  const [rows, total] = await Promise.all([
    prisma.backgroundJob.findMany({
      where,
      orderBy: [{ created_at: "desc" }, { id: "desc" }],
      ...cursorArgs(cursor),
    }),
    prisma.backgroundJob.count({ where }),
  ]);
  const { items, nextCursor } = splitPage(rows);
  const active = items.some((job) => isJobActive(job.status));

  return (
    <div className="flex flex-col gap-6">
      <AutoRefresh active={active} />
      <div>
        <h1 className="text-lg font-bold text-foreground">送信・書き出しの状況</h1>
        <p className="text-sm text-muted-foreground">
          LINE の一斉送信・アンケートの送信とリマインドと、{exportJobThreshold().toLocaleString()} 件を超える CSV の書き出しは、画面を閉じても裏で続きます。
          CSV はできたらここからダウンロードできます（作ったファイルは {EXPORT_FILE_TTL_MS / 3_600_000} 時間で消えます）。
          ここにはあなたが頼んだ分だけが出ます。
          {active && " 動いているものがある間は、この画面を自動で更新します。"}
        </p>
        {!canExport(staff) && (
          <p className="mt-2 text-sm text-muted-foreground">あなたの権限では CSV の書き出しはできません（管理者・採用担当だけ）。</p>
        )}
      </div>
      <Card className="border-border">
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>頼んだ日時</TableHead>
                <TableHead>内容</TableHead>
                <TableHead>状態</TableHead>
                <TableHead className="text-right">件数（LINE の送信は受付数 / 全体）</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.length === 0 && (
                <TableRow>
                  <TableCell colSpan={4} className="text-center text-muted-foreground">
                    まだありません。
                    {canExport(staff) && (
                      <>
                        {" "}
                        <Link href="/analytics" className="inline-block py-2 text-primary underline-offset-4 hover:underline">
                          分析・レポートから書き出す
                        </Link>
                      </>
                    )}
                  </TableCell>
                </TableRow>
              )}
              {items.map((job) => (
                <TableRow key={job.id}>
                  <TableCell className="text-sm text-muted-foreground">{dateFormat.format(job.created_at)}</TableCell>
                  <TableCell>
                    <Link href={`/jobs/${job.id}`} className="inline-block py-3 text-sm font-medium text-primary underline-offset-4 hover:underline">
                      {jobTypeLabel(job.type, exportDefinitionForJobType(job.type)?.label)}
                    </Link>
                  </TableCell>
                  <TableCell>
                    <Badge variant={statusLabel(job).variant}>{statusLabel(job).label}</Badge>
                  </TableCell>
                  <TableCell className="text-right text-sm tabular-nums">
                    {isLineJobType(job.type)
                      ? job.total === 0 && isJobActive(job.status)
                        ? "数えています"
                        : `${job.succeeded.toLocaleString()} / ${job.total.toLocaleString()}`
                      : job.status === "completed"
                        ? job.total.toLocaleString()
                        : "—"}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <PageNav
            total={total}
            shown={items.length}
            isFirstPage={!cursor}
            firstHref={pageHref("/jobs", params, null)}
            nextHref={nextCursor ? pageHref("/jobs", params, nextCursor) : null}
          />
        </CardContent>
      </Card>
    </div>
  );
}
