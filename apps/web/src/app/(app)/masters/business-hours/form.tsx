"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { WEEKDAY_LABELS, formatTime, type BusinessHoursValue } from "@/lib/business-hours-core";
import { updateBusinessHours } from "./actions";
import { guardMessage, runGuarded } from "@/lib/maintenance/guard";

const MESSAGE_ID = "business-hours-message";

/** 業務時間の設定フォーム（管理者のみ表示）。 */
export function BusinessHoursForm({ value }: { value: BusinessHoursValue }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [message, setMessage] = useState<{ kind: "ok" | "error" | "notice"; text: string; field?: "weekdays" | "time" } | null>(
    null
  );

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const formData = new FormData(e.currentTarget);
    setMessage(null);
    startTransition(async () => {
      try {
        // メンテナンス中は送らない。結果が分からないときは、そう伝える（赤いエラーにしない。ADR-0004 の 6 節）
        const guarded = await runGuarded(() => updateBusinessHours(formData));
        if (!guarded.ok) {
          setMessage({ kind: "notice", text: guardMessage(guarded.reason) });
          return;
        }
        const result = guarded.value;
        if (!result.ok) {
          setMessage({ kind: "error", text: result.error, field: result.field });
          return;
        }
        setMessage({ kind: "ok", text: "保存しました" });
        router.refresh();
      } catch {
        setMessage({ kind: "error", text: "保存できませんでした。時間をおいて、もう一度お試しください" });
      }
    });
  }

  const invalid = (field: "weekdays" | "time") =>
    message?.kind === "error" && message.field === field
      ? { "aria-invalid": true as const, "aria-describedby": MESSAGE_ID }
      : {};

  return (
    <form
      onSubmit={handleSubmit}
      // 値を変えたら「保存しました」を消す（未保存の変更が保存済みに見えないように）
      onChange={() => setMessage((m) => (m?.kind === "ok" ? null : m))}
      aria-label="業務時間の設定"
      className="flex flex-col gap-4"
    >
      <fieldset className="flex flex-col gap-1.5" {...invalid("weekdays")}>
        <legend className="mb-1.5 text-sm font-medium">業務日</legend>
        <div className="grid max-w-sm grid-cols-7 gap-1">
          {WEEKDAY_LABELS.map((label, day) => (
            <label key={day} className="flex min-h-11 min-w-11 items-center justify-center gap-1 text-sm">
              <input type="checkbox" name="weekdays" value={day} defaultChecked={value.weekdays.includes(day)} />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="business-hours-start">開始</Label>
          <Input
            id="business-hours-start"
            name="start"
            type="time"
            required
            min="07:00"
            max="22:00"
            defaultValue={formatTime(value.startMinute)}
            className="h-11 w-32"
            {...invalid("time")}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="business-hours-end">終了</Label>
          <Input
            id="business-hours-end"
            name="end"
            type="time"
            required
            min="07:00"
            max="22:00"
            defaultValue={formatTime(value.endMinute)}
            className="h-11 w-32"
            {...invalid("time")}
          />
        </div>
        <Button type="submit" disabled={isPending} className="h-11">
          {isPending ? "保存中…" : "保存"}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">時刻は 7:00〜22:00 の範囲で、日をまたぐ設定はできません。</p>
      <p
        id={MESSAGE_ID}
        role="status"
        aria-live="polite"
        className={message?.kind === "error" ? "text-sm text-destructive" : "text-sm text-muted-foreground"}
      >
        {message?.text}
      </p>
    </form>
  );
}
