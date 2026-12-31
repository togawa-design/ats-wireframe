import { describe, expect, it } from "vitest";
import { chooseBanner, noticeBanner, NOTICE_LOCK_MS, stoppedText } from "./banner";
import { publicMaintenanceStatus, type PublicMaintenanceStatus } from "./public-status";
import type { MaintenanceState } from "./state-schema";

const START = "2027-01-05T22:00:00+09:00"; // 火曜
const END = "2027-01-05T23:00:00+09:00";
const at = (iso: string, deltaMs = 0) => new Date(Date.parse(iso) + deltaMs);
const phaseOf = (now: Date) => {
  const b = noticeBanner(START, END, now);
  return b.kind === "notice" ? b.phase : b.kind;
};

describe("予告の帯の時刻の境目", () => {
  it("30 分前ちょうどから閉じられない", () => {
    expect(phaseOf(at(START, -NOTICE_LOCK_MS - 1))).toBe("early");
    expect(phaseOf(at(START, -NOTICE_LOCK_MS))).toBe("soon");
    expect(noticeBanner(START, END, at(START, -NOTICE_LOCK_MS - 1))).toMatchObject({ dismissible: true });
    expect(noticeBanner(START, END, at(START, -NOTICE_LOCK_MS))).toMatchObject({
      dismissible: false,
      text: "まもなくメンテナンスです（22:00から）。入力中の内容は、今のうちに保存してください。",
    });
  });
  it("開始ちょうどから「まもなく始めます」", () => {
    expect(phaseOf(at(START, -1))).toBe("soon");
    expect(phaseOf(at(START))).toBe("due");
    expect(noticeBanner(START, END, at(START))).toMatchObject({
      dismissible: false,
      text: "まもなくメンテナンスを始めます。入力中の内容は、今のうちに保存してください。",
    });
  });
  it("終了予定ちょうどから出さない", () => {
    expect(phaseOf(at(END, -1))).toBe("due");
    expect(phaseOf(at(END))).toBe("none");
  });
  it.each([
    ["開始なし", undefined, END],
    ["終了なし", START, undefined],
    ["読めない日時", "x", END],
    ["終了が開始と同じ", START, START],
    ["終了が開始より前", END, START],
  ])("%s は出さない", (_, start, end) => {
    expect(noticeBanner(start, end, at(START, -3_600_000))).toEqual({ kind: "none" });
  });
  it("24 時間前ちょうどから予定が届き、帯が出る（1 ミリ秒前は出ない）", () => {
    const state: MaintenanceState = { version: 1, enabled: false, startAt: START, endAt: END, bypass: [], windows: [] };
    const day = 24 * 60 * 60 * 1000;
    const pick = (now: Date) =>
      chooseBanner(publicMaintenanceStatus(state, now, "b"), {
        initialBypass: false,
        sawStopped: false,
        resumedDismissed: false,
        now,
      }).kind;
    expect(pick(at(START, -day - 1))).toBe("none");
    expect(pick(at(START, -day))).toBe("notice");
  });
  it("文: 今日・違う日・日付をまたぐ", () => {
    const text = (s: string, e: string, now: string) => {
      const b = noticeBanner(s, e, at(now));
      return b.kind === "notice" ? b.text : b.kind;
    };
    expect(text(START, END, "2027-01-05T10:00:00+09:00")).toBe(
      "メンテナンスの予定: 今日の 22:00〜23:00 ごろ。その間は利用できません。"
    );
    expect(text(START, END, "2027-01-04T23:00:00+09:00")).toBe(
      "メンテナンスの予定: 1月5日（火）22:00〜23:00 ごろ。その間は利用できません。"
    );
    expect(text("2027-01-05T23:30:00+09:00", "2027-01-06T00:30:00+09:00", "2027-01-05T10:00:00+09:00")).toBe(
      "メンテナンスの予定: 今日の 23:30〜1月6日（水）0:30 ごろ。その間は利用できません。"
    );
    // UTC で渡しても日本時間で書く
    expect(text("2027-01-05T13:00:00Z", "2027-01-05T14:00:00Z", "2027-01-05T10:00:00+09:00")).toContain("今日の 22:00〜23:00");
  });
  it("予定が変わると、閉じた記録の鍵が変わる", () => {
    const key = (s: string, e: string) => {
      const b = noticeBanner(s, e, at("2027-01-05T10:00:00+09:00"));
      return b.kind === "notice" ? b.dismissKey : "";
    };
    expect(key(START, END)).toBe(`${START}|${END}`);
    expect(key(START, "2027-01-05T23:30:00+09:00")).not.toBe(key(START, END));
  });
});

describe("止まっている帯の文", () => {
  const head = "メンテナンス中です。今は保存や送信ができません。";
  it("予定あり・予定を過ぎた（ちょうどを含む）・終了なし", () => {
    expect(stoppedText(END, at(END, -60_000))).toBe(`${head}終了予定は今日の 23:00 ごろです。`);
    expect(stoppedText(END, at("2027-01-04T10:00:00+09:00"))).toBe(`${head}終了予定は1月5日（火）23:00 ごろです。`);
    expect(stoppedText(END, at(END))).toContain("予定より時間がかかっています");
    expect(stoppedText(undefined, at(END))).toBe(`${head}終了の時刻は未定です。`);
  });
});

describe("帯の選び方", () => {
  const status: PublicMaintenanceStatus = { maintenance: false, stateKnown: true, overdue: false, bypass: false, build: "b" };
  const opts = { initialBypass: false, sawStopped: false, resumedDismissed: false, now: at(START, -3_600_000) };
  const kind = (s: PublicMaintenanceStatus | null, o: Partial<typeof opts> = {}) => chooseBanner(s, { ...opts, ...o }).kind;

  it("状態を受け取る前は、サーバーの通しの値だけで決める", () => {
    expect(kind(null)).toBe("none");
    expect(kind(null, { initialBypass: true })).toBe("bypass");
  });
  it("メンテナンス中は、通っていれば目印、通っていなければ止まっている帯", () => {
    expect(kind({ ...status, maintenance: true })).toBe("stopped");
    expect(kind({ ...status, maintenance: true, bypass: true })).toBe("bypass");
  });
  it("受け取った状態が優先（切った後に残った目印を消し、前から開いていたタブに出す）", () => {
    expect(kind(status, { initialBypass: true })).toBe("none");
    expect(kind({ ...status, maintenance: true, bypass: true }, { initialBypass: false })).toBe("bypass");
    expect(kind({ ...status, maintenance: true }, { initialBypass: true })).toBe("stopped");
  });
  it("再開の帯は、止まったのを見た後で、状態を読めたときだけ。閉じたら出さない", () => {
    expect(kind(status, { sawStopped: true })).toBe("resumed");
    expect(kind({ ...status, stateKnown: false }, { sawStopped: true })).toBe("none");
    expect(kind(status, { sawStopped: true, resumedDismissed: true })).toBe("none");
  });
  it("予定があれば予告", () => {
    expect(kind({ ...status, startAt: START, endAt: END })).toBe("notice");
  });
});
