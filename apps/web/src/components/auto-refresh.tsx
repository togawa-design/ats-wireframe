"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** 処理が動いている間だけ、画面を一定の間隔で読み直す（終わったら止める。ADR-0003 の進み具合の画面） */
export function AutoRefresh({ active, intervalMs = 4000 }: { active: boolean; intervalMs?: number }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => router.refresh(), intervalMs);
    return () => clearInterval(timer);
  }, [active, intervalMs, router]);
  return null;
}
