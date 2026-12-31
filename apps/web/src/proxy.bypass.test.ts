import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "./proxy";
import { BYPASS_COOKIE, BYPASS_HEADER, generateBypass, type IssuedBypass } from "@/lib/maintenance/bypass";
import { __resetMaintenanceStateForTest } from "@/lib/maintenance/state";

let issued: IssuedBypass;
let enabled = true;
let entries: IssuedBypass["entry"][] = [];

beforeEach(() => {
  issued = generateBypass(new Date());
  enabled = true;
  entries = [issued.entry];
  vi.stubEnv("MAINTENANCE_STATE_BUCKET", "b");
  vi.spyOn(console, "log").mockImplementation(() => {});
  __resetMaintenanceStateForTest(async () => JSON.stringify({ version: 1, enabled, bypass: entries, windows: [] }));
});
afterEach(() => {
  __resetMaintenanceStateForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Options = {
  method?: string;
  value?: string | null;
  login?: boolean;
  headers?: Record<string, string>;
};
function call(path: string, { method = "GET", value = issued.value, login = true, headers = {} }: Options = {}) {
  const cookie = [login ? "ats_session=x" : "", value ? `${BYPASS_COOKIE}=${value}` : ""].filter(Boolean).join("; ");
  return proxy(new NextRequest(`http://localhost${path}`, { method, headers: { ...(cookie && { cookie }), ...headers } }));
}

/** 後ろの画面に届くヘッダーのうち、通した印の値（届かなければ null） */
function mark(res: Response): string | null {
  const names = res.headers.get("x-middleware-override-headers");
  expect(names, "ヘッダーを差し替える指示がある").not.toBeNull();
  return names!.split(",").includes(BYPASS_HEADER) ? res.headers.get(`x-middleware-request-${BYPASS_HEADER}`) : null;
}
const passed = (res: Response) => res.headers.get("x-middleware-next") === "1";

const STAFF = [
  "/", "/login", "/analytics", "/applicants", "/applicants/abc", "/interviews", "/jobs", "/jobs/1", "/line-send",
  "/masters/tags", "/selections", "/users", "/api/auth/session", "/api/files/applicants/a/resume",
  "/api/files/exports/a", "/api/export/applicants", "/api/export/offers", "/api/qr/a/image",
];
const CLOSED = [
  "/line", "/line/mypage", "/line/register", "/line/survey", "/api/qr/a", "/api/mypage/me", "/api/mypage/documents",
  "/api/survey/a", "/api/survey/a/respond", "/api/line/register", "/api/webhooks/line",
  "/unknown", "/applicantsx", "/maintenance", "/maintenance/bypass/", "/file.svg",
  "/_next/image", "/%61pplicants", "/api/qr/a/image/x", "/api/filesx",
];

describe("確認用の通し: 通せる範囲", () => {
  it.each(STAFF)("%s は通り、印（発行 ID）が付く。通しがなければ 503", async (p) => {
    for (const method of ["GET", "POST"]) {
      const res = await call(p, { method });
      expect(res.status, method).toBe(200);
      expect(passed(res), method).toBe(true);
      expect(mark(res), method).toBe(issued.entry.id);
      expect((await call(p, { method, value: null })).status, method).toBe(503);
    }
  });

  it.each(CLOSED)("%s は通しがあっても 503", async (p) => {
    for (const method of ["GET", "POST"]) {
      expect((await call(p, { method })).status, method).toBe(503);
    }
  });

  it.each(["/api/jobs/worker", "/api/jobs/sweep"])("%s は通しに関係なく、POST だけ中の経路に任せる（GET は 503）", async (p) => {
    expect(passed(await call(p, { method: "POST" }))).toBe(true);
    expect((await call(p, { method: "GET" })).status).toBe(503);
  });

  it("画面への Server Action の呼び出しは通る", async () => {
    const res = await call("/applicants", { method: "POST", headers: { "next-action": "a".repeat(40) } });
    expect(passed(res)).toBe(true);
  });

  it.each([
    ["GET", "/api/maintenance"],
    ["GET", "/maintenance/bypass"],
    ["POST", "/maintenance/bypass"],
    ["DELETE", "/api/auth/session"],
  ])("素通しの %s %s への Server Action の呼び出しは、通しがあってもなくても閉じる", async (method, p) => {
    for (const value of [issued.value, null]) {
      const res = await call(p, { method, value, headers: { "next-action": "a".repeat(40) } });
      // DELETE /api/auth/session は通しで通せるパスでもある（通しの人の呼び出しは通る）
      const expected = value && p === "/api/auth/session" ? 200 : 503;
      expect(res.status, value ? "通しあり" : "通しなし").toBe(expected);
    }
  });
});

describe("確認用の通し: 通れない値", () => {
  async function expectClosed(value: string) {
    expect((await call("/applicants", { value })).status).toBe(503);
  }
  it("誤った値", async () => expectClosed(generateBypass(new Date()).value));
  it("ハッシュそのもの", async () => expectClosed(issued.entry.hash));
  it("1 文字欠け・余分", async () => {
    await expectClosed(issued.value.slice(0, -1));
    await expectClosed(`${issued.value}a`);
  });
  it("期限切れ（期限ちょうどを含む）", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.parse(issued.entry.expiresAt) - 1));
    expect((await call("/applicants")).status).toBe(200);
    vi.setSystemTime(new Date(issued.entry.expiresAt));
    await expectClosed(issued.value);
    vi.useRealTimers();
  });
  it("取り消した後", async () => {
    entries = [];
    await expectClosed(issued.value);
  });
  it("印のヘッダーを外から付けても通らない（値が無い・誤り）", async () => {
    for (const value of [null, generateBypass(new Date()).value]) {
      const res = await call("/applicants", { value, headers: { [BYPASS_HEADER]: issued.entry.id } });
      expect(res.status).toBe(503);
    }
  });
});

