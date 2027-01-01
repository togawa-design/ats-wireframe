/**
 * メンテナンスの画面と応答の文言（画面の仕様 docs/screens/maintenance-mode.md の 2 節・7.3 節）。
 * 時刻は日本時間で書く。サーバーの時刻の設定に左右されないよう、Intl で Asia/Tokyo を指定する。
 */

const TIME_ZONE = "Asia/Tokyo";
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

function tokyoParts(date: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const weekdayIndex = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")),
    minute: get("minute"),
    weekday: WEEKDAYS[weekdayIndex] ?? "",
  };
}

/** 「23:00」（時は 0 埋めしない） */
export function formatTokyoTime(date: Date): string {
  const p = tokyoParts(date);
  return `${p.hour}:${p.minute}`;
}

/** 今日なら「今日の 23:00」、違う日なら「1月5日（火）1:00」 */
export function formatTokyoDateTime(date: Date, now: Date): string {
  const p = tokyoParts(date);
  const n = tokyoParts(now);
  const time = `${p.hour}:${p.minute}`;
  if (p.year === n.year && p.month === n.month && p.day === n.day) return `今日の ${time}`;
  return `${p.month}月${p.day}日（${p.weekday}）${time}`;
}

export type EndInfo =
  | { kind: "none" }
  | { kind: "overdue" }
  | { kind: "scheduled"; text: string };

/** 終了予定の表示の種類。無い・過ぎた・予定あり */
export function endInfo(endAt: string | undefined, now: Date): EndInfo {
  if (!endAt) return { kind: "none" };
  const end = new Date(endAt);
  if (Number.isNaN(end.getTime())) return { kind: "none" };
  if (end.getTime() <= now.getTime()) return { kind: "overdue" };
  return { kind: "scheduled", text: `${formatTokyoDateTime(end, now)} ごろ` };
}

export const OVERDUE_TEXT = "予定より時間がかかっています。しばらくしてから、もう一度お試しください。";
export const NO_END_TEXT = "終了の時刻は未定です";

/** API が返す JSON の error（応募者の画面はこの文をそのまま出す） */
export function maintenanceApiMessage(endAt: string | undefined, now: Date): string {
  const info = endInfo(endAt, now);
  if (info.kind === "scheduled") {
    return `ただいまメンテナンス中です。終了予定は${info.text}です。時間をおいて、もう一度お試しください。`;
  }
  if (info.kind === "overdue") return `ただいまメンテナンス中です。${OVERDUE_TEXT}`;
  return `ただいまメンテナンス中です。${NO_END_TEXT}。時間をおいて、もう一度お試しください。`;
}

/** Retry-After の秒数。終了予定が未来のときだけ（最短 60 秒） */
export function retryAfterSeconds(endAt: string | undefined, now: Date): number | undefined {
  if (!endAt) return undefined;
  const ms = new Date(endAt).getTime() - now.getTime();
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.max(60, Math.ceil(ms / 1000));
}

/** HTML に埋め込む値のエスケープ（設定の値は必ず通す） */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
