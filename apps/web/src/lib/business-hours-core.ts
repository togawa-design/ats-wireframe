/** 業務時間（日本時間）。曜日は 0=日 1=月 … 6=土。startMinute 以上 endMinute 未満が業務時間。 */
export type BusinessHoursValue = {
  weekdays: number[];
  startMinute: number;
  endMinute: number;
};

/** 設定が無いときの業務時間: 平日 9〜19 時 */
export const DEFAULT_BUSINESS_HOURS: BusinessHoursValue = {
  weekdays: [1, 2, 3, 4, 5],
  startMinute: 9 * 60,
  endMinute: 19 * 60,
};

export const WEEKDAY_LABELS = ["日", "月", "火", "水", "木", "金", "土"] as const;

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

const jstParts = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Tokyo",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** その時刻が業務時間の中か。サーバーのタイムゾーンによらず、日本時間で判定する。祝日は見ない。 */
export function isWithinBusinessHours(date: Date, hours: BusinessHoursValue): boolean {
  const parts = Object.fromEntries(jstParts.formatToParts(date).map((p) => [p.type, p.value]));
  const weekday = WEEKDAY_INDEX[parts.weekday];
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  return hours.weekdays.includes(weekday) && minute >= hours.startMinute && minute < hours.endMinute;
}

/** 設定できる時刻の範囲（7:00〜22:00）。security.html の業務時間外（22 時〜7 時）は、設定によらず業務時間外にする */
export const EARLIEST_START_MINUTE = 7 * 60;
export const LATEST_END_MINUTE = 22 * 60;

/** "HH:MM"（00:00〜23:59）を 0 時からの分にする。形が違えば null。 */
export function parseTime(value: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

/** 0 時からの分を "HH:MM" にする */
export function formatTime(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}
