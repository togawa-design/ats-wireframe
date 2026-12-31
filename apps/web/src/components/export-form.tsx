"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";

/**
 * CSV の書き出しのフォーム（POST）。件数が多いと裏で作るジョブになるので、操作ごとに ID（UUID）を持たせる
 * （同じ操作の二重の送信で、ジョブを 2 つ作らない。ADR-0003）。
 * - 送信中は押せなくする（同期の書き出しは押すたびに回数の枠を使うため）
 * - その場でダウンロードになるときは画面が移らないので、少し待ってから押せる状態に戻し、ID を新しくする
 * - 「戻る」で表示し直されたときも ID を新しくする（前の操作のジョブに戻されないように）
 */
export function ExportForm({
  action,
  initialKey,
  hidden = {},
  label,
}: {
  action: string;
  initialKey: string;
  hidden?: Record<string, string | undefined>;
  label: string;
}) {
  const [key, setKey] = useState(initialKey);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    const onPageShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      setPending(false);
      setKey(crypto.randomUUID());
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => {
      setPending(false);
      setKey(crypto.randomUUID());
    }, 5000);
    return () => clearTimeout(timer);
  }, [pending]);

  return (
    <form method="post" action={action} onSubmit={() => setPending(true)}>
      <input type="hidden" name="idempotency_key" value={key} />
      {Object.entries(hidden).map(([name, value]) =>
        value ? <input key={name} type="hidden" name={name} value={value} /> : null
      )}
      <Button type="submit" variant="outline" className="h-11 px-4" disabled={pending} aria-disabled={pending}>
        {pending ? "書き出し中..." : label}
      </Button>
    </form>
  );
}
