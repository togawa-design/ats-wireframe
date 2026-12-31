"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import {
  DndContext,
  DragOverlay,
  useDraggable,
  useDroppable,
  type DragEndEvent,
  type DragStartEvent,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { Badge } from "@/components/ui/badge";
import { moveToStage } from "./actions";
import { GuardMessage } from "@/components/guarded-form";
import { guardMessage, runGuarded } from "@/lib/maintenance/guard";

type Stage = { id: string; name: string; order: number };
type SelectionCard = {
  id: string;
  applicantName: string;
  stageId: string;
  resultLabel: string;
  assigneeName: string | null;
};

function Card({ card }: { card: SelectionCard }) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: card.id,
  });

  return (
    <div
      ref={setNodeRef}
      {...listeners}
      {...attributes}
      style={{
        transform: transform ? `translate(${transform.x}px, ${transform.y}px)` : undefined,
      }}
      className={`cursor-grab rounded-md border border-border bg-card p-2.5 text-sm shadow-sm active:cursor-grabbing ${
        isDragging ? "opacity-40" : ""
      }`}
    >
      <div className="font-medium">{card.applicantName}</div>
      <div className="mt-1 flex items-center justify-between text-xs text-muted-foreground">
        <span>{card.assigneeName ?? "未割当"}</span>
        <Badge variant="outline" className="text-[10px]">
          {card.resultLabel}
        </Badge>
      </div>
    </div>
  );
}

function Column({ stage, cards, total }: { stage: Stage; cards: SelectionCard[]; total: number }) {
  const { setNodeRef, isOver } = useDroppable({ id: stage.id });
  // 列には新しい順に一部だけを出す（件数が増えても画面が重くならないように）。残りはリストで見る
  const hidden = Math.max(total - cards.length, 0);

  return (
    <div
      ref={setNodeRef}
      data-stage-name={stage.name}
      className={`flex w-64 shrink-0 flex-col gap-2 rounded-lg border border-border bg-secondary/40 p-3 ${
        isOver ? "bg-secondary" : ""
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{stage.name}</h2>
        <span className="shrink-0 text-xs text-muted-foreground">全 {total.toLocaleString()} 名</span>
      </div>
      <div className="flex flex-col gap-2">
        {cards.map((card) => (
          <Card key={card.id} card={card} />
        ))}
      </div>
      {hidden > 0 && (
        <Link
          href={`/selections?view=list&stage_id=${stage.id}`}
          className="inline-flex min-h-11 items-center text-xs text-primary underline underline-offset-2 sm:min-h-6"
        >
          <span className="sr-only">「{stage.name}」の</span>ほか {hidden.toLocaleString()} 名はリストで見る
        </Link>
      )}
    </div>
  );
}

export function KanbanBoard({
  stages,
  initialCards,
  stageTotals,
}: {
  stages: Stage[];
  initialCards: SelectionCard[];
  /** ステージごとの全件数（列に出していない分も含む） */
  stageTotals: Record<string, number>;
}) {
  const [cards, setCards] = useState(initialCards);
  const [totals, setTotals] = useState(stageTotals);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [, startTransition] = useTransition();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  function handleDragStart(event: DragStartEvent) {
    setActiveId(String(event.active.id));
  }

  function handleDragEnd(event: DragEndEvent) {
    setActiveId(null);
    const { active, over } = event;
    if (!over) return;
    const cardId = String(active.id);
    const toStageId = String(over.id);
    const card = cards.find((c) => c.id === cardId);
    if (!card || card.stageId === toStageId) return;

    // FR096: 1つ先以外のステージへ飛ばす(スキップする)移動は、監査のため理由の
    // 入力を促す。キャンセルした場合は移動自体を取りやめる。
    const fromStage = stages.find((s) => s.id === card.stageId);
    const toStage = stages.find((s) => s.id === toStageId);
    const isForwardSkip = !!fromStage && !!toStage && toStage.order > fromStage.order + 1;

    let note: string | undefined;
    if (isForwardSkip) {
      const reason = window.prompt(
        `${fromStage!.name}の次のステージを飛ばして${toStage!.name}へ移動します。理由を入力してください(任意)`
      );
      if (reason === null) return;
      note = reason || undefined;
    }

    const fromStageId = card.stageId;
    const move = (from: string, to: string) => {
      setCards((prev) => prev.map((c) => (c.id === cardId ? { ...c, stageId: to } : c)));
      setTotals((prev) => ({
        ...prev,
        [from]: Math.max((prev[from] ?? 1) - 1, 0),
        [to]: (prev[to] ?? 0) + 1,
      }));
    };
    setError(null);
    setNotice(null);
    move(fromStageId, toStageId);
    startTransition(async () => {
      try {
        // メンテナンス中は送らない。結果が分からないときも、カードを元に戻して知らせる（画面の仕様 7.2）
        const guarded = await runGuarded(() => moveToStage(cardId, toStageId, note));
        if (!guarded.ok) {
          move(toStageId, fromStageId);
          setNotice(guardMessage(guarded.reason, "change"));
        }
      } catch {
        // 保存できなかったら、カードも件数も元に戻す
        move(toStageId, fromStageId);
        setError("ステージを移動できませんでした。画面を開き直してから、もう一度お試しください。");
      }
    });
  }

  const activeCard = cards.find((c) => c.id === activeId);

  return (
    <DndContext sensors={sensors} onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
      {error && (
        <p role="alert" className="mb-2 text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && <GuardMessage message={notice} className="mb-2 text-sm text-foreground" />}
      <div className="flex gap-3 overflow-x-auto pb-2">
        {stages.map((stage) => (
          <Column
            key={stage.id}
            stage={stage}
            cards={cards.filter((c) => c.stageId === stage.id)}
            total={totals[stage.id] ?? 0}
          />
        ))}
      </div>
      <DragOverlay>{activeCard && <Card card={activeCard} />}</DragOverlay>
    </DndContext>
  );
}
