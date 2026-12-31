"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import {
  isBlockedByMaintenance,
  refreshMaintenanceStatus,
  useMaintenanceStatus,
} from "@/lib/maintenance/client-status";

export const AUTO_REFRESH_PAUSED_TEXT = "メンテナンス中は処理を止めています。終了後に自動で続きから再開します。";

/**
 * 処理が動いている間だけ、画面を一定の間隔で読み直す（終わったら止める。ADR-0003 の進み具合の画面）。
 * 読み直す前に状態を確かめ、メンテナンス中なら止めて、最後に出た内容を残す（ADR-0004 の 6 節、画面の仕様 7.2）。
 * 読み直しがメンテナンスの画面に置き換わらないよう、状態を確かめられないときも読み直さない。
 */
export function AutoRefresh({ active, intervalMs = 4000 }: { active: boolean; intervalMs?: number }) {
  const router = useRouter();
  const status = useMaintenanceStatus();
  const paused = isBlockedByMaintenance(status);

  useEffect(() => {
    if (!active || paused) return;
    let alive = true;
    const timer = setInterval(async () => {
      const s = await refreshMaintenanceStatus();
      if (!alive || !s || isBlockedByMaintenance(s)) return;
      router.refresh();
    }, intervalMs);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [active, paused, intervalMs, router]);

  if (!active) return null;
  // 入れ物は先に置き、中の文だけ変える（足した瞬間の文が読み上げられないことがあるため。画面の仕様 11 節）
  return (
    <div role="status">
      {paused && (
        <p className="text-sm text-foreground">
          <span aria-hidden="true" className="mr-1">
            ■
          </span>
          {AUTO_REFRESH_PAUSED_TEXT}
        </p>
      )}
    </div>
  );
}
