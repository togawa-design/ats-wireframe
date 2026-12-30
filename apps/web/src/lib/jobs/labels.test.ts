import { afterEach, describe, expect, it, vi } from "vitest";
import { isExportExpired, isJobActive } from "./labels";

afterEach(() => vi.useRealTimers());

describe("ジョブの表示の判定", () => {
  it("待機中と作成中だけが動いている", () => {
    expect((["queued", "running", "paused", "completed", "failed", "cancelled"] as const).filter(isJobActive)).toEqual(["queued", "running"]);
  });

  it("期限はちょうどから切れる。期限がなければ切れていない", () => {
    vi.useFakeTimers({ now: new Date("2026-12-30T00:00:00Z") });
    expect(isExportExpired(null)).toBe(false);
    expect(isExportExpired(new Date(Date.now() + 1))).toBe(false);
    expect(isExportExpired(new Date(Date.now()))).toBe(true);
  });
});
