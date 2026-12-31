"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { GuardMessage } from "@/components/guarded-form";
import { guardMessage, runGuarded } from "@/lib/maintenance/guard";
import { toggleStaffActive } from "./actions";

export function ActiveToggle({
  staffId,
  isActive,
  disabled,
}: {
  staffId: string;
  isActive: boolean;
  disabled?: boolean;
}) {
  const [isPending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={disabled || isPending}
        className={isActive ? "text-destructive hover:text-destructive" : ""}
        onClick={() => {
          if (isActive && !confirm("このアカウントを停止しますか?")) return;
          setMessage(null);
          startTransition(async () => {
            const result = await runGuarded(() => toggleStaffActive(staffId, !isActive));
            if (!result.ok) setMessage(guardMessage(result.reason));
          });
        }}
      >
        {isActive ? "停止する" : "再開する"}
      </Button>
      {message && <GuardMessage message={message} className="text-xs text-foreground" />}
    </>
  );
}
