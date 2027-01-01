"use client";

import { useState, useTransition } from "react";
import { updateStaffPositionAccess } from "./actions";
import { POSITION_ACCESS_LABELS } from "./position-access-labels";
import type { StaffPositionAccess } from "@/generated/prisma/client";
import { GuardMessage } from "@/components/guarded-form";
import { guardMessage, runGuarded } from "@/lib/maintenance/guard";

export function PositionAccessSelect({
  staffId,
  value,
  disabled,
}: {
  staffId: string;
  value: StaffPositionAccess;
  disabled?: boolean;
}) {
  const [isPending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);

  return (
    <>
      <select
        aria-label="職種区分を変更"
        disabled={disabled || isPending}
        defaultValue={value}
        onChange={(e) => {
          const select = e.currentTarget;
          const next = select.value;
          setMessage(null);
          startTransition(async () => {
            const result = await runGuarded(() => updateStaffPositionAccess(staffId, next as StaffPositionAccess));
            if (!result.ok) {
              // その場で保存する操作は、表示を操作の前に戻す（画面の仕様 7.2）
              select.value = value;
              setMessage(guardMessage(result.reason, "change"));
            }
          });
        }}
        className="h-8 rounded-md border border-input bg-transparent px-2 text-xs disabled:opacity-50"
      >
        {Object.entries(POSITION_ACCESS_LABELS).map(([val, label]) => (
          <option key={val} value={val}>
            {label}
          </option>
        ))}
      </select>
      {message && <GuardMessage message={message} className="text-xs text-foreground" />}
    </>
  );
}
