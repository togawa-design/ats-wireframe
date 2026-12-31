"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { GuardMessage } from "@/components/guarded-form";
import { guardMessage, runGuarded } from "@/lib/maintenance/guard";

export function DeleteButton({
  id,
  action,
  confirmText = "削除しますか?",
}: {
  id: string;
  action: (id: string) => Promise<void>;
  confirmText?: string;
}) {
  const [isPending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        disabled={isPending}
        className="text-destructive hover:text-destructive"
        onClick={() => {
          if (!confirm(confirmText)) return;
          setMessage(null);
          // メンテナンス中は送らない。結果が分からないときは、そう伝える（ADR-0004 の 6 節）
          startTransition(async () => {
            const result = await runGuarded(() => action(id));
            if (!result.ok) setMessage(guardMessage(result.reason));
          });
        }}
      >
        削除
      </Button>
      {message && <GuardMessage message={message} className="text-xs text-foreground" />}
    </>
  );
}
