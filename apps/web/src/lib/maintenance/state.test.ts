import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetMaintenanceStateForTest,
  getMaintenanceSnapshot,
  isConfirmedOff,
  isMaintenanceForScreens,
} from "./state";

const on = JSON.stringify({ version: 1, enabled: true, bypass: [], windows: [] });
const off = JSON.stringify({ version: 1, enabled: false, bypass: [], windows: [] });

describe("メンテナンスの状態の読み取り", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("MAINTENANCE_STATE_BUCKET", "b");
    vi.stubEnv("FIREBASE_STORAGE_EMULATOR_HOST", "");
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    __resetMaintenanceStateForTest();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("バケットの設定がなければ無効（切として扱う）", async () => {
    vi.stubEnv("MAINTENANCE_STATE_BUCKET", "");
    const reader = vi.fn();
    __resetMaintenanceStateForTest(reader);
    const s = await getMaintenanceSnapshot();
    expect(s.status).toBe("disabled");
    expect(isConfirmedOff(s)).toBe(true);
    expect(reader).not.toHaveBeenCalled();
  });

  it("15 秒は読み直さず、過ぎたら読み直す", async () => {
    const reader = vi.fn(async () => on);
    __resetMaintenanceStateForTest(reader);
    await getMaintenanceSnapshot();
    vi.advanceTimersByTime(14_000);
    await getMaintenanceSnapshot();
    expect(reader).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_000);
    await getMaintenanceSnapshot();
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it("同時の呼び出しは 1 つの読み取りを待つ", async () => {
    const reader = vi.fn(async () => on);
    __resetMaintenanceStateForTest(reader);
    await Promise.all([getMaintenanceSnapshot(), getMaintenanceSnapshot(), getMaintenanceSnapshot()]);
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it("一度も読めなければ画面は通常どおり、裏の処理は不明（切と確かめられない）", async () => {
    __resetMaintenanceStateForTest(async () => {
      throw Object.assign(new Error("no"), { code: 404 });
    });
    const s = await getMaintenanceSnapshot();
    expect(s).toEqual({ status: "failed", lastKnown: null });
    expect(isMaintenanceForScreens(s)).toBe(false);
    expect(isConfirmedOff(s)).toBe(false);
    expect(String((console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0])).toContain(
      '"reason":"not_found"'
    );
  });

  it("読めなくなったら、画面は直前の値を使い、5 秒あけて読み直す", async () => {
    let fail = false;
    const reader = vi.fn(async () => {
      if (fail) throw new Error("x");
      return on;
    });
    __resetMaintenanceStateForTest(reader);
    await getMaintenanceSnapshot();
    fail = true;
    vi.advanceTimersByTime(16_000);
    const s = await getMaintenanceSnapshot();
    expect(s.status).toBe("failed");
    expect(isMaintenanceForScreens(s)).toBe(true);
    vi.advanceTimersByTime(4_000);
    await getMaintenanceSnapshot();
    expect(reader).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(2_000);
    await getMaintenanceSnapshot();
    expect(reader).toHaveBeenCalledTimes(3);
  });

  it("壊れた JSON は読み取りの失敗（切にならない）", async () => {
    let text = on;
    __resetMaintenanceStateForTest(async () => text);
    await getMaintenanceSnapshot();
    text = "{";
    vi.advanceTimersByTime(16_000);
    const s = await getMaintenanceSnapshot();
    expect(s.status).toBe("failed");
    expect(isMaintenanceForScreens(s)).toBe(true);
  });

  it("一度も読めていない間は 8 秒、読めた後は 2 秒で時間切れ", async () => {
    let hang = true;
    __resetMaintenanceStateForTest(() => (hang ? new Promise<string>(() => {}) : Promise.resolve(on)));
    const first = getMaintenanceSnapshot();
    vi.advanceTimersByTime(2_001);
    await Promise.resolve();
    vi.advanceTimersByTime(6_000);
    expect((await first).status).toBe("failed");
    hang = false;
    vi.advanceTimersByTime(5_000);
    expect((await getMaintenanceSnapshot()).status).toBe("ok");
    hang = true;
    vi.advanceTimersByTime(16_000);
    const later = getMaintenanceSnapshot();
    vi.advanceTimersByTime(2_001);
    expect((await later).status).toBe("failed");
  });

  it("時間切れの後に届いた結果は、次のリクエストから使う", async () => {
    let resolve: (v: string) => void = () => {};
    __resetMaintenanceStateForTest(() => new Promise<string>((r) => (resolve = r)));
    const p = getMaintenanceSnapshot();
    vi.advanceTimersByTime(8_001);
    expect((await p).status).toBe("failed");
    resolve(on);
    await Promise.resolve();
    await Promise.resolve();
    const s = await getMaintenanceSnapshot();
    expect(s.status).toBe("ok");
    expect(isMaintenanceForScreens(s)).toBe(true);
  });

  it("切と読めたときだけ isConfirmedOff", async () => {
    __resetMaintenanceStateForTest(async () => off);
    expect(isConfirmedOff(await getMaintenanceSnapshot())).toBe(true);
  });
});

describe("保持の時間の短縮と失敗のログ", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("MAINTENANCE_STATE_BUCKET", "bucket-name-x");
    vi.stubEnv("MAINTENANCE_STATE_CACHE_MS", "100");
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    __resetMaintenanceStateForTest();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    ["エミュレーターでなければ効かない", "", 1],
    ["エミュレーターなら短くなる", "localhost:9199", 2],
  ])("%s", async (_, host, calls) => {
    vi.stubEnv("FIREBASE_STORAGE_EMULATOR_HOST", host);
    const reader = vi.fn(async () => on);
    __resetMaintenanceStateForTest(reader);
    await getMaintenanceSnapshot();
    vi.advanceTimersByTime(200);
    await getMaintenanceSnapshot();
    expect(reader).toHaveBeenCalledTimes(calls);
  });

  it.each([
    [Object.assign(new Error("secret detail"), { code: 403 }), "forbidden"],
    [new Error("secret detail"), "read_error"],
  ])("ログは理由の分類だけで、バケット名と例外の中身を出さない", async (error, reason) => {
    __resetMaintenanceStateForTest(async () => {
      throw error;
    });
    await getMaintenanceSnapshot();
    const line = String(vi.mocked(console.log).mock.calls[0][0]);
    expect(JSON.parse(line)).toMatchObject({ event: "maintenance.state_read_failed", reason });
    expect(line).not.toContain("secret detail");
    expect(line).not.toContain("bucket-name-x");
  });
});

