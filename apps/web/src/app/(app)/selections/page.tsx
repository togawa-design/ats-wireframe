import { prisma } from "@/lib/prisma";
import { RESULT_LABELS } from "./result-labels";
import { ViewToggle, type SelectionsView } from "./view-toggle";
import { KanbanBoard } from "./kanban-board";
import { SelectionsListView } from "./list-view";
import { requireStaff } from "@/lib/auth";
import { canManage, isRestrictedToOwnApplicants, restrictedPositionType } from "@/lib/permissions";
import { PAGE_SIZE, cursorArgs, pageHref, parseCursor, splitPage } from "@/lib/pagination";
import { PageNav } from "@/components/page-nav";
import { isUuid } from "@/lib/uuid";
import type { Prisma } from "@/generated/prisma/client";

/** 新しい順（選考の作成日時。索引 selection_created_idx・selection_stage_created_idx で読む）。 */
const NEWEST_FIRST: Prisma.SelectionOrderByWithRelationInput[] = [{ created_at: "desc" }, { id: "desc" }];

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

export default async function SelectionsPage({ searchParams }: PageProps<"/selections">) {
  const staff = await requireStaff();
  const canEdit = canManage(staff);
  const restrictToOwn = isRestrictedToOwnApplicants(staff);
  const positionType = restrictedPositionType(staff);
  const params = await searchParams;

  const conditions: Prisma.SelectionWhereInput[] = [];
  if (restrictToOwn) conditions.push({ assigned_to: staff!.id });
  // FR095: 職種区分によるアクセス制限(未設定の応募者は全員が閲覧可能)。
  if (positionType) {
    conditions.push({
      applicant: { OR: [{ position_type: positionType }, { position_type: null }] },
    });
  }

  // カンバンは編集できる人だけが使うので、見るだけの人は最初からリストを開く
  const requestedView = one(params.view);
  const view: SelectionsView = requestedView === "list" || !canEdit ? "list" : "kanban";

  const defaultFlow = await prisma.selectionFlow.findFirst({
    where: { is_default: true },
    include: { stages: { orderBy: { order: "asc" } } },
  });
  const stages = defaultFlow?.stages ?? [];

  let content: React.ReactNode;
  if (view === "kanban") {
    // 列ごとに新しい順に PAGE_SIZE 件まで。件数は列ごとに DB で数える（全件は読まない）
    const [perStage, counts] = await Promise.all([
      Promise.all(
        stages.map((stage) =>
          prisma.selection.findMany({
            where: { AND: [...conditions, { current_stage_id: stage.id }] },
            include: { applicant: true, assignee: true },
            orderBy: NEWEST_FIRST,
            take: PAGE_SIZE,
          })
        )
      ),
      prisma.selection.groupBy({
        by: ["current_stage_id"],
        where: { AND: [...conditions, { current_stage_id: { in: stages.map((s) => s.id) } }] },
        _count: { _all: true },
      }),
    ]);
    const kanbanCards = perStage.flat().map((selection) => ({
      id: selection.id,
      applicantName: `${selection.applicant.last_name} ${selection.applicant.first_name}`,
      stageId: selection.current_stage_id,
      resultLabel: RESULT_LABELS[selection.result],
      assigneeName: selection.assignee?.name ?? null,
    }));
    const stageTotals = Object.fromEntries(counts.map((c) => [c.current_stage_id, c._count._all]));
    content = <KanbanBoard stages={stages} initialCards={kanbanCards} stageTotals={stageTotals} />;
  } else {
    const rawStageId = one(params.stage_id);
    const stageFilter = rawStageId && isUuid(rawStageId) ? stages.find((s) => s.id === rawStageId) : undefined;
    const where: Prisma.SelectionWhereInput = {
      AND: [...conditions, ...(stageFilter ? [{ current_stage_id: stageFilter.id }] : [])],
    };
    // cursor は、今の条件で見られる行のものだけを使う（ほかは最初のページ）
    const requestedCursor = parseCursor(params);
    const cursor =
      requestedCursor && (await prisma.selection.count({ where: { AND: [where, { id: requestedCursor }] } }))
        ? requestedCursor
        : undefined;
    const [rows, total] = await Promise.all([
      prisma.selection.findMany({
        where,
        include: {
          applicant: true,
          current_stage: true,
          flow: { include: { stages: { orderBy: { order: "desc" }, take: 1 } } },
          assignee: true,
        },
        orderBy: NEWEST_FIRST,
        ...cursorArgs(cursor),
      }),
      prisma.selection.count({ where }),
    ]);
    const { items, nextCursor } = splitPage(rows);
    const listRows = items.map((selection) => ({
      id: selection.id,
      applicantName: `${selection.applicant.last_name} ${selection.applicant.first_name}`,
      stageName: selection.current_stage.name,
      result: selection.result,
      assigneeName: selection.assignee?.name ?? null,
      isLastStage: selection.flow.stages[0]?.id === selection.current_stage_id,
    }));
    const baseParams = { view: "list", ...(stageFilter ? { stage_id: stageFilter.id } : {}) };
    content = (
      <div className="flex flex-col gap-3">
        {stageFilter && (
          <p className="text-sm text-muted-foreground">
            「{stageFilter.name}」のステージの応募者だけを表示しています。
            <a href="/selections?view=list" className="ml-2 text-primary underline underline-offset-2">
              すべてのステージを表示
            </a>
          </p>
        )}
        {/* ページを送ったら選択を消す（見えない行を一括変更しないように） */}
        <SelectionsListView
          key={`${stageFilter?.id ?? "all"}-${cursor ?? "first"}`}
          selections={listRows}
          canEdit={canEdit}
          emptyText={
            total > 0
              ? "このページに表示する応募者はありません。「最初へ」から開き直してください"
              : stageFilter
                ? "このステージに応募者はいません"
                : "選考中の応募者がいません"
          }
        />
        {total > 0 && (
          <PageNav
            total={total}
            shown={listRows.length}
            isFirstPage={!cursor}
            firstHref={pageHref("/selections", baseParams, null)}
            nextHref={nextCursor ? pageHref("/selections", baseParams, nextCursor) : null}
            unit="名"
          />
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-lg font-bold text-foreground">選考管理</h1>
        <p className="text-sm text-muted-foreground">
          {canEdit
            ? "応募者ごとの選考ステージと結果を管理します。カンバンではカードをドラッグしてステージを変更できます。"
            : "応募者ごとの選考ステージと結果を確かめられます。"}
        </p>
      </div>

      <ViewToggle view={view} canUseKanban={canEdit} />
      {content}
    </div>
  );
}
