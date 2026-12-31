import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResponseCookies } from "next/dist/compiled/@edge-runtime/cookies";
import { BYPASS_COOKIE } from "@/lib/maintenance/bypass";
import { __resetMaintenanceStateForTest } from "@/lib/maintenance/state";
import { DELETE } from "./route";

// ログアウトで通しの Cookie も消える（ADR-0004 の 3 節）。実際の Set-Cookie の形まで確かめる
vi.mock("@/lib/prisma", () => ({ prisma: { staff: { findUnique: vi.fn() } } }));
vi.mock("@/lib/audit-log", () => ({ recordAuditLog: vi.fn() }));
vi.mock("@/lib/security-log", () => ({ logAuthFailed: vi.fn() }));
vi.mock("@/lib/firebase/admin", () => ({
  adminAuth: {},
  createSessionCookie: vi.fn(),
  verifySessionCookie: vi.fn(),
  SESSION_COOKIE_NAME: "ats_session",
  SESSION_EXPIRES_IN_MS: 1000,
}));

let headers: Headers;
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => new ResponseCookies(headers)),
  headers: vi.fn(async () => new Headers()),
}));

beforeEach(() => {
  headers = new Headers();
  vi.stubEnv("MAINTENANCE_STATE_BUCKET", "b");
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  __resetMaintenanceStateForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each([true, false])("DELETE /api/auth/session（メンテナンス=%s）", (enabled) => {
  beforeEach(() => {
    __resetMaintenanceStateForTest(async () => JSON.stringify({ version: 1, enabled, bypass: [], windows: [] }));
  });

  it("通しの Cookie を消す指示を、ブラウザが受け付ける形（__Host- は Secure と Path=/ が必須）で返す", async () => {
    expect((await DELETE()).status).toBe(200);
    const all = headers.getSetCookie();
    expect(all.some((c) => c.startsWith("ats_session=;"))).toBe(true);
    const cookie = all.find((c) => c.startsWith(`${BYPASS_COOKIE}=;`));
    expect(cookie).toBeDefined();
    expect(cookie).toMatch(/Expires=Thu, 01 Jan 1970|Max-Age=0/i);
    expect(cookie).toMatch(/;\s*Path=\/(;|$)/i);
    expect(cookie).toMatch(/;\s*Secure/i);
  });
});
