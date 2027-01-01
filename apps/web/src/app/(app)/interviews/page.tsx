import { prisma } from "@/lib/prisma";
import { GuardedForm } from "@/components/guarded-form";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { createInterview, deleteInterview } from "./actions";
import { DeleteButton } from "@/components/delete-button";
import { requireStaff } from "@/lib/auth";
import { canRecordInterview, canDeleteInterview, isRestrictedToOwnApplicants } from "@/lib/permissions";
import { accessibleApplicantWhere } from "@/lib/applicant-access";
import { cursorArgs, pageHref, parseCursor, splitPage } from "@/lib/pagination";
import { PageNav } from "@/components/page-nav";
import { CandidatePicker } from "./candidate-picker";
import { formatJst } from "@/lib/jst";

export default async function InterviewsPage({ searchParams }: PageProps<"/interviews">) {
  const staff = await requireStaff();
  const canCreate = canRecordInterview(staff);
  const canDelete = canDeleteInterview(staff);
  const restrictToOwn = isRestrictedToOwnApplicants(staff);
  const rawSearchParams = await searchParams;
  const requestedCursor = parseCursor(rawSearchParams);

  // 見てよい応募者（面接官は担当だけ・職種区分）の面接に限る。面接官は自分の面接だけ
  const interviewWhere = {
    AND: [
      restrictToOwn ? { interviewer_id: staff.id } : {},
      { selection: { applicant: accessibleApplicantWhere(staff) } },
    ],
  };
  // カーソルは、今の条件で見られる行のものだけを使う（範囲外の id を起点にしない）
  const cursor =
    requestedCursor && (await prisma.interview.count({ where: { AND: [interviewWhere, { id: requestedCursor }] } }))
      ? requestedCursor
      : undefined;
  const [interviewRows, total, staffList] = await Promise.all([
    // 一度に出すのは 50 件まで。続きはカーソルで開く
    prisma.interview.findMany({
      where: interviewWhere,
      include: { selection: { include: { applicant: true } }, stage: true, interviewer: true },
      orderBy: [{ scheduled_at: "desc" }, { id: "desc" }],
      ...cursorArgs(cursor),
    }),
    prisma.interview.count({ where: interviewWhere }),
    // 面接官は自分しか選べない（記録の操作でも自分に固定する）
    prisma.staff.findMany({
      where: restrictToOwn ? { id: staff.id } : { is_active: true, role: { not: "viewer" } },
      orderBy: { name: "asc" },
    }),
  ]);
  const { items: interviews, nextCursor } = splitPage(interviewRows);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-lg font-bold text-foreground">面接</h1>
        <p className="text-sm text-muted-foreground">
          面接の実施記録を管理します。評価は現時点では簡易サマリー(点数・メモ)のみです。
        </p>
      </div>

      {canCreate && (
      <Card className="border-border">
        <CardHeader>
          <CardTitle className="text-sm">面接記録を登録</CardTitle>
        </CardHeader>
        <CardContent>
          <GuardedForm action={createInterview} className="flex flex-wrap items-end gap-3">
            <CandidatePicker />
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="interviewer_id">面接官</Label>
              <select
                id="interviewer_id"
                name="interviewer_id"
                required
                className="h-9 w-40 rounded-md border border-input bg-transparent px-3 text-sm"
              >
                <option value="">選択してください</option>
                {staffList.map((staffMember) => (
                  <option key={staffMember.id} value={staffMember.id}>
                    {staffMember.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="scheduled_at">面接日時</Label>
              <Input
                id="scheduled_at"
                name="scheduled_at"
                type="datetime-local"
                required
                className="w-56"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="score">評価(1〜5)</Label>
              <Input
                id="score"
                name="score"
                type="number"
                min={1}
                max={5}
                placeholder="任意"
                className="w-24"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="notes">メモ</Label>
              <Input id="notes" name="notes" placeholder="任意" className="w-56" />
            </div>
            <Button type="submit">登録</Button>
          </GuardedForm>
        </CardContent>
      </Card>
      )}

      <Card className="border-border">
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>応募者</TableHead>
                <TableHead>ステージ</TableHead>
                <TableHead>面接官</TableHead>
                <TableHead>面接日時</TableHead>
                <TableHead>評価</TableHead>
                {canDelete && <TableHead className="text-right">操作</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {interviews.length === 0 && (
                <TableRow>
                  <TableCell colSpan={canDelete ? 6 : 5} className="text-center text-muted-foreground">
                    {cursor ? "このページに表示する面接記録はありません。「最初へ」から開き直してください" : "面接記録がまだありません"}
                  </TableCell>
                </TableRow>
              )}
              {interviews.map((interview) => (
                <TableRow key={interview.id}>
                  <TableCell>
                    {interview.selection.applicant.last_name}{" "}
                    {interview.selection.applicant.first_name}
                  </TableCell>
                  <TableCell>
                    <Badge variant="secondary">{interview.stage.name}</Badge>
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {interview.interviewer.name}
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {formatJst(interview.scheduled_at)}
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {interview.score ? `${interview.score}/5` : "—"}
                    {interview.notes && (
                      <span className="ml-1 text-xs text-muted-foreground/70">
                        ({interview.notes})
                      </span>
                    )}
                  </TableCell>
                  {canDelete && (
                    <TableCell className="text-right">
                      <DeleteButton
                        id={interview.id}
                        action={deleteInterview}
                        confirmText="この面接記録を削除しますか?"
                      />
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <PageNav
            total={total}
            shown={interviews.length}
            isFirstPage={!cursor}
            firstHref={pageHref("/interviews", rawSearchParams, null)}
            nextHref={nextCursor ? pageHref("/interviews", rawSearchParams, nextCursor) : null}
          />
        </CardContent>
      </Card>
    </div>
  );
}
