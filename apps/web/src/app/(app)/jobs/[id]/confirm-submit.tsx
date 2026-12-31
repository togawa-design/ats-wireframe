"use client";

import type { ComponentProps } from "react";
import { useFormStatus } from "react-dom";
import { Button } from "@/components/ui/button";

/**
 * 確かめてから送るフォームのボタン（取り消しなど、戻せない操作）。
 * 送っている間は押せず、pendingLabel があればその言葉に変える
 */
export function ConfirmSubmit({
  confirmText,
  pendingLabel,
  children,
  ...props
}: { confirmText?: string; pendingLabel?: string } & ComponentProps<typeof Button>) {
  const { pending } = useFormStatus();
  return (
    <Button
      {...props}
      type="submit"
      disabled={pending || props.disabled}
      onClick={(e) => {
        if (confirmText && !confirm(confirmText)) e.preventDefault();
      }}
    >
      {pending && pendingLabel ? pendingLabel : children}
    </Button>
  );
}
