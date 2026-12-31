import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { proxy } from "./proxy";
import { requiresStaffLogin } from "@/lib/maintenance/routing";
import { __resetMaintenanceStateForTest } from "@/lib/maintenance/state";

describe("ログインの確認の範囲（以前の matcher と同じ）", () => {
  it.each(["/", "/applicants", "/line-send", "/line-send/x", "/lineup", "/masters/surveys"])(
    "スタッフ用の %s は対象",
    (path) => {
      expect(requiresStaffLogin(path)).toBe(true);
    }
  );

  it.each([
    "/line",
    "/line/register",
    "/line/mypage",
    "/line/survey",
    "/login",
    "/api/files/x",
    "/_next/static/chunks/a.js",
    "/_next/image",
    "/favicon.ico",
  ])("公開の %s は対象外", (path) => {
    expect(requiresStaffLogin(path)).toBe(false);
  });
});

describe("proxy（メンテナンスの機能が無効のとき）", () => {
  beforeEach(() => {
    vi.stubEnv("MAINTENANCE_STATE_BUCKET", "");
    __resetMaintenanceStateForTest();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("セッション Cookie が無ければ、戻り先を付けて /login へ移す", async () => {
    const res = await proxy(new NextRequest("http://localhost/line-send"));
    expect(res.headers.get("location")).toBe("http://localhost/login?next=%2Fline-send");
  });

  it("Cookie があれば通す（中身の確認はページがする）", async () => {
    const res = await proxy(new NextRequest("http://localhost/line-send", { headers: { cookie: "ats_session=x" } }));
    expect(res.headers.get("location")).toBeNull();
  });
});

describe("proxy（メンテナンス中）", () => {
  const on = JSON.stringify({ version: 1, enabled: true, endAt: "2099-01-01T00:00:00Z", bypass: [], windows: [] });
  beforeEach(() => {
    vi.stubEnv("MAINTENANCE_STATE_BUCKET", "test-bucket");
    __resetMaintenanceStateForTest(async () => on);
  });
  afterEach(() => {
    __resetMaintenanceStateForTest();
    vi.unstubAllEnvs();
  });

  it("スタッフの画面は、ログインの確認より先に 503 のメンテナンスの画面", async () => {
    const res = await proxy(new NextRequest("http://localhost/applicants"));
    expect(res.status).toBe(503);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(res.headers.get("retry-after")).not.toBeNull();
    expect(await res.text()).toContain("メンテナンス中です");
  });

  it("状態の入口は通す", async () => {
    const res = await proxy(new NextRequest("http://localhost/api/maintenance"));
    expect(res.status).toBe(200);
  });

  it("応募者の API は 503 の JSON（code: maintenance）", async () => {
    const res = await proxy(new NextRequest("http://localhost/api/mypage/me"));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "maintenance" });
  });
});

// 以前の matcher（main の proxy.ts の config）。切のときのログインの確認の範囲が変わっていないことを比べる
const PREVIOUS_CONFIG = { matcher: ["/((?!login|line(?:/|$)|api|_next/static|_next/image|favicon.ico).*)"] };

describe("切のときのログインの確認は、以前の matcher と同じ範囲", () => {
  const paths = [
    "/", "/applicants", "/applicants/abc", "/analytics", "/interviews", "/jobs/1", "/selections", "/users",
    "/masters/media/1/import", "/line", "/line/", "/line/mypage", "/line-send", "/line-send/", "/lineup", "/liner",
    "/line%2Fmypage", "/LINE", "/login", "/login/x", "/loginx", "/api", "/api/x", "/apix", "/_next/static/a.js",
    "/_next/image", "/_next/data", "/favicon.ico", "/faviconXico", "/file.svg", "/maintenance/bypass/x", "/maintenance", "/%61pplicants",
    "/unknown",
  ];
  it.each(paths)("%s", (p) => {
    expect(requiresStaffLogin(p)).toBe(
      unstable_doesMiddlewareMatch({ config: PREVIOUS_CONFIG, url: `http://localhost${p}` })
    );
  });

  it("確認用の通しの入口（完全一致）だけは、ログインの前に使うので対象外にした", () => {
    expect(requiresStaffLogin("/maintenance/bypass")).toBe(false);
    expect(requiresStaffLogin("/maintenance/bypass/")).toBe(true);
    expect(requiresStaffLogin("/maintenance/bypassx")).toBe(true);
  });

  it("matcher を持たない（全パスに効く）", async () => {
    expect(await import("./proxy")).not.toHaveProperty("config");
  });
});

