import Link from "next/link";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { accessibleApplicantWhere } from "@/lib/applicant-access";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { SendForm } from "./send-form";
import { requireStaff } from "@/lib/auth";
import { canSendLine } from "@/lib/permissions";
import { logPermissionDenied } from "@/lib/security-log";
import { getBroadcastHistory } from "@/lib/line/broadcast-history";
import { jobStatusLabel } from "@/lib/jobs/labels";
import type { BackgroundJobStatus } from "@/generated/prisma/client";

export default async function LineSendPage() {
  const staff = await requireStaff();
  if (!staff || !canSendLine(staff)) {
    if (staff) await logPermissionDenied({ staffId: staff.id, permission: "send_line", targetType: "/line-send" });
    redirect("/");
  }

  const [tags, recipientCount, history] = await Promise.all([
    prisma.tag.findMany({ orderBy: { name: "asc" } }),
    prisma.applicant.count({
      where: { hire_type: "new_grad", line_user_id: { not: null }, AND: [accessibleApplicantWhere(staff)] },
    }),
    getBroadcastHistory(staff),
  ]);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-lg font-bold text-foreground">LINEメッセージ送信</h1>
        <p className="text-sm text-muted-foreground">
          タグで絞り込んだ新卒応募者(LINE連携済み)にテキストメッセージを一斉送信します。中途応募者はLINE機能の対象外です。
          送信は裏で進み、進み具合は「送信・書き出しの状況」で見られます。
        </p>
      </div>

      <Card className="border-border">
        <CardHeader>
          <CardTitle className="text-sm">
            現在LINE連携済みの新卒応募者: {recipientCount}名
          </CardTitle>
        </CardHeader>
        <CardContent>
          <SendForm tags={tags} />
        </CardContent>
      </Card>

      <Card className="border-border">
        <CardHeader>
          <CardTitle className="text-sm">送信履歴(FR033)</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>送信日時</TableHead>
                <TableHead>本文</TableHead>
                <TableHead>タグ</TableHead>
                <TableHead>送信者</TableHead>
                <TableHead className="text-right">対象数</TableHead>
                <TableHead className="text-right">受付数</TableHead>
                <TableHead className="text-right">開封数</TableHead>
                <TableHead>状態</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {history.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} className="text-center text-muted-foreground">
                    送信履歴がまだありません
                  </TableCell>
                </TableRow>
              )}
              {history.map((item) => (
                <TableRow key={item.id}>
                  <TableCell className="text-sm text-muted-foreground">
                    {new Intl.DateTimeFormat("ja-JP", {
                      dateStyle: "short",
                      timeStyle: "short",
                      timeZone: "Asia/Tokyo",
                    }).format(item.sentAt)}
                  </TableCell>
                  <TableCell className="max-w-xs truncate text-sm">{item.templateText}</TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {item.tagName ?? "(全員)"}
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {item.senderName}
                  </TableCell>
                  <TableCell className="text-right">
                    {/* 裏で送るものは、相手を数え終わるまで 0。数えている間はそう出す */}
                    {item.recipientCount === 0 && (item.jobStatus === "queued" || item.jobStatus === "running") ? "数えています" : item.recipientCount}
                  </TableCell>
                  <TableCell className="text-right">{item.sentCount}</TableCell>
                  <TableCell className="text-right">{item.openedCount}</TableCell>
                  <TableCell className="text-sm">
                    {item.jobId ? (
                      <Link href={`/jobs/${item.jobId}`} className="inline-block py-2 text-primary underline-offset-4 hover:underline">
                        {jobStatusLabel("line_broadcast", item.jobStatus as BackgroundJobStatus)}
                      </Link>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