describe("確認用の通し: 印のヘッダーの偽装は常に消す", () => {
  const forged = { [BYPASS_HEADER]: "forged", "X-ATS-Maintenance-Bypass": "forged2" };

  it.each(["/applicants", "/login", "/line/mypage", "/api/maintenance", "/api/mypage/me"])(
    "切のときの %s に印は届かない（Cookie があっても）",
    async (p) => {
      enabled = false;
      for (const value of [issued.value, null]) expect(mark(await call(p, { value, headers: forged }))).toBeNull();
    }
  );

  it("機能が無効（バケット未設定）でも消す", async () => {
    vi.stubEnv("MAINTENANCE_STATE_BUCKET", "");
    __resetMaintenanceStateForTest();
    expect(mark(await call("/applicants", { headers: forged }))).toBeNull();
  });

  it("入で素通しの経路にも届かない。通しの人の印は本物の発行 ID に置き換わる", async () => {
    expect(mark(await call("/api/maintenance", { value: null, headers: forged }))).toBeNull();
    expect(mark(await call("/applicants", { headers: forged }))).toBe(issued.entry.id);
  });
});

describe("確認用の通し: ログインの確認は通常どおり", () => {
  it.each(["/", "/applicants", "/line-send"])("ログインしていなければ %s は /login へ", async (p) => {
    const res = await call(p, { login: false });
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(`http://localhost/login?next=${encodeURIComponent(p)}`);
  });

  it("/login はログインなしで通り、印が付く", async () => {
    expect(mark(await call("/login", { login: false }))).toBe(issued.entry.id);
  });

  it("通しの入口は、切のときもログインの確認を受けない", async () => {
    enabled = false;
    expect(passed(await call("/maintenance/bypass", { login: false, value: null }))).toBe(true);
  });

  it("通しがあっても本文の上限は効く", async () => {
    const res = await call("/maintenance/bypass", { method: "POST", headers: { "content-length": String(1024 * 1024 + 1) } });
    expect(res.status).toBe(413);
  });
});
