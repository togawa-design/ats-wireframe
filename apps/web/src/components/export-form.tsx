"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { GuardMessage } from "@/components/guarded-form";
import { getMaintenanceStatus, isBlockedByMaintenance, refreshMaintenanceStatus } from "@/lib/maintenance/client-status";
import { guardMessage } from "@/lib/maintenance/guard";

/**
 * CSV の書き出しのフォーム（POST）。件数が多いと裏で作るジョブになるので、操作ごとに ID（UUID）を持たせる
 * （同じ操作の二重の送信で、ジョブを 2 つ作らない。ADR-0003）。
 * - 送信中は押せなくする（同期の書き出しは押すたびに回数の枠を使うため）
 * - その場でダウンロードになるときは画面が移らないので、少し待ってから押せる状態に戻し、ID を新しくする
 * - 「戻る」で表示し直されたときも ID を新しくする（前の操作のジョブに戻されないように）
 * - メンテナンス中と分かっていれば送らない（画面が移らないよう、ボタンの近くに知らせる。ADR-0004 の 6 節）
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
  const [message, setMessage] = useState<string | null>(null);
  /** 読み直して終わっていたときの送り直し（もう一度メンテナンスの確認で止めない） */
  const recheckedRef = useRef(false);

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
    <form
      method="post"
      action={action}
      onSubmit={(e) => {
        const rechecked = recheckedRef.current;
        recheckedRef.current = false;
        if (!rechecked && isBlockedByMaintenance(getMaintenanceStatus())) {
          // 終わった直後かもしれないので、読み直してから決める（ADR-0004 の「実装で決めたこと」5）
          e.preventDefault();
          const form = e.currentTarget;
          const submitter = (e.nativeEvent as SubmitEvent).submitter;
          void refreshMaintenanceStatus().then((latest) => {
            if (isBlockedByMaintenance(latest ?? getMaintenanceStatus())) {
              setMessage(guardMessage("blocked"));
              return;
            }
            recheckedRef.current = true;
            form.requestSubmit(submitter instanceof HTMLElement ? submitter : undefined);
          });
          return;
        }
        setMessage(null);
        setPending(true);
      }}
    >
      <input type="hidden" name="idempotency_key" value={key} />
      {Object.entries(hidden).map(([name, value]) =>
        value ? <input key={name} type="hidden" name={name} value={value} /> : null
      )}
      <Button type="submit" variant="outline" className="h-11 px-4" disabled={pending} aria-disabled={pending}>
        {pending ? "書き出し中..." : label}
      </Button>
      {message && <GuardMessage message={message} className="mt-1 text-sm text-foreground" />}
    </form>
  );
}
