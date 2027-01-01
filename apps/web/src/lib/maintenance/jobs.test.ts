import { afterEach, describe, expect, it, vi } from "vitest";
import { isOverdue, jobsGate, lastWindowEnd, logMaintenanceOverdue, logSweeperDeferred, maintenanceOverlapMs, waitedExcludingMaintenance } from "./jobs";
import type { MaintenanceState } from "./state-schema";

const state = (extra: Partial<MaintenanceState> = {}): MaintenanceState => ({
  version: 1,
  enabled: false,
  bypass: [],
  windows: [],
  ...extra,
});
const t = (iso: string) => Date.parse(iso);
const H = 3_600_000;

afterEach(() => vi.restoreAllMocks());

describe("jobsGate", () => {
  it("機能が無効なら動かす（期間なし）", () => {
    expect(jobsGate({ status: "disabled" })).toEqual({ run: true, windows: [] });
  });

  it("切と読めたら動かし、実際に入れた期間を渡す", () => {
    const windows = [{ startedAt: "2026-12-31T00:00:00Z", endedAt: "2026-12-31T01:00:00Z" }];
    expect(jobsGate({ status: "ok", state: state({ windows }) })).toEqual({ run: true, windows });
  });

  it("入なら動かさない（理由 maintenance）", () => {
    const s = state({ enabled: true });
    expect(jobsGate({ status: "ok", state: s })).toEqual({ run: false, reason: "maintenance", lastKnown: s });
  });

  it("読めなければ、直前の値が切でも動かさない（理由 state_unknown）", () => {
    const s = state();
    expect(jobsGate({ status: "failed", lastKnown: s })).toEqual({ run: false, reason: "state_unknown", lastKnown: s });
    expect(jobsGate({ status: "failed", lastKnown: null })).toEqual({ run: false, reason: "state_unknown", lastKnown: null });
  });
});

describe("isOverdue", () => {
  const now = new Date("2026-12-31T02:00:00Z");
  it("入で終了予定を過ぎたら true（ちょうども含む）", () => {
    expect(isOverdue(state({ enabled: true, endAt: "2026-12-31T01:59:59Z" }), now)).toBe(true);
    expect(isOverdue(state({ enabled: true, endAt: "2026-12-31T02:00:00Z" }), now)).toBe(true);
  });
  it("終了予定の前・終了予定なし・切・値なしは false", () => {
    expect(isOverdue(state({ enabled: true, endAt: "2026-12-31T02:00:01Z" }), now)).toBe(false);
    expect(isOverdue(state({ enabled: true }), now)).toBe(false);
    expect(isOverdue(state({ endAt: "2026-12-31T01:00:00Z" }), now)).toBe(false);
    expect(isOverdue(null, now)).toBe(false);
  });
});

describe("lastWindowEnd", () => {
  it("終わった期間のうち、いちばん遅い終了", () => {
    expect(
      lastWindowEnd([
        { startedAt: "2026-12-30T00:00:00Z", endedAt: "2026-12-30T05:00:00Z" },
        { startedAt: "2026-12-29T00:00:00Z", endedAt: "2026-12-29T01:00:00Z" },
        { startedAt: "2026-12-31T00:00:00Z" },
      ])
    ).toEqual(new Date("2026-12-30T05:00:00Z"));
  });
  it("終わった期間がなければ null", () => {
    expect(lastWindowEnd([])).toBeNull();
    expect(lastWindowEnd([{ startedAt: "2026-12-31T00:00:00Z" }])).toBeNull();
  });
});

describe("maintenanceOverlapMs・waitedExcludingMaintenance", () => {
  const from = t("2026-12-30T00:00:00Z");
  const to = t("2026-12-31T06:00:00Z"); // 30 時間

  it("範囲の中の期間だけを数え、はみ出した分は切る", () => {
    const windows = [
      { startedAt: "2026-12-29T22:00:00Z", endedAt: "2026-12-30T02:00:00Z" }, // 2 時間分
      { startedAt: "2026-12-30T10:00:00Z", endedAt: "2026-12-30T20:00:00Z" }, // 10 時間
      { startedAt: "2026-12-31T05:00:00Z", endedAt: "2026-12-31T09:00:00Z" }, // 1 時間分
    ];
    expect(maintenanceOverlapMs(windows, from, to)).toBe(13 * H);
    expect(waitedExcludingMaintenance(windows, from, to)).toBe(17 * H);
  });

  it("重なった期間を二重に数えない。終わっていない期間は to まで", () => {
    const windows = [
      { startedAt: "2026-12-30T01:00:00Z", endedAt: "2026-12-30T05:00:00Z" },
      { startedAt: "2026-12-30T03:00:00Z", endedAt: "2026-12-30T04:00:00Z" },
      { startedAt: "2026-12-31T04:00:00Z" },
    ];
    expect(maintenanceOverlapMs(windows, from, to)).toBe(4 * H + 2 * H);
  });

  it("期間なし・空の範囲は 0。待ち時間は負にならない", () => {
    expect(maintenanceOverlapMs([], from, to)).toBe(0);
    expect(maintenanceOverlapMs([{ startedAt: "2026-12-30T01:00:00Z", endedAt: "2026-12-30T02:00:00Z" }], to, from)).toBe(0);
    expect(waitedExcludingMaintenance([], to, from)).toBe(0);
  });
});

describe("logMaintenanceOverdue", () => {
  it("ERROR の maintenance.overdue を 1 行出す", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    logMaintenanceOverdue();
    expect(JSON.parse(spy.mock.calls[0][0] as string)).toMatchObject({
      severity: "ERROR",
      event: "maintenance.overdue",
      result: "failure",
    });
  });
});

describe("logSweeperDeferred", () => {
  it.each([
    ["maintenance", "INFO", "success"],
    ["state_unknown", "WARNING", "failure"],
  ] as const)("%s は %s・%s の job.sweeper_ran", (reason, severity, result) => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    logSweeperDeferred(reason);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(spy.mock.calls[0][0] as string)).toMatchObject({ event: "job.sweeper_ran", severity, result, reason });
  });
});
