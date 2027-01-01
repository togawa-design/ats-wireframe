"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { unpublishSurvey } from "../actions";
import { GuardMessage } from "@/components/guarded-form";
import { guardMessage, runGuarded } from "@/lib/maintenance/guard";

export function UnpublishButton({ surveyId }: { surveyId: string }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  function handleClick() {
    if (!confirm("下書きに戻しますか?")) return;
    setError(null);
    setNotice(null);
    startTransition(async () => {
      const guarded = await runGuarded(() => unpublishSurvey(surveyId));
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
      <Button type="button" variant="outline" size="sm" disabled={isPending} onClick={handleClick}>
        下書きに戻す
      </Button>
      {error && (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      )}
      {notice && <GuardMessage message={notice} className="text-xs text-foreground" />}
    </div>
  );
}
