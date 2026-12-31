import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bodySizeAllowed, classifyMaintenanceRequest, type RouteRequest } from "./routing";

const req = (method: string, pathname: string, extra: Partial<RouteRequest> = {}): RouteRequest => ({
  method,
  pathname,
  accept: null,
  isServerAction: false,
  ...extra,
});

describe("メンテナンス中の振り分け（ADR-0004 の 2 節の表）", () => {
  it.each([
    ["GET", "/api/maintenance"],
    ["HEAD", "/api/maintenance"],
    ["DELETE", "/api/auth/session"],
    ["GET", "/maintenance/bypass"],
    ["POST", "/maintenance/bypass"],
    ["POST", "/api/jobs/worker"],
    ["POST", "/api/jobs/sweep"],
    ["GET", "/api/line-images/0b6f1c1e-1d2e-4c3b-9a8f-123456789abc.jpg"],
  ])("%s %s は中の Route Handler に任せる", (method, pathname) => {
    expect(classifyMaintenanceRequest(req(method, pathname))).toEqual({ type: "pass" });
  });

  it.each([
    ["POST", "/api/maintenance"],
    ["GET", "/api/webhooks/line"],
    ["POST", "/api/auth/session"],
    ["GET", "/api/jobs/worker"],
    ["GET", "/api/maintenance/"],
    ["GET", "/api/%6daintenance"],
    ["GET", "/api/line-images/../files/x"],
    ["GET", "/api/line-images/not-a-uuid.jpg"],
    ["POST", "/api/line-images/0b6f1c1e-1d2e-4c3b-9a8f-123456789abc.jpg"],
  ])("表と違う %s %s は閉じる", (method, pathname) => {
    expect(classifyMaintenanceRequest(req(method, pathname)).type).not.toBe("pass");
  });

  it("LINE の Webhook は、中の扱い（PR 5）が入るまで 503 の JSON（DB に届かない）", () => {
    expect(classifyMaintenanceRequest(req("POST", "/api/webhooks/line"))).toEqual({ type: "json" });
  });

  it.each(["/api/jobs/worker", "/api/jobs/sweep"])("%s への Server Action の呼び出しと GET は閉じる", (p) => {
    expect(classifyMaintenanceRequest(req("POST", p, { isServerAction: true }))).toEqual({ type: "json" });
    expect(classifyMaintenanceRequest(req("GET", p)).type).not.toBe("pass");
  });

  it("素通しの経路への Server Action の呼び出しは閉じる", () => {
    expect(classifyMaintenanceRequest(req("DELETE", "/api/auth/session", { isServerAction: true }))).toEqual({
      type: "json",
    });
  });

  it.each(["/_next/static/chunks/a.js", "/favicon.ico"])("静的ファイル %s は GET だけ通す", (p) => {
    expect(classifyMaintenanceRequest(req("GET", p))).toEqual({ type: "static" });
    expect(classifyMaintenanceRequest(req("POST", p)).type).not.toBe("static");
  });

  it.each(["/line", "/line/mypage", "/line/register", "/line/survey"])("%s は応募者向けの HTML", (p) => {
    expect(classifyMaintenanceRequest(req("GET", p))).toEqual({ type: "html", page: "applicant-line" });
  });

  it("QR の転送先は LINE の案内のない応募者向けの HTML、QR の画像は JSON", () => {
    expect(classifyMaintenanceRequest(req("GET", "/api/qr/abc"))).toEqual({ type: "html", page: "applicant-qr" });
    expect(classifyMaintenanceRequest(req("GET", "/api/qr/abc/image"))).toEqual({ type: "json" });
  });

  it.each(["/api/mypage/me", "/api/survey/abc", "/api/survey/abc/respond", "/api/line/register"])(
    "応募者の API %s は JSON（画面の移動でも）",
    (p) => {
      expect(classifyMaintenanceRequest(req("POST", p, { accept: "text/html" }))).toEqual({ type: "json" });
    }
  );

  it("その他の API は、画面の移動なら「実行されていません」の HTML、ほかは JSON", () => {
    expect(classifyMaintenanceRequest(req("POST", "/api/export/applicants", { accept: "text/html,*/*" }))).toEqual({
      type: "html",
      page: "staff-not-executed",
    });
    expect(classifyMaintenanceRequest(req("GET", "/api/files/applicants/x/resume"))).toEqual({ type: "json" });
  });

  it.each(["/", "/login", "/applicants", "/line-send", "/lineup", "/maintenance/bypass/", "/unknown"])(
    "%s はスタッフ向けの HTML",
    (p) => {
      expect(classifyMaintenanceRequest(req("GET", p))).toEqual({ type: "html", page: "staff" });
    }
  );

  it("スタッフの画面への送信（Server Action・JavaScript なしのフォーム）は「実行されていません」の HTML", () => {
    expect(classifyMaintenanceRequest(req("POST", "/applicants", { isServerAction: true }))).toEqual({
      type: "html",
      page: "staff-not-executed",
    });
    expect(classifyMaintenanceRequest(req("POST", "/applicants", { accept: "text/html" }))).toEqual({
      type: "html",
      page: "staff-not-executed",
    });
  });
});

