"use client";

import { useEffect, useRef, useState } from "react";
import { chooseBanner, RESUMED_TEXT, STOPPED_NOTE, type BannerState } from "@/lib/maintenance/banner";
import { isBlockedByMaintenance, POLL_INTERVAL_MS, useMaintenanceStatus } from "@/lib/maintenance/client-status";
import { BypassBannerView } from "./maintenance-bypass-banner-view";

const DISMISS_STORAGE_KEY = "ats-maintenance-notice-dismissed";

function readDismissed(): string | null {
  try {
    return window.localStorage.getItem(DISMISS_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeDismissed(key: string) {
  try {
    window.localStorage.setItem(DISMISS_STORAGE_KEY, key);
  } catch {
    // 覚えられない端末では、次の確認でまた出る（害はない）
  }
}

/** 予告の段階の境目（30 分前・開始）を、問い合わせの間隔と同じ細かさで描き直す */
function useNow(intervalMs: number): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/**
 * スタッフの画面の上部の帯（画面の仕様 6・7.2・8・10 節）。予告・止まっている・再開した・確認用の目印のどれか 1 つを出す。
 * 開いたままの画面でも、状態の入口の確認で出し分けを直す（通しを置く前から開いていたタブ、切った後に残った目印を含む）。
 *
 * @param initialBypass サーバーが描いたときに通っていたか（状態を受け取るまでは、これで目印を出す）
 * @param showNotice 予告の帯を出すか（ログイン画面では出さない）
 */
export function MaintenanceStatusBanner({
  initialBypass,
  showNotice = true,
}: {
  initialBypass: boolean;
  showNotice?: boolean;
}) {
  const status = useMaintenanceStatus();
  const now = useNow(POLL_INTERVAL_MS);
  const [sawStopped, setSawStopped] = useState(false);
  const [resumedDismissed, setResumedDismissed] = useState(false);
  const [, setDismissTick] = useState(0);
  const regionRef = useRef<HTMLDivElement>(null);
  /** 「閉じる」でボタンごと消えるので、キーボードの位置を帯の入れ物に残す */
  const keepFocus = () => regionRef.current?.focus();

  // この画面でメンテナンスを見たことを覚える（終わったときに再開の帯を出すため）。描画中に直す React の書き方
  const blocked = isBlockedByMaintenance(status);
  if (blocked && (!sawStopped || resumedDismissed)) {
    setSawStopped(true);
    setResumedDismissed(false);
  }

  const chosen = chooseBanner(status, { initialBypass, sawStopped, resumedDismissed, now });
  // 閉じた予告は出さない。30 分前からは、閉じていても出す。予定の日時が変わったら、もう一度出す
  const noticeHidden =
    chosen.kind === "notice" && (!showNotice || (chosen.dismissible && readDismissed() === chosen.dismissKey));
  const state: BannerState = noticeHidden ? { kind: "none" } : chosen;

  return (
    <>
      {state.kind === "bypass" && <BypassBannerView />}
      {/* 入れ物は先に置き、中の文だけ変える（読み上げを遮らない。定期の確認で変わらなければ描き直さない） */}
      <div ref={regionRef} role="status" tabIndex={-1} className="w-full outline-none">
        {state.kind === "notice" && (
          <div className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 border-l-4 border-caution bg-caution-bg px-4 py-2 text-sm text-foreground">
            <p className="min-w-0 flex-1 basis-64">
              <span aria-hidden="true" className="mr-1 text-caution-text">
                ⚠
              </span>
              {state.text}
            </p>
            {state.dismissible && (
              <button
                type="button"
                onClick={() => {
                  writeDismissed(state.dismissKey);
                  setDismissTick((n) => n + 1);
                  keepFocus();
                }}
                className="min-h-11 rounded-md px-3 font-bold underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
              >
                閉じる
              </button>
            )}
          </div>
        )}
        {state.kind === "stopped" && (
          <div className="w-full bg-[var(--panel-dark)] px-4 py-2 text-sm text-white">
            <p>
              <span aria-hidden="true" className="mr-1">
                ■
              </span>
              <strong>{state.text}</strong>
            </p>
            <p>{STOPPED_NOTE}</p>
          </div>
        )}
        {state.kind === "resumed" && (
          <div className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 border-l-4 border-success bg-success-bg px-4 py-2 text-sm text-foreground">
            <p className="min-w-0 flex-1 basis-64">
              <span aria-hidden="true" className="mr-1 text-success-text">
                ✓
              </span>
              {RESUMED_TEXT}
            </p>
            <button
              type="button"
              onClick={() => {
                setResumedDismissed(true);
                keepFocus();
              }}
              className="min-h-11 rounded-md px-3 font-bold underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
            >
              閉じる
            </button>
          </div>
        )}
      </div>
    </>
  );
}
