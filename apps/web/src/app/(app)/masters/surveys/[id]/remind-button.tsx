"use client";

import { startTransition, useActionState, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { startSurveyRemind, type SurveyStartResult } from "../actions";
import { GuardMessage } from "@/components/guarded-form";
import { guardMessage, runGuarded } from "@/lib/maintenance/guard";

const initialState: SurveyStartResult | null = null;

/** 未回答者へのリマインド（FR036・ADR-0003）。送るのは裏で、受け付けたら進み具合のページへ移る */
export function RemindButton({ surveyId }: { surveyId: string }) {
  const router = useRouter();
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());

  const [notice, setNotice] = useState<string | null>(null);

  const [result, formAction, isPending] = useActionState(async (prev: typeof initialState, formData: FormData) => {
    setNotice(null);
    // 送るのは LINE。結果が分からないときは、すぐの送り直しを勧めない。同じ操作の ID は変えない（再開後に押し直しても二重にならない）
    const guarded = await runGuarded(() => startSurveyRemind(surveyId, formData));
    if (!guarded.ok) {
      setNotice(guardMessage(guarded.reason, "line"));
      return prev;
    }
    const res = guarded.value;
    if (res.ok) router.push(`/jobs/${res.jobId}`);
    else setIdempotencyKey(crypto.randomUUID());
    return res;
  }, initialState);

  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (
          !confirm(
            "未回答の人にリマインドを送りますか？\n案内やリマインドを送ってから 1 時間たっていない人には送りません。送り始めた分は取り消せません（途中で止めることはできます）。"
          )
        )
          return;
        const formData = new FormData(e.currentTarget);
        startTransition(() => formAction(formData));
      }}
    >
      <input type="hidden" name="idempotency_key" value={idempotencyKey} />
      <Button type="submit" variant="outline" className="h-11 px-4" disabled={isPending}>
        {isPending ? "受け付けています..." : "未回答者にリマインドを送る"}
      </Button>
      {result && !result.ok && (
        <span role="alert" className="text-sm text-destructive">
          {result.error}
          {result.runningJobId && (
            <>
              {" "}
              <Link href={`/jobs/${result.runningJobId}`} className="inline-block py-3 underline underline-offset-4">
                進み具合を見る
              </Link>
            </>
          )}
        </span>
      )}
      {notice && <GuardMessage message={notice} className="basis-full text-sm text-foreground" />}
    </form>
  );
}
