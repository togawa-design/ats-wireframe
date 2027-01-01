"use client";

import { useState, useTransition, type ComponentProps, type FormEvent } from "react";
import { requestFormReset } from "react-dom";
import { guardMessage, runGuarded, type GuardKind } from "@/lib/maintenance/guard";

type FormAction = (formData: FormData) => unknown;

/**
 * Server Action を送るフォーム（ADR-0004 の 6 節、画面の仕様 7.2 節）。`<form action={...}>` の置き換え。
 *
 * React の `<form action={関数}>` は、送信を始めた時点でフォームの初期化を予約するので、失敗しても入力が消える。
 * ここでは送信を自分で行い、**成功したときだけ**初期化する。メンテナンス中は送らずに、ボタンの近くに知らせる。
 * JavaScript が動かないときは、`action` の Server Action がそのまま送られる（今までどおり）。
 */
export function GuardedForm({
  action,
  kind = "submit",
  children,
  messageClassName,
  ...props
}: Omit<ComponentProps<"form">, "action" | "onSubmit"> & {
  action: FormAction;
  kind?: Exclude<GuardKind, "change">;
  /** 知らせの文の位置の調整（横並びのフォームで、下の行に送るなど） */
  messageClassName?: string;
}) {
  const [isPending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (isPending) return;
    const form = e.currentTarget;
    const submitter = (e.nativeEvent as SubmitEvent).submitter;
    const formData = new FormData(form, submitter);
    setMessage(null);
    startTransition(async () => {
      const result = await runGuarded(async () => action(formData));
      if (!result.ok) {
        setMessage(guardMessage(result.reason, kind));
        return;
      }
      // 成功したときだけ、今までの `<form action>` と同じく入力を初期化する
      startTransition(() => requestFormReset(form));
    });
  }

  return (
    <form {...props} action={action as (formData: FormData) => void} onSubmit={handleSubmit} aria-busy={isPending || undefined}>
      {children}
      {/* 横並びのフォームに空の行を作らないよう、文があるときだけ置く（role="alert" は足したときに読み上げられる） */}
      {message && <GuardMessage message={message} className={messageClassName} />}
    </form>
  );
}

/**
 * 送らなかった・結果が分からないことの知らせ。赤いエラーにはしない（入力の誤りではないため）。
 * 色だけで伝えないよう、記号と文で出す（記号は読み上げない）。
 */
export function GuardMessage({ message, className }: { message: string; className?: string }) {
  return (
    // 表のセル（whitespace-nowrap）の中でも折り返し、列を広げすぎないよう幅を抑える（className で消えない）
    <p role="alert" className={`max-w-sm whitespace-normal break-words ${className ?? "basis-full text-sm text-foreground"}`}>
      <span aria-hidden="true" className="mr-1 text-caution-text">
        ⚠
      </span>
      {message}
    </p>
  );
}