/** app/ の下の全 route.ts を列挙し、分類に漏れがないこと（新しい経路も自動で閉じる側に入る） */
function listRoutes(dir: string, base = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      // (app) のようなグループは URL に出ない
      const seg = /^\(.*\)$/.test(name) ? "" : `/${name}`;
      out.push(...listRoutes(full, base + seg));
    } else if (name === "route.ts" || name === "page.tsx") {
      out.push(`${name === "route.ts" ? "route" : "page"}:${base || "/"}`);
    }
  }
  return out;
}

describe("全経路の分類", () => {
  const appDir = path.join(__dirname, "../../app");
  const routes = listRoutes(appDir).sort();
  const sample = (p: string) => p.replace(/\[[^\]]+\]/g, "x");

  // メンテナンス中に GET で開いたときの期待（表にないものはこのテストが落ちて、分類を決め直すことになる）
  const expected: Record<string, string> = {
    "route:/api/auth/session": "json",
    "route:/api/export/applicants": "json",
    "route:/api/export/offers": "json",
    "route:/api/files/applicants/x/x": "json",
    "route:/api/files/exports/x": "json",
    "route:/api/files/line-messages/x": "json",
    "route:/api/files/rich-menus/x": "json",
    "route:/api/jobs/sweep": "json",
    "route:/api/jobs/worker": "json",
    "route:/api/line-images/x": "json",
    "route:/api/line/register": "json",
    "route:/api/maintenance": "pass",
    "route:/api/mypage/documents": "json",
    "route:/api/mypage/me": "json",
    "route:/api/mypage/profile": "json",
    "route:/api/qr/x": "html:applicant-qr",
    "route:/api/qr/x/image": "json",
    "route:/api/survey/x": "json",
    "route:/api/survey/x/respond": "json",
    "route:/api/webhooks/line": "json",
    "route:/maintenance/bypass": "pass",
    "page:/line/mypage": "html:applicant-line",
    "page:/line/register": "html:applicant-line",
    "page:/line/survey": "html:applicant-line",
  };

  it.each(routes)("%s の分類", (r) => {
    const [kind, p] = r.split(":");
    const result = classifyMaintenanceRequest(req("GET", sample(p)));
    const label = result.type === "html" ? `html:${result.page}` : result.type;
    const want = expected[`${kind}:${sample(p)}`] ?? (kind === "page" ? "html:staff" : undefined);
    expect(want, `${r} の期待をこのテストに足してください`).toBeDefined();
    expect(label).toBe(want);
  });
});

describe("本文の大きさ", () => {
  it("ファイルを受け付ける経路は 12 MB まで、ほかは 1 MB まで", () => {
    expect(bodySizeAllowed("/applicants/abc", String(10 * 1024 * 1024 + 5000), false)).toBe(true);
    expect(bodySizeAllowed("/applicants/abc", String(12 * 1024 * 1024 + 1), false)).toBe(false);
    expect(bodySizeAllowed("/api/mypage/documents", String(5 * 1024 * 1024 + 5000), false)).toBe(true);
    expect(bodySizeAllowed("/login", String(1024 * 1024 + 1), false)).toBe(false);
    expect(bodySizeAllowed("/api/webhooks/line", String(2 * 1024 * 1024), false)).toBe(false);
    expect(bodySizeAllowed("/applicants", String(2 * 1024 * 1024), false)).toBe(false);
    expect(bodySizeAllowed("/applicants/abc/x", String(2 * 1024 * 1024), false)).toBe(false);
  });
  it("長さの分からない本文は、ファイルを受け付ける経路だけ", () => {
    expect(bodySizeAllowed("/login", null, true)).toBe(false);
    expect(bodySizeAllowed("/applicants/abc", null, true)).toBe(true);
    expect(bodySizeAllowed("/login", null, false)).toBe(true);
    expect(bodySizeAllowed("/login", "abc", false)).toBe(false);
  });
});
