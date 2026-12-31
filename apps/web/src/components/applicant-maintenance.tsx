"use client";

import { useEffect, useState } from "react";
import { endInfo, NO_END_TEXT, OVERDUE_TEXT } from "@/lib/maintenance/format";

/**
 * 応募者の画面（LIFF）のメンテナンスの表示（画面の仕様 5・7.3 節）。LINE の内蔵ブラウザで開く。
 * 社内の言葉（サーバー、503 など）は出さない。LINE の緑の地に白い文字は使わない。
 */

export const APPLICANT_BANNER_TEXT =
  "ただいまメンテナンス中のため、送信できません。入力した内容は、この画面を閉じなければ残ります。";

/** 入力の途中で送れなかったときの上部の帯。入れ物は先に置き、中の文だけ変える */
export function ApplicantMaintenanceBanner({ show }: { show: boolean }) {
  return (
    <div role="status" className="w-full">
      {show && (
        <p className="border-l-4 border-caution bg-caution-bg px-4 py-3 text-base text-foreground">
          <span aria-hidden="true" className="mr-1 text-caution-text">
            ⚠
          </span>
          {APPLICANT_BANNER_TEXT}
        </p>
      )}
    </div>
  );
}

/**
 * 開いた直後のデータの取得がメンテナンスで断られたときの、画面の中の案内（5 節と同じ並び）。
 * 終了予定は状態の入口（DB を使わない）から受け取る。受け取れなければ「終了の時刻は未定です」。
 * 応募者向けの連絡先はサーバーの設定にあり、この画面には出さない（読み込み直すと、連絡先つきのメンテナンスの画面になる）。
 * 読み込み直しても URL の引数（token・surveyId・LIFF の引数）は落ちない。
 */
export function ApplicantMaintenanceScreen({ showLineTalk = true }: { showLineTalk?: boolean }) {
  const [end, setEnd] = useState<{ endAt?: string; overdue: boolean } | null>(null);
  useEffect(() => {
    let alive = true;
    fetch("/api/maintenance", { cache: "no-store", credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((s: { maintenance?: unknown; endAt?: unknown; overdue?: unknown } | null) => {
        if (!alive || !s || s.maintenance !== true) return;
        setEnd({ endAt: typeof s.endAt === "string" ? s.endAt : undefined, overdue: s.overdue === true });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const info = end ? endInfo(end.endAt, new Date()) : { kind: "none" as const };
  const endText = info.kind === "scheduled" ? info.text : info.kind === "overdue" ? null : NO_END_TEXT;

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col justify-center gap-4 bg-background px-4 pt-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] text-center text-base text-foreground">
      <h1 className="text-xl font-bold">メンテナンス中です</h1>
      <p>しばらくの間、この画面はご利用いただけません。</p>
      {endText ? (
        <div>
          <p>終了予定</p>
          <p className="text-lg font-bold">{endText}</p>
        </div>
      ) : (
        <p className="font-bold">{OVERDUE_TEXT}</p>
      )}
      <p>時間をおいて、もう一度開いてください。</p>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="min-h-12 w-full rounded-md bg-primary px-4 text-base font-bold text-primary-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
      >
        もう一度読み込む
      </button>
      <p>このページは閉じても大丈夫です。</p>
      {showLineTalk && <p>LINE のトークにメッセージを送ることもできます。お返事はメンテナンスの終了後になります。</p>}
    </main>
  );
}
