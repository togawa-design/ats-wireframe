/**
 * 日本時間の日時の読み書き。
 * 画面の入力（datetime-local・date）は時差を持たないので、サーバーの時刻の設定（Cloud Run は UTC）に
 * 左右されないよう、ここで日本時間（+09:00）として読む。表示も Asia/Tokyo を指定する。
 * 日本には夏時間がないので、時差は +09:00 で固定。
 */

export const JST_TIME_ZONE = "Asia/Tokyo";
const JST_OFFSET = "+09:00";

/** 年月日・時分が実在するか（2 月 30 日や 25 時を、繰り上げて受け付けない） */
function isRealDate(year: number, month: number, day: number, hour = 0, minute = 0): boolean {
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth;
}

/**
 * datetime-local の値（`YYYY-MM-DDTHH:mm`、秒つきも可）を日本時間として読む。
 * 形が違う・実在しない日時なら null。
 */
export function parseJstDateTimeLocal(value: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!m) return null;
  const [year, month, day, hour, minute] = m.slice(1, 6).map(Number);
  if (!isRealDate(year, month, day, hour, minute)) return null;
  if (m[6] !== undefined && Number(m[6]) > 59) return null;
  const d = new Date(`${value}${JST_OFFSET}`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** 日付（`YYYY-MM-DD`）の日本時間の 0 時。形が違う・実在しない日付なら undefined */
export function jstStartOfDay(value: string): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return undefined;
  const [year, month, day] = m.slice(1).map(Number);
  if (!isRealDate(year, month, day)) return undefined;
  return new Date(`${value}T00:00:00.000${JST_OFFSET}`);
}

/** 日付（`YYYY-MM-DD`）の日本時間の終わり（23:59:59.999）。形が違う・実在しない日付なら undefined */
export function jstEndOfDay(value: string): Date | undefined {
  const start = jstStartOfDay(value);
  return start ? new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1) : undefined;
}

const shortFormat = new Intl.DateTimeFormat("ja-JP", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: JST_TIME_ZONE,
});
const withSecondsFormat = new Intl.DateTimeFormat("ja-JP", {
  dateStyle: "short",
  timeStyle: "medium",
  timeZone: JST_TIME_ZONE,
});

/**
 * 日本時間の ISO 8601（時差つき、例「2027-01-05T08:30:00.000+09:00」）に。
 * CSV など機械でも読むもの向け。時差を書くので、どの時間帯で読んでも同じ時刻になる。
 */
export function toJstIso(date: Date): string {
  const shifted = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  return `${shifted.toISOString().slice(0, -1)}${JST_OFFSET}`;
}

/** 日本時間で「2027/01/02 9:05」の形に */
export function formatJst(date: Date): string {
  return shortFormat.format(date);
}

/** 日本時間で「2027/01/02 9:05:07」の形に（監査ログなど秒まで要るもの） */
export function formatJstWithSeconds(date: Date): string {
  return withSecondsFormat.format(date);
}
