"use client";

import { useEffect, useState } from "react";
import { BypassBannerView } from "./maintenance-bypass-banner-view";

/**
 * エラー画面の中で目印を出すための部品。エラー画面はレイアウトの外で描かれ、サーバーの目印が消えるので、
 * 状態の入口（DB を使わない）に「通っているか」を聞いて出す。聞けなければ出さない
 */
export function MaintenanceBypassBannerClient() {
  const [bypass, setBypass] = useState(false);
  useEffect(() => {
    let alive = true;
    fetch("/api/maintenance", { cache: "no-store", credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((s: { bypass?: unknown } | null) => {
        if (alive && s?.bypass === true) setBypass(true);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  return bypass ? <BypassBannerView /> : null;
}
