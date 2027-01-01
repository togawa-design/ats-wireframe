"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  isBlockedByMaintenance,
  refreshMaintenanceStatus,
  useMaintenanceStatus,
} from "@/lib/maintenance/client-status";

export const AUTO_REFRESH_PAUSED_TEXT = "メンテナンス中は処理を止めています。終了後に自動で続きから再開します。";
/**
 * 確認用の通しで入っている人に出す（画面の仕様 10 節。裏の処理はメンテナンスを終えるまで動かない）。
 * 下の「送っています」などと食い違って見えないよう、今は止まっていることを言う。途中のものは続きから再開する
 */
export const AUTO_REFRESH_BYPASS_TEXT =
  "メンテナンス中のため、処理は止まっています。メンテナンスの終了後に始まります（途中のものは続きから再開します）。";

/**
 * 処理が動いている間だけ、画面を一定の間隔で読み直す（終わったら止める。ADR-0003 の進み具合の画面）。
 * 読み直す前に状態を確かめ、メンテナンス中なら止めて、最後に出た内容を残す（ADR-0004 の 6 節、画面の仕様 7.2）。
 * 読み直しがメンテナンスの画面に置き換わらないよう、状態を確かめられないときも読み直さない。
 * 確認用の通しで入っている人は読み直しを続け、処理がメンテナンスの終了後に始まることを出す（ADR-0004 の 5 節）。
 */
export function AutoRefresh({ active, intervalMs = 4000 }: { active: boolean; intervalMs?: number }) {
  const router = useRouter();
  const status = useMaintenanceStatus();
  const paused = isBlockedByMaintenance(status);
  const bypassing = !!status?.maintenance && status.bypass;
  // 文は描画の後に入れる。画面を移動してきたときは状態がもう分かっていて、入れ物と文が同時に現れると
  // 読み上げられないことがあるため（画面の仕様 11 節）
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(id);
  }, []);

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

  const text = active && ready && (paused || bypassing);
  // 入れ物は動いていないときも先に置き、中の文だけ変える（足した瞬間の文が読み上げられないことがあるため。画面の仕様 11 節）。
  // 文がないときは、並び（flex の gap）に加わらないよう absolute にする（読み上げの対象からは外さない）
  return (
    <div role="status" className={text ? undefined : "absolute"}>
      {text && (
        <p className="text-sm text-foreground">
          <span aria-hidden="true" className="mr-1">
            ■
          </span>
          {paused ? AUTO_REFRESH_PAUSED_TEXT : AUTO_REFRESH_BYPASS_TEXT}
        </p>
      )}
    </div>
  );
}