describe("proxy（状態の読み方と応答の境目）", () => {
  const json = (extra: object) => JSON.stringify({ version: 1, enabled: true, bypass: [], windows: [], ...extra });
  const request = (path: string, init?: ConstructorParameters<typeof NextRequest>[1]) =>
    proxy(new NextRequest(`http://localhost${path}`, init));

  beforeEach(() => {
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

  it("一度も読めなければ通常どおり（ログインへ移す・応募者の画面は通す）", async () => {
    __resetMaintenanceStateForTest(async () => {
      throw new Error("x");
    });
    expect((await request("/applicants")).status).toBe(307);
    expect((await request("/line/mypage")).status).toBe(200);
  });

  it.each([
    ["入", true, 503],
    ["切", false, 307],
  ])("読めなくなったら直前の値（%s）のまま", async (_, enabled, status) => {
    vi.useFakeTimers();
    let text = json({ enabled });
    __resetMaintenanceStateForTest(async () => text);
    expect((await request("/applicants")).status).toBe(status);
    text = "broken";
    vi.advanceTimersByTime(16_000);
    expect((await request("/applicants")).status).toBe(status);
  });

  it.each(["/", "/login", "/line/mypage", "/api/qr/x", "/api/export/offers"])(
    "HEAD %s は 503 で本文なし",
    async (p) => {
      __resetMaintenanceStateForTest(async () => json({}));
      const res = await request(p, { method: "HEAD" });
      expect(res.status).toBe(503);
      expect(await res.text()).toBe("");
    }
  );

  it.each(["PUT", "PATCH", "DELETE", "OPTIONS"])("%s の表にない呼び出しは 503", async (method) => {
    __resetMaintenanceStateForTest(async () => json({}));
    expect((await request("/api/jobs/sweep", { method })).status).toBe(503);
    expect((await request("/applicants", { method })).status).toBe(503);
  });

  it("終了予定が過ぎた・無いときは Retry-After を付けない", async () => {
    __resetMaintenanceStateForTest(async () => json({ endAt: "2020-01-01T00:00:00Z" }));
    const res = await request("/applicants");
    expect(res.headers.get("retry-after")).toBeNull();
    expect(await res.text()).toContain("予定より時間がかかっています");
  });

  it("スタッフと応募者で連絡先を取り違えず、URL の引数を画面に埋め込まない", async () => {
    __resetMaintenanceStateForTest(async () => json({ contacts: { staff: "staff-c", applicant: "applicant-c" } }));
    const staff = await (await request("/applicants?q=<script>zz</script>")).text();
    const applicant = await (await request("/line/register?token=tok-123")).text();
    expect(staff).toContain("staff-c");
    expect(staff).not.toContain("applicant-c");
    expect(staff).not.toContain("zz");
    expect(applicant).toContain("applicant-c");
    expect(applicant).not.toContain("staff-c");
    expect(applicant).not.toContain("tok-123");
  });

  it("フォーム形式の POST（JavaScript なしの Server Action）は 503", async () => {
    __resetMaintenanceStateForTest(async () => json({}));
    const body = new FormData();
    body.set("$ACTION_ID_abc", "");
    const res = await request("/applicants", { method: "POST", body, headers: { accept: "text/html" } });
    expect(res.status).toBe(503);
  });
});

describe("proxy の本文の大きさの確認（413）", () => {
  const post = (path: string, headers: Record<string, string>) =>
    proxy(new NextRequest(`http://localhost${path}`, { method: "POST", headers: { cookie: "ats_session=x", ...headers } }));
  const MB = 1024 * 1024;

  beforeEach(() => {
    vi.stubEnv("MAINTENANCE_STATE_BUCKET", "");
    __resetMaintenanceStateForTest();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["/applicants/abc", "/masters/rich-menus/abc", "/masters/media/abc/import", "/api/mypage/documents"])(
    "%s は 12MB まで。chunked も通す",
    async (p) => {
      expect((await post(p, { "content-length": String(12 * MB) })).status).toBe(200);
      expect((await post(p, { "content-length": String(12 * MB + 1) })).status).toBe(413);
      expect((await post(p, { "transfer-encoding": "chunked" })).status).toBe(200);
    }
  );

  it.each(["/login", "/applicants", "/line-send", "/api/auth/session", "/api/webhooks/line", "/api/mypage/documents/"])(
    "%s は 1MB まで。長さの分からない本文は 413",
    async (p) => {
      expect((await post(p, { "content-length": String(MB) })).status).toBe(200);
      const over = await post(p, { "content-length": String(MB + 1) });
      expect(over.status).toBe(413);
      expect(over.headers.get("cache-control")).toBe("no-store");
      expect((await post(p, { "transfer-encoding": "Chunked" })).status).toBe(413);
    }
  );
});
