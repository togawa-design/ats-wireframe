"use client";

import { useMaintenanceStatus } from "@/lib/maintenance/client-status";
import { BypassBannerView } from "./maintenance-bypass-banner-view";

/**
 * エラー画面の中で目印を出すための部品。エラー画面はレイアウトの外で描かれ、サーバーの目印が消えるので、
 * 状態の入口（DB を使わない）に「通っているか」を聞いて出す。聞けなければ出さない。
 * 応募者の画面のエラーでも出るので、止まっている帯・予告は出さない（目印だけ）。
 */
export function MaintenanceBypassBannerClient() {
  const status = useMaintenanceStatus();
  return status?.bypass ? <BypassBannerView /> : null;
}
