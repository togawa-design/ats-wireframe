"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { GuardMessage } from "@/components/guarded-form";
import { guardMessage, runGuarded } from "@/lib/maintenance/guard";
import { advanceStage } from "./actions";

export function AdvanceButton({ selectionId }: { selectionId: string }) {
  const [isPending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={isPending}
        onClick={() => {
          setMessage(null);
          startTransition(async () => {
            const result = await runGuarded(() => advanceStage(selectionId));
            if (!result.ok) setMessage(guardMessage(result.reason));
          });
        }}
      >
        次のステージへ
      </Button>
      {message && <GuardMessage message={message} className="text-xs text-foreground" />}
    </>
  );
}
