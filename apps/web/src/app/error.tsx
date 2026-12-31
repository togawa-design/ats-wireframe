"use client";

import { ErrorContent } from "@/components/error-content";
import { MaintenanceBypassBannerClient } from "@/components/maintenance-bypass-banner-client";

/**
 * 共通のエラー画面（ADR-0004 の 6 節の保険）。DB が止まっただけのときも、素のエラーを出さない。
 * エラーの詳細（メッセージ・構成）は画面に出さない。応募者の画面（/line）でも出るので、文字は 16px にする。
 * スタッフの画面のレイアウトごと描けなかったとき（DB の作業中など）もここに来るので、確認用の目印を残す（画面の仕様 10 節）。
 */
export default function ErrorPage() {
  return (
    <div className="flex min-h-screen w-full flex-col bg-background">
      <MaintenanceBypassBannerClient />
      <main className="flex w-full flex-1 items-center justify-center p-6">
        <ErrorContent />
      </main>
    </div>
  );
}
