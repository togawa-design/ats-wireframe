import { afterEach, describe, expect, it, vi } from "vitest";
import { formatJst, formatJstWithSeconds, jstEndOfDay, jstStartOfDay, parseJstDateTimeLocal, toJstIso } from "./jst";

describe("parseJstDateTimeLocal", () => {
  it("datetime-local の値を日本時間として読む（サーバーの時刻の設定に左右されない）", () => {
    expect(parseJstDateTimeLocal("2027-01-05T10:00")?.toISOString()).toBe("2027-01-05T01:00:00.000Z");
    // 日本時間の 0〜9 時は、UTC では前の日
    expect(parseJstDateTimeLocal("2027-01-05T08:30")?.toISOString()).toBe("2027-01-04T23:30:00.000Z");
  });

  it("秒つきも読む", () => {
    expect(parseJstDateTimeLocal("2027-01-05T10:00:30")?.toISOString()).toBe("2027-01-05T01:00:30.000Z");
  });

  it.each([
    ["空", ""],
    ["日付だけ", "2027-01-05"],
    ["時差つき", "2027-01-05T10:00Z"],
    ["時差つき（+09:00）", "2027-01-05T10:00+09:00"],
    ["存在しない日", "2027-02-30T10:00"],
    ["うるう年でない 2 月 29 日", "2027-02-29T10:00"],
    ["25 時", "2027-01-05T25:00"],
    ["60 分", "2027-01-05T10:60"],
    ["60 秒", "2027-01-05T10:00:60"],
    ["13 月", "2027-13-01T10:00"],
    ["文字", "あした10時"],
  ])("形が違う・実在しない日時（%s）は null", (_label, value) => {
    expect(parseJstDateTimeLocal(value)).toBeNull();
  });

  it("うるう年の 2 月 29 日は受け付ける", () => {
    expect(parseJstDateTimeLocal("2028-02-29T10:00")?.toISOString()).toBe("2028-02-29T01:00:00.000Z");
  });
});

describe("jstStartOfDay / jstEndOfDay", () => {
  it("日本時間の 0 時と、その日の終わり", () => {
    expect(jstStartOfDay("2027-01-05")?.toISOString()).toBe("2027-01-04T15:00:00.000Z");
    expect(jstEndOfDay("2027-01-05")?.toISOString()).toBe("2027-01-05T14:59:59.999Z");
  });

  it.each(["", "2027-1-5", "2027-02-30", "2027-01-05T00:00", "abc"])("形が違う・実在しない日付（%s）は undefined", (v) => {
    expect(jstStartOfDay(v)).toBeUndefined();
    expect(jstEndOfDay(v)).toBeUndefined();
  });
});

describe("toJstIso", () => {
  it("日本時間の時差つきの ISO 8601 に（UTC では前の日の時刻も、日本の日付で）", () => {
    expect(toJstIso(new Date("2027-01-04T23:30:00.000Z"))).toBe("2027-01-05T08:30:00.000+09:00");
    expect(toJstIso(new Date("2026-12-31T15:00:00.000Z"))).toBe("2027-01-01T00:00:00.000+09:00");
  });

  it("読み直すと同じ時刻", () => {
    const d = new Date("2027-03-10T05:06:07.089Z");
    expect(new Date(toJstIso(d)).getTime()).toBe(d.getTime());
  });
});

describe("formatJst", () => {
  it("日本時間で表示する（UTC では前の日の時刻も、日本の日付で）", () => {
    const d = new Date("2027-01-04T23:30:00.000Z");
    expect(formatJst(d)).toBe("2027/01/05 8:30");
    expect(formatJstWithSeconds(new Date("2027-01-04T23:30:07.000Z"))).toBe("2027/01/05 8:30:07");
  });
});

describe("サーバーの時間帯に左右されない", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["UTC", "Asia/Tokyo", "America/Los_Angeles"])("TZ=%s でも、読み書きの結果は同じ", (tz) => {
    vi.stubEnv("TZ", tz);

    expect(parseJstDateTimeLocal("2027-01-01T00:00")?.toISOString()).toBe("2026-12-31T15:00:00.000Z");
    expect(jstStartOfDay("2027-01-01")?.toISOString()).toBe("2026-12-31T15:00:00.000Z");
    expect(jstEndOfDay("2027-01-01")?.toISOString()).toBe("2027-01-01T14:59:59.999Z");
    expect(formatJst(new Date("2026-12-31T15:00:00.000Z"))).toBe("2027/01/01 0:00");
    expect(formatJstWithSeconds(new Date("2026-12-31T14:59:59.000Z"))).toBe("2026/12/31 23:59:59");
  });
});
