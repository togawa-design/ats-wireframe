import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetMaintenanceStateForTest } from "@/lib/maintenance/state";
import { GET, HEAD } from "./route";

const HASH = "c".repeat(64);
const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const state = (extra: object) =>
  JSON.stringify({
    version: 1,
    enabled: false,
    serviceName: "svc-secret",
    contacts: { staff: "staff-contact", applicant: "applicant-contact" },
    bypass: [{ id: "bypass-id", hash: HASH, expiresAt: hours(1) }],
    windows: [],
    updatedBy: "cli",
    ...extra,
  });

async function get() {
  const res = await GET();
  const text = await res.text();
  return { res, text, body: JSON.parse(text) };
}

describe("GET /api/maintenance", () => {
  beforeEach(() => {
    vi.stubEnv("MAINTENANCE_STATE_BUCKET", "b");
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    __resetMaintenanceStateForTest();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    ["入", { enabled: true, endAt: hours(1) }, true],
    ["切（予定が 1 時間後）", { startAt: hours(1), endAt: hours(2) }, false],
  ])("%s でも 200・no-store で、連絡先・通し・サービス名を返さない", async (_, extra, on) => {
    __resetMaintenanceStateForTest(async () => state(extra));
    const { res, text, body } = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(body.maintenance).toBe(on);
    expect(body.stateKnown).toBe(true);
    expect(typeof body.build).toBe("string");
    for (const secret of ["staff-contact", "applicant-contact", HASH, "bypass-id", "svc-secret"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("開始が 24 時間より先の予定は返さない", async () => {
    __resetMaintenanceStateForTest(async () => state({ startAt: hours(25), endAt: hours(26) }));
    const { body } = await get();
    expect(body.startAt).toBeUndefined();
    expect(body.endAt).toBeUndefined();
  });

  it("一度も読めなくても 200 で通常", async () => {
    __resetMaintenanceStateForTest(async () => {
      throw new Error("x");
    });
    const { res, body } = await get();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ maintenance: false, stateKnown: false, overdue: false, bypass: false });
  });

  it("読めた後に読めなくなったら、直前の値で stateKnown は true のまま", async () => {
    vi.useFakeTimers();
    let fail = false;
    __resetMaintenanceStateForTest(async () => {
      if (fail) throw new Error("x");
      return state({ enabled: true });
    });
    await get();
    fail = true;
    vi.advanceTimersByTime(16_000);
    expect((await get()).body).toMatchObject({ maintenance: true, stateKnown: true });
    vi.useRealTimers();
  });

  it("HEAD は 200 で本文なし", async () => {
    __resetMaintenanceStateForTest(async () => state({ enabled: true }));
    const res = await HEAD();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("");
  });
});

describe("GET /api/maintenance の bypass（通した印は proxy が付ける）", () => {
  beforeEach(() => {
    vi.stubEnv("MAINTENANCE_STATE_BUCKET", "b");
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    __resetMaintenanceStateForTest();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const marked = () => new Request("http://localhost/api/maintenance", { headers: { "x-ats-maintenance-bypass": "bypass-id" } });
  const plain = () => new Request("http://localhost/api/maintenance");

  it.each([
    ["入で印あり", true, marked, true],
    ["入で印なし", true, plain, false],
    ["切で印あり", false, marked, false],
  ])("%s", async (_, enabled, request, expected) => {
    __resetMaintenanceStateForTest(async () => state({ enabled }));
    const res = await GET(request());
    const text = await res.text();
    expect(JSON.parse(text).bypass).toBe(expected);
    expect(text).not.toContain("bypass-id");
    expect(text).not.toContain(HASH);
  });
});
