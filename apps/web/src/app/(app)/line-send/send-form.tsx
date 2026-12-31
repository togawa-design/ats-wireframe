"use client";

import { startTransition, useActionState, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { startLineBroadcast, type StartBroadcastResult } from "./actions";
import { GuardMessage } from "@/components/guarded-form";
import { guardMessage, runGuarded } from "@/lib/maintenance/guard";

type Tag = { id: string; name: string };

const initialState: StartBroadcastResult | null = null;
const TEXT_MAX = 2000;

export function SendForm({ tags }: { tags: Tag[] }) {
  const router = useRouter();
  // 入力は state で持つ（断られたときに、フォームのリセットで本文が消えないように）
  const [tagId, setTagId] = useState("");
  const [text, setText] = useState("");
  // 同じ操作の ID（二重に押しても、ジョブは 1 つ）。入力を変えたら新しい操作にする
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  // 入力を変えたら新しい操作にし、前の結果（重複の確認など）も消す（変えた後の内容が確認を飛ばして送られないように）
  const [showResult, setShowResult] = useState(false);
  const renewKey = () => {
    setIdempotencyKey(crypto.randomUUID());
    setShowResult(false);
  };

  const [notice, setNotice] = useState<string | null>(null);

  const [result, formAction, isPending] = useActionState(async (prev: typeof initialState, formData: FormData) => {
    setNotice(null);
    // 結果が分からないときは、すぐの送り直しを勧めない。同じ操作の ID は変えない（再開後に押し直しても二重にならない）
    const guarded = await runGuarded(() => startLineBroadcast(formData));
    if (!guarded.ok) {
      setNotice(guardMessage(guarded.reason, "line"));
      return prev;
    }
    const res = guarded.value;
    setShowResult(true);
    // 受け付けたら進み具合のページへ（送るのは裏。画面を閉じても止まらない）
    if (res.ok) router.push(`/jobs/${res.jobId}`);
    return res;
  }, initialState);

  const shown = showResult ? result : null;
  const duplicateJobId = shown && !shown.ok ? shown.duplicateJobId : undefined;
  const targetName = tags.find((tag) => tag.id === tagId)?.name ?? "全員(新卒・LINE連携済み)";

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        // action= に渡すと、送った後に React がフォームを元に戻し、選んだタグの表示が「全員」に戻る（次の送信が全員宛てになる）。
        // そのため既定の送信を止め、入力のまま自分で呼ぶ
        e.preventDefault();
        // 送る前に確かめる（screen-spec の「送信実行」: 確認ダイアログ → 実行）
        if (!confirm(`送信対象「${targetName}」に、LINE の一斉送信をしますか？\n送り始めた分は取り消せません（途中で止めることはできます）。`)) return;
        // 押したボタン（「それでも送信する」の confirm_duplicate）も含める
        const formData = new FormData(e.currentTarget, (e.nativeEvent as SubmitEvent).submitter);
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
              renewKey();
            }}
            className="h-11 w-56 rounded-md border border-input bg-transparent px-3 text-sm"
          >
            <option value="">全員(新卒・LINE連携済み)</option>
            {tags.map((tag) => (
              <option key={tag.id} value={tag.id}>
                {tag.name}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="text">メッセージ本文</Label>
        <textarea
          id="text"
          name="text"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            renewKey();
          }}
          required
          maxLength={TEXT_MAX}
          rows={4}
          placeholder="{{last_name}} {{first_name}} さん のように差し込み変数が使えます"
          className="w-full max-w-xl rounded-md border border-input bg-transparent px-3 py-2 text-sm"
        />
        <p className="text-xs text-muted-foreground tabular-nums" aria-live="polite">
          {text.length.toLocaleString()} ／ {TEXT_MAX.toLocaleString()} 字
        </p>
        <p className="text-xs text-muted-foreground">
          送信は裏で進みます。押した後は進み具合のページに移り、画面を閉じても送信は続きます。
        </p>
      </div>
      <div>
        <Button type="submit" disabled={isPending} className="h-11 px-6">
          {isPending ? "受け付けています..." : "送信"}
        </Button>
      </div>
      {shown && !shown.ok && (
        <div role="alert" className="flex flex-col gap-2 text-sm text-destructive">
          <p>{shown.error}</p>
          {duplicateJobId && (
            <div className="flex flex-wrap items-center gap-3">
              <Link href={`/jobs/${duplicateJobId}`} className="inline-block py-3 text-primary underline underline-offset-2">
                終わっていない一斉送信を見る
              </Link>
              <Button type="submit" name="confirm_duplicate" value="1" variant="outline" disabled={isPending} className="h-11 px-4">
                それでも送信する
              </Button>
            </div>
          )}
        </div>
      )}
      {notice && <GuardMessage message={notice} className="text-sm text-foreground" />}
    </form>
  );
}
