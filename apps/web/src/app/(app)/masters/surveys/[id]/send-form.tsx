"use client";

import { startTransition, useActionState, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { startSurveySend, type SurveyStartResult } from "../actions";
import { GuardMessage } from "@/components/guarded-form";
import { guardMessage, runGuarded } from "@/lib/maintenance/guard";

type Tag = { id: string; name: string };

const initialState: SurveyStartResult | null = null;

/**
 * アンケートの案内の送信（FR036・ADR-0003）。送るのは裏で、受け付けたら進み具合のページへ移る。
 * 同じ操作の ID を持たせ、二重に押してもジョブは 1 つ。送信対象を変えたら新しい操作にする
 */
export function SendForm({ surveyId, tags }: { surveyId: string; tags: Tag[] }) {
  const router = useRouter();
  const [tagId, setTagId] = useState("");
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const [showResult, setShowResult] = useState(false);

  const [notice, setNotice] = useState<string | null>(null);

  const [result, formAction, isPending] = useActionState(async (prev: typeof initialState, formData: FormData) => {
    setNotice(null);
    // 送るのは LINE。結果が分からないときは、すぐの送り直しを勧めない。同じ操作の ID は変えない（再開後に押し直しても二重にならない）
    const guarded = await runGuarded(() => startSurveySend(surveyId, formData));
    if (!guarded.ok) {
      setNotice(guardMessage(guarded.reason, "line"));
      return prev;
    }
    const res = guarded.value;
    setShowResult(true);
    if (res.ok) router.push(`/jobs/${res.jobId}`);
    // 断られたら、次に押したときは新しい操作にする（前の操作の結果を返さないように）
    else setIdempotencyKey(crypto.randomUUID());
    return res;
  }, initialState);

  const shown = showResult ? result : null;
  const targetName = tags.find((tag) => tag.id === tagId)?.name ?? "全員(新卒・LINE連携済み・未送信)";

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        // action= に渡すと、送った後に React がフォームを元に戻し、選んだタグの表示が「全員」に戻る（次の送信が全員宛てになる）。
        // そのため既定の送信を止め、入力のまま自分で呼ぶ
        e.preventDefault();
        if (!confirm(`送信対象「${targetName}」に、アンケートの案内を送りますか？\n送り始めた分は取り消せません（途中で止めることはできます）。`)) return;
        const formData = new FormData(e.currentTarget);
        startTransition(() => formAction(formData));
      }}
    >
      <input type="hidden" name="idempotency_key" value={idempotencyKey} />
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="tag_id">送信対象(タグで絞り込み)</Label>
          <select
            id="tag_id"
            name="tag_id"
            value={tagId}
            onChange={(e) => {
              setTagId(e.target.value);
              setIdempotencyKey(crypto.randomUUID());
              setShowResult(false);
            }}
            className="h-11 w-56 rounded-md border border-input bg-transparent px-3 text-sm"
          >
            <option value="">全員(新卒・LINE連携済み・未送信)</option>
            {tags.map((tag) => (
              <option key={tag.id} value={tag.id}>
                {tag.name}
              </option>
            ))}
          </select>
        </div>
        <Button type="submit" className="h-11 px-5" disabled={isPending}>
          {isPending ? "受け付けています..." : "送信する"}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        送信は裏で進みます。押した後は進み具合のページに移り、画面を閉じても送信は続きます。送信済みの人には送りません。
      </p>
      {shown && !shown.ok && (
        <p role="alert" className="text-sm text-destructive">
          {shown.error}
          {shown.runningJobId && (
            <>
              {" "}
              <Link href={`/jobs/${shown.runningJobId}`} className="inline-block py-3 underline underline-offset-4">
                進み具合を見る
              </Link>
            </>
          )}
        </p>
      )}
      {notice && <GuardMessage message={notice} className="text-sm text-foreground" />}
    </form>
  );
}
