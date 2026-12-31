"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { GuardMessage } from "@/components/guarded-form";
import { guardMessage, runGuarded } from "@/lib/maintenance/guard";
import { publishSurvey } from "../actions";

export function PublishButton({ surveyId }: { surveyId: string }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  function handleClick() {
    setError(null);
    setNotice(null);
    startTransition(async () => {
      const guarded = await runGuarded(() => publishSurvey(surveyId));
      if (!guarded.ok) {
        setNotice(guardMessage(guarded.reason));
        return;
      }
      const result = guarded.value;
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" disabled={isPending} onClick={handleClick}>
        公開する
      </Button>
      {error && <span className="text-xs text-destructive">{error}</span>}
      {notice && <GuardMessage message={notice} className="text-xs text-foreground" />}
    </div>
  );
}
