import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getMaintenanceStatus,
  isBlockedByMaintenance,
  POLL_INTERVAL_MS,
  POLL_JITTER_MS,
  refreshMaintenanceStatus,
  resetMaintenanceStatusForTest,
  subscribeMaintenanceStatus,
} from "./client-status";

const base = { maintenance: false, stateKnown: true, overdue: false, bypass: false, build: "b1" };
const fetchMock = vi.fn();
const respond = (body: unknown, ok = true) => ({ ok, json: async () => body });
const serve = (over: object = {}) => fetchMock.mockImplementation(async () => respond({ ...base, ...over }));

class FakeDocument extends EventTarget {
  visibilityState: "visible" | "hidden" = "visible";
  show() {
    this.visibilityState = "visible";
    this.dispatchEvent(new Event("visibilitychange"));
  }
}
let doc: FakeDocument;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2027-01-05T12:00:00+09:00"));
  doc = new FakeDocument();
  vi.stubGlobal("document", doc);
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  serve();
});

afterEach(() => {
  resetMaintenanceStatusForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("問い合わせ", () => {
  it("同時の問い合わせは 1 回に相乗りし、終わったら次は新しく問い合わせる", async () => {
    const [a, b] = await Promise.all([refreshMaintenanceStatus(), refreshMaintenanceStatus()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    expect(fetchMock).toHaveBeenCalledWith("/api/maintenance", { cache: "no-store", credentials: "same-origin" });
    await refreshMaintenanceStatus();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["通信の失敗", () => Promise.reject(new TypeError("offline"))],
    ["2xx 以外", async () => respond({ ...base, maintenance: true }, false)],
    ["JSON でない", async () => ({ ok: true, json: () => Promise.reject(new SyntaxError()) })],
    ["形が違う", async () => respond({ maintenance: "yes" })],
    ["null", async () => respond(null)],
    ["版がない", async () => respond({ ...base, build: undefined })],
    ["日時が文字でない", async () => respond({ ...base, endAt: 1 })],
  ])("%s は null を返し、直前の値を変えない", async (_, impl) => {
    serve({ maintenance: true });
    const before = await refreshMaintenanceStatus();
    const listener = vi.fn();
    subscribeMaintenanceStatus(listener);
    await vi.advanceTimersByTimeAsync(0);
    listener.mockClear();
    fetchMock.mockImplementation(impl);
    expect(await refreshMaintenanceStatus()).toBeNull();
    expect(getMaintenanceStatus()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
    // 失敗のあとも、次の問い合わせはできる
    serve();
    expect((await refreshMaintenanceStatus())?.maintenance).toBe(false);
  });

  it("一度も受け取っていなければ null のまま", async () => {
    fetchMock.mockRejectedValue(new TypeError("offline"));
    expect(await refreshMaintenanceStatus()).toBeNull();
    expect(getMaintenanceStatus()).toBeNull();
  });

  it("版は最初に受け取った値と比べる（戻れば false）", async () => {
    expect((await refreshMaintenanceStatus())?.buildChanged).toBe(false);
    serve({ build: "b2" });
    expect((await refreshMaintenanceStatus())?.buildChanged).toBe(true);
    expect((await refreshMaintenanceStatus())?.buildChanged).toBe(true);
    serve({ build: "b1" });
    expect((await refreshMaintenanceStatus())?.buildChanged).toBe(false);
  });

  it("値が同じなら同じオブジェクトのままで知らせない。変われば知らせる", async () => {
    const listener = vi.fn();
    subscribeMaintenanceStatus(listener);
    await vi.advanceTimersByTimeAsync(0);
    expect(listener).toHaveBeenCalledTimes(1);
    const first = getMaintenanceStatus();
    await refreshMaintenanceStatus();
    expect(getMaintenanceStatus()).toBe(first);
    expect(listener).toHaveBeenCalledTimes(1);
    for (const over of [{ startAt: "2027-01-06T00:00:00Z" }, { overdue: true }, { bypass: true }, { stateKnown: false }]) {
      serve(over);
      await refreshMaintenanceStatus();
    }
    expect(listener).toHaveBeenCalledTimes(5);
  });

  it("メンテナンス中でも、通っていれば送れる扱い", () => {
    const s = { ...base, buildChanged: false };
    expect(isBlockedByMaintenance(null)).toBe(false);
    expect(isBlockedByMaintenance(s)).toBe(false);
    expect(isBlockedByMaintenance({ ...s, maintenance: true })).toBe(true);
    expect(isBlockedByMaintenance({ ...s, maintenance: true, bypass: true })).toBe(false);
  });
});

describe("定期の確認と、画面に戻ったとき", () => {
  const max = POLL_INTERVAL_MS + POLL_JITTER_MS;

  it("購読した直後に 1 回、その後は 30〜35 秒ごと。部品がいくつあっても 1 本", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.999999);
    subscribeMaintenanceStatus(vi.fn());
    subscribeMaintenanceStatus(vi.fn());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(max - 2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("購読が 0 になったら止まる（1 つでも残っていれば続く）", async () => {
    const off1 = subscribeMaintenanceStatus(vi.fn());
    const off2 = subscribeMaintenanceStatus(vi.fn());
    off1();
    await vi.advanceTimersByTimeAsync(max);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    off2();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(max * 3);
    doc.show();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("隠れている間は問い合わせず、戻ったときに確かめる", async () => {
    doc.visibilityState = "hidden";
    subscribeMaintenanceStatus(vi.fn());
    await vi.advanceTimersByTimeAsync(max * 3);
    expect(fetchMock).toHaveBeenCalledTimes(0);
    doc.show();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("戻ったときの確認は、5 秒より短く繰り返さない（ちょうど 5 秒は確かめる）", async () => {
    subscribeMaintenanceStatus(vi.fn());
    await vi.advanceTimersByTimeAsync(4999);
    doc.show();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    doc.show();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
