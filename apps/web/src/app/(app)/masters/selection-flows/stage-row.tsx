"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { renameStage, changeStageType, moveStage, deleteStage } from "./actions";
import { STAGE_TYPE_LABELS } from "./stage-labels";
import type { StageType } from "@/generated/prisma/client";
import { GuardMessage } from "@/components/guarded-form";
import { guardMessage, runGuarded } from "@/lib/maintenance/guard";

export function StageRow({
  stage,
  isFirst,
  isLast,
}: {
  stage: { id: string; name: string; order: number; stage_type: StageType };
  isFirst: boolean;
  isLast: boolean;
}) {
  const [name, setName] = useState(stage.name);
  const [isPending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);

  /** メンテナンス中は送らない。失敗したら revert で表示を戻し、知らせる（ADR-0004 の 6 節） */
  function run(fn: () => Promise<unknown>, kind: "submit" | "change", revert?: () => void) {
    setMessage(null);
    startTransition(async () => {
      const result = await runGuarded(fn);
      if (!result.ok) {
        revert?.();
        setMessage(guardMessage(result.reason, kind));
      }
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-card px-3 py-2">
      <span className="w-6 text-sm text-muted-foreground">{stage.order}.</span>
      <Input
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={() => {
          if (name.trim() && name !== stage.name) {
            run(() => renameStage(stage.id, name), "change", () => setName(stage.name));
          }
        }}
        className="h-8 w-40 text-sm"
        disabled={isPending}
      />
      <select
        defaultValue={stage.stage_type}
        disabled={isPending}
        onChange={(e) => {
          const select = e.currentTarget;
          run(() => changeStageType(stage.id, select.value as StageType), "change", () => {
            select.value = stage.stage_type;
          });
        }}
        className="h-8 rounded-md border border-input bg-transparent px-2 text-xs"
      >
        {Object.entries(STAGE_TYPE_LABELS).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
      <div className="ml-auto flex items-center gap-1">
        <Button
          variant="outline"
          size="sm"
          disabled={isPending || isFirst}
          onClick={() => run(() => moveStage(stage.id, "up"), "submit")}
        >
          ↑
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={isPending || isLast}
          onClick={() => run(() => moveStage(stage.id, "down"), "submit")}
        >
          ↓
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={isPending}
          className="text-destructive hover:text-destructive"
          onClick={() => {
            if (!confirm(`「${stage.name}」ステージを削除しますか?`)) return;
            run(() => deleteStage(stage.id), "submit");
          }}
        >
          削除
        </Button>
      </div>
      {message && <GuardMessage message={message} className="basis-full text-xs text-foreground" />}
    </div>
  );
}
