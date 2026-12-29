import { describe, expect, it } from "vitest";
import {
  DEFAULT_BUSINESS_HOURS,
  EARLIEST_START_MINUTE,
  LATEST_END_MINUTE,
  formatTime,
  isWithinBusinessHours,
  parseTime,
  WEEKDAY_LABELS,
  type BusinessHoursValue,
} from "./business-hours-core";

// 2026-12-28 は月曜。時刻はすべて +09:00 か Z を明示し、実行環境のタイムゾーンに依存させない
const at = (iso: string) => new Date(iso);

describe("isWithinBusinessHours（既定: 平日 9〜19 時）", () => {
  it("既定は月〜金の 9:00〜19:00", () => {
    expect(DEFAULT_BUSINESS_HOURS).toEqual({ weekdays: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1140 });
    expect(WEEKDAY_LABELS).toEqual(["日", "月", "火", "水", "木", "金", "土"]);
  });

  it.each([
    ["2026-12-28T12:00:00+09:00", true],
    ["2026-12-28T08:59:59.999+09:00", false],
    ["2026-12-28T09:00:00+09:00", true],
    ["2026-12-28T18:59:59.999+09:00", true],
    ["2026-12-28T19:00:00+09:00", false],
    ["2026-12-28T00:00:00+09:00", false],
    ["2026-12-28T23:59:00+09:00", false],
  ])("日本時間 %s は %s", (iso, expected) => {
    expect(isWithinBusinessHours(at(iso), DEFAULT_BUSINESS_HOURS)).toBe(expected);
  });

  it.each([
    // UTC の 0:00 は日本の 9:00
    ["2026-12-28T00:00:00Z", true],
    ["2026-12-27T23:59:59Z", false],
    ["2026-12-28T09:59:00Z", true],
    ["2026-12-28T10:00:00Z", false],
    // UTC では月曜の昼でも、日本では火曜の未明
    ["2026-12-28T16:00:00Z", false],
  ])("UTC の %s は日本時間で判定して %s", (iso, expected) => {
    expect(isWithinBusinessHours(at(iso), DEFAULT_BUSINESS_HOURS)).toBe(expected);
  });

  it.each([
    ["日", "2026-12-27", false],
    ["月", "2026-12-28", true],
    ["火", "2026-12-29", true],
    ["水", "2026-12-30", true],
    ["木", "2026-12-31", true],
    // 祝日は区別しない（元日の金曜は業務日）
    ["金", "2027-01-01", true],
    ["土", "2027-01-02", false],
  ])("%s曜（%s）の正午は %s", (_label, day, expected) => {
    expect(isWithinBusinessHours(at(`${day}T12:00:00+09:00`), DEFAULT_BUSINESS_HOURS)).toBe(expected);
  });

  it("曜日は日本の日付で決める（UTC では前の日）", () => {
    const early: BusinessHoursValue = { weekdays: [1], startMinute: 0, endMinute: 60 };
    // UTC では日曜 15:00、日本では月曜 0:00
    expect(isWithinBusinessHours(at("2026-12-27T15:00:00Z"), early)).toBe(true);
    // UTC では日曜 14:59、日本では日曜 23:59
    expect(isWithinBusinessHours(at("2026-12-27T14:59:00Z"), early)).toBe(false);
  });

  it("終了が 24:00 なら 23:59 も中", () => {
    const allDay: BusinessHoursValue = { weekdays: [1], startMinute: 0, endMinute: 1440 };
    expect(isWithinBusinessHours(at("2026-12-28T23:59:59+09:00"), allDay)).toBe(true);
  });

  it("業務日が無ければ常に外", () => {
    expect(
      isWithinBusinessHours(at("2026-12-28T12:00:00+09:00"), { weekdays: [], startMinute: 0, endMinute: 1440 })
    ).toBe(false);
  });
});

describe("設定できる時刻の範囲", () => {
  it("7:00〜22:00", () => {
    expect([EARLIEST_START_MINUTE, LATEST_END_MINUTE]).toEqual([420, 1320]);
  });
});

describe("parseTime", () => {
  it.each([
    ["00:00", 0],
    ["09:00", 540],
    ["19:30", 1170],
    ["23:59", 1439],
  ])("%s は %i 分", (value, minutes) => {
    expect(parseTime(value)).toBe(minutes);
  });

  it.each(["", "9:00", "09:0", "0900", "09:60", "24:00", "24:01", "25:00", "-1:00", " 09:00", "09:00:00", "ab:cd", "０９:００", "09:00\n"])(
    "%j は null",
    (value) => {
      expect(parseTime(value)).toBeNull();
    }
  );
});

describe("formatTime", () => {
  it.each([
    [0, "00:00"],
    [5, "00:05"],
    [540, "09:00"],
    [1439, "23:59"],
  ])("%i 分は %s", (minutes, value) => {
    expect(formatTime(minutes)).toBe(value);
    expect(parseTime(value)).toBe(minutes);
  });
});
