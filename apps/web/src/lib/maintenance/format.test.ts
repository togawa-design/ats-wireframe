import { describe, expect, it } from "vitest";
import { endInfo, escapeHtml, formatTokyoDateTime, maintenanceApiMessage, retryAfterSeconds } from "./format";
import { renderMaintenancePage } from "./page";
import { publicMaintenanceStatus } from "./public-status";
import type { MaintenanceState } from "./state-schema";

const now = new Date("2027-01-05T12:00:00+09:00");

describe("終了予定の書き方（日本時間）", () => {
  it("今日なら「今日の 23:00」、違う日なら「1月6日（水）1:00」", () => {
    expect(formatTokyoDateTime(new Date("2027-01-05T23:00:00+09:00"), now)).toBe("今日の 23:00");
    expect(formatTokyoDateTime(new Date("2027-01-06T01:00:00+09:00"), now)).toBe("1月6日（水）1:00");
  });
  it("無い・過ぎた・予定あり", () => {
    expect(endInfo(undefined, now)).toEqual({ kind: "none" });
    expect(endInfo("2027-01-05T11:00:00+09:00", now)).toEqual({ kind: "overdue" });
    expect(endInfo("2027-01-05T13:30:00+09:00", now)).toEqual({ kind: "scheduled", text: "今日の 13:30 ごろ" });
  });
  it("API の文と Retry-After", () => {
    expect(maintenanceApiMessage("2027-01-05T13:30:00+09:00", now)).toContain("終了予定は今日の 13:30 ごろです");
    expect(maintenanceApiMessage("2027-01-05T11:00:00+09:00", now)).toContain("予定より時間がかかっています");
    expect(retryAfterSeconds("2027-01-05T12:00:30+09:00", now)).toBe(60);
    expect(retryAfterSeconds("2027-01-05T13:00:00+09:00", now)).toBe(3600);
    expect(retryAfterSeconds("2027-01-05T11:00:00+09:00", now)).toBeUndefined();
  });
});

describe("メンテナンスの画面", () => {
  it("設定の値はエスケープし、未設定なら行を出さない", () => {
    const html = renderMaintenancePage({ kind: "staff", serviceName: "<b>x</b>", contact: "a&b", now });
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(html).toContain("お急ぎの場合: a&amp;b");
    expect(html).not.toContain("<b>x</b>");
    const bare = renderMaintenancePage({ kind: "staff", now });
    expect(bare).not.toContain("お急ぎの場合");
    expect(bare).toContain("<title>メンテナンス中</title>");
    expect(bare).toContain("終了の時刻は未定です");
  });
  it("応募者向けは LINE のトークの案内あり、QR はなし", () => {
    expect(renderMaintenancePage({ kind: "applicant-line", now })).toContain("LINE のトーク");
    expect(renderMaintenancePage({ kind: "applicant-qr", now })).not.toContain("LINE のトーク");
  });
  it("実行されていない操作の画面は「前の画面に戻る」", () => {
    const html = renderMaintenancePage({ kind: "staff-not-executed", now });
    expect(html).toContain("直前の操作は実行されていません");
    expect(html).toContain("前の画面に戻る");
    expect(html).not.toContain("もう一度読み込む");
  });
  it("escapeHtml", () => {
    expect(escapeHtml(`<a href="x">'&`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
  });
});

describe("状態の入口が返す値", () => {
  const base: MaintenanceState = { version: 1, enabled: false, bypass: [], windows: [] };
  const schedule = { startAt: "2027-01-06T10:00:00+09:00", endAt: "2027-01-06T11:00:00+09:00" };
  it("予定は開始の 24 時間前から返す", () => {
    expect(publicMaintenanceStatus({ ...base, ...schedule }, now, "b").startAt).toBe(schedule.startAt);
    const early = new Date("2027-01-05T09:59:00+09:00");
    expect(publicMaintenanceStatus({ ...base, ...schedule }, early, "b").startAt).toBeUndefined();
  });
  it("終了予定を過ぎた予定、終了のない予定は返さない", () => {
    const later = new Date("2027-01-06T12:00:00+09:00");
    expect(publicMaintenanceStatus({ ...base, ...schedule }, later, "b").startAt).toBeUndefined();
    expect(publicMaintenanceStatus({ ...base, startAt: schedule.startAt }, now, "b").startAt).toBeUndefined();
  });
  it("メンテナンス中は終了予定と、過ぎたか。連絡先とハッシュは返さない", () => {
    const s: MaintenanceState = {
      ...base,
      enabled: true,
      endAt: "2027-01-05T11:00:00+09:00",
      contacts: { staff: "x" },
      bypass: [{ id: "i", hash: "0".repeat(64), expiresAt: "2027-01-05T15:00:00+09:00" }],
    };
    const r = publicMaintenanceStatus(s, now, "b");
    expect(r).toEqual({ maintenance: true, stateKnown: true, endAt: s.endAt, overdue: true, bypass: false, build: "b" });
  });
  it("状態がなければ通常", () => {
    expect(publicMaintenanceStatus(null, now, "b")).toEqual({ maintenance: false, stateKnown: true, overdue: false, bypass: false, build: "b" });
  });
});
