"use client";

import { ErrorContent } from "@/components/error-content";

/**
 * スタッフの画面のページのエラー。レイアウト（サイドバー・確認用の目印）の内側に出す（画面の仕様 10 節:
 * DB の作業中に操作が失敗しても、通常のエラーを出し、目印は残す）。
 */
export default function AppError() {
  return (
    <div className="flex w-full justify-center py-10">
      <ErrorContent />
    </div>
  );
}
