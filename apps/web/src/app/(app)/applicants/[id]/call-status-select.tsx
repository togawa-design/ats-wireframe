"use client";

import { useState, useTransition } from "react";
import { updateApplicantCallStatus } from "./call-log-actions";
import { GuardMessage } from "@/components/guarded-form";
import { guardMessage, runGuarded } from "@/lib/maintenance/guard";
import type { CallStatus } from "@/generated/prisma/client";

export const CALL_STATUS_LABELS: Record<CallStatus, string> = {
  none: "—",
  callback_needed: "要架電",
  no_answer: "不在",
};

export function CallStatusSelect({
  applicantId,
  value,
}: {
  applicantId: string;
  value: CallStatus;
}) {
  const [isPending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);

  return (
    <>
      <select
        aria-label="架電状況を変更"
        disabled={isPending}
        defaultValue={value}
        onChange={(e) => {
          const select = e.currentTarget;
          const next = select.value;
          setMessage(null);
          startTransition(async () => {
            const result = await runGuarded(() => updateApplicantCallStatus(applicantId, next as CallStatus));
            if (!result.ok) {
              // その場で保存する操作は、表示を操作の前に戻す（画面の仕様 7.2）
              select.value = value;
              setMessage(guardMessage(result.reason, "change"));
            }
          });
        }}
        className="h-8 rounded-md border border-input bg-transparent px-2 text-xs disabled:opacity-50"
      >
        {Object.entries(CALL_STATUS_LABELS).map(([val, label]) => (
          <option key={val} value={val}>
            {label}
          </option>
        ))}
      </select>
      {message && <GuardMessage message={message} className="text-xs text-foreground" />}
    </>
  );
}
