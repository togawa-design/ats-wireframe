import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "./proxy";
import { BYPASS_COOKIE, generateBypass } from "@/lib/maintenance/bypass";
import { MAINTENANCE_ACTION_MESSAGE } from "@/lib/maintenance/action-marker";
import { __resetMaintenanceStateForTest } from "@/lib/maintenance/state";

/**
 * メンテナンス中の Server Action への応答（ADR-0004 の 6 節「実装で決めたこと」3）。
 * JavaScript からの呼び出し（Next-Action ヘッダーあり）には text/plain の目印の文、JavaScript なしの送信は HTML のまま。
 */
const issued = generateBypass(new Date());
const ACTION = { "next-action": "a".repeat(40) };

beforeEach(() => {
  vi.stubEnv("MAINTENANCE_STATE_BUCKET", "b");
  vi.spyOn(console, "log").mockImplementation(() => {});
  __resetMaintenanceStateForTest(async () =>
    JSON.stringify({ version: 1, enabled: true, endAt: "2099-01-01T00:00:00Z", bypass: [issued.entry], windows: [] })
  );
});
afterEach(() => {
  __resetMaintenanceStateForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function call(path: string, headers: Record<string, string> = {}, cookie = "ats_session=x") {
  return proxy(new NextRequest(`http://localhost${path}`, { method: "POST", headers: { cookie, ...headers } }));
}

describe("メンテナンス中の Server Action", () => {
  it.each(["/applicants", "/masters/tags", "/line-send", "/login", "/api/auth/session", "/line/survey"])(
    "%s への JavaScript からの呼び出しは 503・text/plain（charset なし）・目印の文",
    async (path) => {
      const res = await call(path, ACTION);
      expect(res.status).toBe(503);
      // Next.js が本文を例外の文にするのは、Content-Type がちょうど text/plain のときだけ
      expect(res.headers.get("content-type")).toBe("text/plain");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("retry-after")).not.toBeNull();
      expect(await res.text()).toBe(MAINTENANCE_ACTION_MESSAGE);
    }
  );

  it("JavaScript なしのフォームの送信（Next-Action なし）は、今までどおり「実行されていません」の HTML", async () => {
    const res = await call("/applicants", { "content-type": "application/x-www-form-urlencoded" });
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).not.toBe(MAINTENANCE_ACTION_MESSAGE);
  });

  it("確認用の通しで通れる画面への呼び出しは止めない", async () => {
    const res = await call("/applicants", ACTION, `ats_session=x; ${BYPASS_COOKIE}=${issued.value}`);
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });

  it("通しを持っていても、通せない経路への呼び出しは目印の文", async () => {
    const res = await call("/line/survey", ACTION, `ats_session=x; ${BYPASS_COOKIE}=${issued.value}`);
    expect(res.status).toBe(503);
    expect(await res.text()).toBe(MAINTENANCE_ACTION_MESSAGE);
  });
});
