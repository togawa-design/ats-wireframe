"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { GuardMessage } from "@/components/guarded-form";
import { guardMessage, runGuarded } from "@/lib/maintenance/guard";
import { updateRichMenuPriority } from "../actions";

export function PrioritySelect({ richMenuId, value }: { richMenuId: string; value: number }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);

  return (
    <>
      <input
        type="number"
        aria-label="優先順位を変更"
        disabled={isPending}
        defaultValue={value}
        onBlur={(e) => {
          const input = e.currentTarget;
          const next = Number(input.value);
          if (Number.isInteger(next) && next !== value) {
            setMessage(null);
            startTransition(async () => {
              const result = await runGuarded(() => updateRichMenuPriority(richMenuId, next));
              if (!result.ok) {
                // その場で保存する操作は、表示を操作の前に戻す（画面の仕様 7.2）
                input.value = String(value);
                setMessage(guardMessage(result.reason, "change"));
                return;
              }
              router.refresh();
            });
          }
        }}
        className="h-8 w-20 rounded-md border border-input bg-transparent px-2 text-xs disabled:opacity-50"
      />
      {message && <GuardMessage message={message} className="text-xs text-foreground" />}
    </>
  );
}