describe("時間切れの境目と、遅れて届いた結果", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("MAINTENANCE_STATE_BUCKET", "b");
    vi.stubEnv("FIREBASE_STORAGE_EMULATOR_HOST", "");
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    __resetMaintenanceStateForTest();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("一度も読めていない間は 8 秒まで待つ", async () => {
    __resetMaintenanceStateForTest(() => new Promise<string>((r) => setTimeout(() => r(on), 7_900)));
    const p = getMaintenanceSnapshot();
    await vi.advanceTimersByTimeAsync(7_900);
    expect((await p).status).toBe("ok");
  });

  it("8 秒を過ぎたら失敗にし、後で届いた結果を次から使う", async () => {
    const reader = vi.fn(() => new Promise<string>((r) => setTimeout(() => r(on), 9_000)));
    __resetMaintenanceStateForTest(reader);
    const p = getMaintenanceSnapshot();
    await vi.advanceTimersByTimeAsync(8_001);
    expect((await p).status).toBe("failed");
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await getMaintenanceSnapshot()).status).toBe("ok");
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it("読めた後の時間切れは 2 秒", async () => {
    let slow = false;
    __resetMaintenanceStateForTest(() => (slow ? new Promise<string>(() => {}) : Promise.resolve(on)));
    await getMaintenanceSnapshot();
    slow = true;
    vi.advanceTimersByTime(16_000);
    const p = getMaintenanceSnapshot();
    await vi.advanceTimersByTimeAsync(2_001);
    const s = await p;
    expect(s.status).toBe("failed");
    expect(isMaintenanceForScreens(s)).toBe(true);
  });

  it("遅れて届いた古い結果は、より新しい成功を上書きしない", async () => {
    const pending: ((v: string) => void)[] = [];
    let mode: "hang" | "off" = "hang";
    __resetMaintenanceStateForTest(() =>
      mode === "hang" ? new Promise<string>((r) => pending.push(r)) : Promise.resolve(off)
    );
    const first = getMaintenanceSnapshot();
    vi.advanceTimersByTime(8_001);
    expect((await first).status).toBe("failed");
    mode = "off";
    vi.advanceTimersByTime(5_000);
    expect(isConfirmedOff(await getMaintenanceSnapshot())).toBe(true);
    // 古い読み取り（入）が今ごろ届く
    pending[0](on);
    await Promise.resolve();
    await Promise.resolve();
    expect(isConfirmedOff(await getMaintenanceSnapshot())).toBe(true);
  });
});
