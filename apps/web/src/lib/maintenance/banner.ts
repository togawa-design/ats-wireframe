/**
 * スタッフの画面の上部の帯の出し分けと文言（画面の仕様 6・7.2・8・10 節）。時刻の境目をテストできるよう、純粋な関数にする。
 */
import { endInfo, formatTokyoDateTime, formatTokyoTime, NO_END_TEXT, OVERDUE_TEXT } from "./format";
import type { PublicMaintenanceStatus } from "./public-status";

/** 開始のこの時間前からは、予告を閉じられない */
export const NOTICE_LOCK_MS = 30 * 60 * 1000;

export type NoticePhase = "early" | "soon" | "due";

export type BannerState =
  | { kind: "none" }
  | { kind: "bypass" }
  | { kind: "notice"; phase: NoticePhase; text: string; dismissKey: string; dismissible: boolean }
  | { kind: "stopped"; text: string }
  | { kind: "resumed" };

export const STOPPED_NOTE =
  "入力中の内容は、この画面を閉じたり読み込み直したりすると消えます。必要ならコピーしておいてください。";
export const RESUMED_TEXT = "利用を再開しました。もう一度、保存や送信ができます。";

function time(v: string | undefined): number | null {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

function sameTokyoDay(a: Date, b: Date): boolean {
  return formatTokyoDateTime(a, b).startsWith("今日");
}

/** 予告の帯。予定は開始と終了の両方が要る。終了予定を過ぎた予定（中止・消し忘れ）は出さない */
export function noticeBanner(startAt: string | undefined, endAt: string | undefined, now: Date): BannerState {
  const start = time(startAt);
  const end = time(endAt);
  if (start === null || end === null || end <= start) return { kind: "none" };
  const nowMs = now.getTime();
  if (nowMs >= end) return { kind: "none" };
  const dismissKey = `${startAt}|${endAt}`;
  if (nowMs >= start) {
    return {
      kind: "notice",
      phase: "due",
      text: "まもなくメンテナンスを始めます。入力中の内容は、今のうちに保存してください。",
      dismissKey,
      dismissible: false,
    };
  }
  if (nowMs >= start - NOTICE_LOCK_MS) {
    return {
      kind: "notice",
      phase: "soon",
      text: `まもなくメンテナンスです（${formatTokyoTime(new Date(start))}から）。入力中の内容は、今のうちに保存してください。`,
      dismissKey,
      dismissible: false,
    };
  }
  const startDate = new Date(start);
  const endDate = new Date(end);
  // 終了が開始と同じ日なら時刻だけ（「1月5日（火）22:00〜23:00 ごろ」）
  const endText = sameTokyoDay(endDate, startDate) ? formatTokyoTime(endDate) : formatTokyoDateTime(endDate, now);
  return {
    kind: "notice",
    phase: "early",
    text: `メンテナンスの予定: ${formatTokyoDateTime(startDate, now)}〜${endText} ごろ。その間は利用できません。`,
    dismissKey,
    dismissible: true,
  };
}

/** 止まっている帯の 1 文目（終了予定の書き方は画面の仕様 2 節） */
export function stoppedText(endAt: string | undefined, now: Date): string {
  const info = endInfo(endAt, now);
  const head = "メンテナンス中です。今は保存や送信ができません。";
  if (info.kind === "scheduled") return `${head}終了予定は${info.text}です。`;
  if (info.kind === "overdue") return `${head}${OVERDUE_TEXT}`;
  return `${head}${NO_END_TEXT}。`;
}

/**
 * 帯を 1 つ選ぶ。
 * - 通っている人には、確認用の目印だけを出す（予告と「送れない」帯は出さない）
 * - メンテナンス中は止まっている帯
 * - この画面でメンテナンスを見たあとに終わったら、再開の帯（状態を一度も読めていない応答では出さない）
 * - それ以外で予定があれば予告
 */
export function chooseBanner(
  status: PublicMaintenanceStatus | null,
  opts: { initialBypass: boolean; sawStopped: boolean; resumedDismissed: boolean; now: Date }
): BannerState {
  if (!status) return opts.initialBypass ? { kind: "bypass" } : { kind: "none" };
  if (status.maintenance) {
    if (status.bypass) return { kind: "bypass" };
    return { kind: "stopped", text: stoppedText(status.endAt, opts.now) };
  }
  if (opts.sawStopped && status.stateKnown && !opts.resumedDismissed) return { kind: "resumed" };
  return noticeBanner(status.startAt, status.endAt, opts.now);
}
