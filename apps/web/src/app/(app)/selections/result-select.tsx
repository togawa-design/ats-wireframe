"use client";

import { useState, useTransition } from "react";
import { setResult } from "./actions";
import { GuardMessage } from "@/components/guarded-form";
import { guardMessage, runGuarded } from "@/lib/maintenance/guard";
import { RESULT_LABELS } from "./result-labels";
import type { SelectionResult } from "@/generated/prisma/client";

export function ResultSelect({
  selectionId,
  value,
}: {
  selectionId: string;
  value: SelectionResult;
}) {
  const [isPending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);

  return (
    <>
      <select
        disabled={isPending}
        defaultValue={value}
        onChange={(e) => {
          const select = e.currentTarget;
          const next = select.value;
          setMessage(null);
          startTransition(async () => {
            const result = await runGuarded(() => setResult(selectionId, next as SelectionResult));
            if (!result.ok) {
              // その場で保存する操作は、表示を操作の前に戻す（画面の仕様 7.2）
              select.value = value;
              setMessage(guardMessage(result.reason, "change"));
            }
          });
        }}
        className="h-8 rounded-md border border-input bg-transparent px-2 text-xs"
      >
        {Object.entries(RESULT_LABELS).map(([val, label]) => (
          <option key={val} value={val}>
            {label}
          </option>
        ))}
      </select>
      {message && <GuardMessage message={message} className="text-xs text-foreground" />}
    </>
  );
}
