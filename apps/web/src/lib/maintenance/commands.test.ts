import { describe, expect, it } from "vitest";
import {
  applyCancel,
  applyExtend,
  applyInfo,
  applyOff,
  applyOn,
  applySchedule,
  describeState,
  MaintenanceCommandError,
  parseCommandDate,
} from "./commands";
import { emptyMaintenanceState, parseMaintenanceState } from "./state-schema";

const now = new Date("2027-01-05T12:00:00Z");
const at = (iso: string) => new Date(iso);

describe("切り替えの操作", () => {
  it("時差のない日時は受け付けない", () => {
    expect(() => parseCommandDate("2027-01-05T22:00", "--start")).toThrow(MaintenanceCommandError);
    expect(parseCommandDate("2027-01-05T22:00+09:00", "--start").toISOString()).toBe("2027-01-05T13:00:00.000Z");
    expect(() => parseCommandDate("2027-02-30T10:00+09:00", "--until")).toThrow("存在しない");
    expect(() => parseCommandDate("2027-01-05T24:30+09:00", "--until")).toThrow(MaintenanceCommandError);
    expect(parseCommandDate("2028-02-29T10:00Z", "--until").toISOString()).toBe("2028-02-29T10:00:00.000Z");
  });

  it("予定は開始と終了の順と、終了が未来であること", () => {
    const s = emptyMaintenanceState();
    expect(() => applySchedule(s, at("2027-01-05T14:00Z"), at("2027-01-05T13:00Z"), now)).toThrow();
    expect(() => applySchedule(s, at("2027-01-05T10:00Z"), at("2027-01-05T11:00Z"), now)).toThrow();
    const r = applySchedule(s, at("2027-01-05T13:00Z"), at("2027-01-05T14:00Z"), now);
    expect(r.startAt).toBe("2027-01-05T13:00:00.000Z");
    expect(applyCancel(r, now).startAt).toBeUndefined();
  });

  it("入: 指定 → 予定の終了 → 2 時間後の順で終了予定を決め、期間を足す", () => {
    const s = emptyMaintenanceState();
    expect(applyOn(s, undefined, now).endAt).toBe("2027-01-05T14:00:00.000Z");
    const scheduled = applySchedule(s, at("2027-01-05T12:30Z"), at("2027-01-05T13:30Z"), now);
    expect(applyOn(scheduled, undefined, now).endAt).toBe("2027-01-05T13:30:00.000Z");
    const r = applyOn(s, at("2027-01-05T15:00Z"), now);
    expect(r.endAt).toBe("2027-01-05T15:00:00.000Z");
    expect(r.windows).toEqual([{ startedAt: now.toISOString() }]);
    expect(() => applyOn(r, undefined, now)).toThrow("すでに");
  });

  it("切: 期間に終了を書き、通しと予定を消す", () => {
    const r = applyOn(emptyMaintenanceState(), undefined, now);
    const withBypass = { ...r, bypass: [{ id: "a", hash: "0".repeat(64), expiresAt: "2027-01-05T16:00:00Z" }] };
    const later = at("2027-01-05T13:00Z");
    const o = applyOff(withBypass, later);
    expect(o.enabled).toBe(false);
    expect(o.bypass).toEqual([]);
    expect(o.endAt).toBeUndefined();
    expect(o.windows).toEqual([{ startedAt: now.toISOString(), endedAt: later.toISOString() }]);
    expect(() => applyOff(o, later)).toThrow();
  });

  it("期間は直近の 10 件だけ残す", () => {
    let s = emptyMaintenanceState();
    for (let i = 0; i < 12; i++) {
      s = applyOff(applyOn(s, undefined, at(`2027-01-${String(i + 1).padStart(2, "0")}T00:00Z`)), at(`2027-01-${String(i + 1).padStart(2, "0")}T01:00Z`));
    }
    expect(s.windows).toHaveLength(10);
    expect(s.windows[0].startedAt).toBe("2027-01-03T00:00:00.000Z");
  });

  it("延長はメンテナンス中だけ", () => {
    expect(() => applyExtend(emptyMaintenanceState(), at("2027-01-05T13:00Z"), now)).toThrow();
    const r = applyExtend(applyOn(emptyMaintenanceState(), undefined, now), at("2027-01-05T18:00Z"), now);
    expect(r.endAt).toBe("2027-01-05T18:00:00.000Z");
  });

  it("画面に出す値は、空の文字で消え、指定しないものは残る", () => {
    const a = applyInfo(emptyMaintenanceState(), { serviceName: "ATS", contactStaff: "内線 1" }, now);
    expect(a.contacts).toEqual({ staff: "内線 1", applicant: undefined });
    const b = applyInfo(a, { contactStaff: "" }, now);
    expect(b.contacts).toBeUndefined();
    expect(b.serviceName).toBe("ATS");
  });

  it("作った状態は読み取りの確認を通り、status はハッシュを出さない", () => {
    const r = { ...applyOn(emptyMaintenanceState(), undefined, now), bypass: [{ id: "a", hash: "f".repeat(64), expiresAt: "2027-01-05T16:00:00Z" }] };
    expect(parseMaintenanceState(JSON.stringify(r))).toEqual(JSON.parse(JSON.stringify(r)));
    expect(JSON.stringify(describeState(r))).not.toContain("f".repeat(64));
  });
});

describe("状態の JSON の確かめ", () => {
  it.each([
    ["JSON でない", "{"],
    ["版が違う", JSON.stringify({ version: 2, enabled: true })],
    ["enabled がない", JSON.stringify({ version: 1 })],
    ["日時でない", JSON.stringify({ version: 1, enabled: true, endAt: "x" })],
    ["ハッシュの形", JSON.stringify({ version: 1, enabled: true, bypass: [{ id: "a", hash: "zz", expiresAt: "2027-01-01T00:00Z" }] })],
    ["長すぎる値", JSON.stringify({ version: 1, enabled: true, serviceName: "x".repeat(201) })],
  ])("%s は失敗", (_, text) => {
    expect(() => parseMaintenanceState(text)).toThrow();
  });
});
