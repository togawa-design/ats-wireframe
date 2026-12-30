"use client";

import { useEffect, useRef } from "react";

/**
 * 表示したときに中身へフォーカスを移す（画面の読み込み直後からある知らせは、読み上げられないことがあるため）。
 */
export function FocusOnMount({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <div ref={ref} tabIndex={-1} className="outline-none">
      {children}
    </div>
  );
}
