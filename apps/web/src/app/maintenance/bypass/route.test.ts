import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BYPASS_COOKIE, generateBypass, type IssuedBypass } from "@/lib/maintenance/bypass";
import { __resetMaintenanceStateForTest } from "@/lib/maintenance/state";
import { GET, POST } from "./route";

const ORIGIN = "https://ats.example.test";

let issued: IssuedBypass;
let enabled = true;
let entries: IssuedBypass["entry"][] = [];
let logs: string[] = [];

beforeEach(() => {
  issued = generateBypass(new Date());
  enabled = true;
  entries = [issued.entry];
  logs = [];
  vi.stubEnv("MAINTENANCE_STATE_BUCKET", "b");
  vi.stubEnv("PUBLIC_APP_ORIGIN", ORIGIN);
  vi.spyOn(console, "log").mockImplementation((line) => void logs.push(String(line)));
  __resetMaintenanceStateForTest(async () => JSON.stringify({ version: 1, enabled, bypass: entries, windows: [] }));
});
afterEach(() => {
  __resetMaintenanceStateForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function post(body: string, headers: Record<string, string | null> = {}) {
  const h = new Headers({
    origin: ORIGIN,
    "content-type": "application/x-www-form-urlencoded",
    "content-length": String(Buffer.byteLength(body)),
  });
  for (const [k, v] of Object.entries(headers)) {
    if (v === null) h.delete(k);
    else h.set(k, v);
  }
  // Host は信用しないことを確かめるため、公開のオリジンと違う URL にする
  return POST(new Request("http://internal-host/maintenance/bypass", { method: "POST", headers: h, body }));
}
const key = (value: string) => `key=${encodeURIComponent(value)}`;
const setCookie = (res: Response) => res.headers.get("set-cookie");

/** 失敗は素の文字ではなく、入口の画面（日本語の案内とフォーム）で返す */
async function expectPage(res: Response, message: string) {
  expect(res.headers.get("content-type")).toContain("text/html");
  expect(res.headers.get("cache-control")).toBe("no-store");
  const html = await res.text();
  expect(html).toContain(message);
  expect(html).toContain('role="alert"');
  expect(html).toContain('action="/maintenance/bypass"');
}

describe("GET /maintenance/bypass", () => {
  it("メンテナンス中は貼り付ける画面（値は URL に付けず POST で送る・キャッシュと検索を止める）", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    const html = await res.text();
    expect(html).toContain('method="post" action="/maintenance/bypass"');
    expect(html).toContain('name="key"');
    expect(html).not.toContain(issued.value);
    expect(html).not.toContain(issued.entry.hash);
    // no-referrer を付けると、ブラウザのフォームの送信の Origin が null になり、必ず拒否になる
    expect(html).not.toContain("no-referrer");
    expect(res.headers.get("referrer-policy")).toBeNull();
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain("aria-invalid");
  });

  it("切のときは公開のオリジンのトップへ。オリジンが未設定なら 404", async () => {
    enabled = false;
    const res = await GET();
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`${ORIGIN}/`);
    vi.stubEnv("PUBLIC_APP_ORIGIN", "");
    expect((await GET()).status).toBe(404);
  });
});

describe("POST /maintenance/bypass", () => {
  it("正しい値なら 303 でトップへ。Cookie は __Host- の条件を満たし、期限は通しの期限まで", async () => {
    const res = await post(key(`  ${issued.value}\n`));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`${ORIGIN}/`);
    const cookie = setCookie(res)!;
    expect(cookie.startsWith(`${BYPASS_COOKIE}=${issued.value};`)).toBe(true);
    expect(cookie).toMatch(/;\s*Path=\/(;|$)/i);
    expect(cookie).toMatch(/;\s*Secure/i);
    expect(cookie).toMatch(/;\s*HttpOnly/i);
    expect(cookie).toMatch(/;\s*SameSite=lax/i);
    expect(cookie).not.toMatch(/Domain=/i);
    const expires = Date.parse(/Expires=([^;]+)/i.exec(cookie)![1]);
    expect(Math.abs(expires - Date.parse(issued.entry.expiresAt))).toBeLessThan(1000);
    const out = logs.join("\n");
    expect(out).toContain("maintenance.bypass_used");
    expect(out).toContain(issued.entry.id);
    expect(out).not.toContain(issued.value);
    expect(out).not.toContain(issued.entry.hash);
  });

  it.each([
    ["別のオリジン", "https://evil.example.test"],
    ["前方一致", `${ORIGIN}.evil.test`],
    ["http", "http://ats.example.test"],
    ["ポート違い", `${ORIGIN}:8443`],
    ["末尾の /", `${ORIGIN}/`],
    ["null", "null"],
    ["空", ""],
    ["ヘッダーなし", null],
  ])("Origin が %s なら 403。正しい値でも Cookie を置かない", async (_, origin) => {
    for (const body of [key(issued.value), "action=stop"]) {
      const res = await post(body, { origin });
      expect(res.status, body).toBe(403);
      expect(setCookie(res), body).toBeNull();
      await expectPage(res, "この画面からは受け付けられませんでした");
    }
    expect(logs.join("\n")).toContain("origin_mismatch");
    expect(logs.join("\n")).not.toContain(issued.value);
  });

  it("切のときの Origin の不一致は 403 のまま、失敗を記録しない（認証のない POST で記録を増やさせない）", async () => {
    enabled = false;
    const res = await post(key(issued.value), { origin: "https://evil.example.test" });
    expect(res.status).toBe(403);
    expect(setCookie(res)).toBeNull();
    expect(logs.join("\n")).not.toContain("auth.failed");
    expect(logs.join("\n")).not.toContain("origin_mismatch");
  });

  it.each(["", "  "])("PUBLIC_APP_ORIGIN が「%s」なら、Origin が何でも拒否する", async (configured) => {
    vi.stubEnv("PUBLIC_APP_ORIGIN", configured);
    for (const origin of [ORIGIN, "", "null", null, "http://internal-host"]) {
      expect((await post(key(issued.value), { origin })).status, String(origin)).toBe(403);
    }
  });

  it("PUBLIC_APP_ORIGIN の末尾の / は除いて比べる", async () => {
    vi.stubEnv("PUBLIC_APP_ORIGIN", `${ORIGIN}/`);
    expect((await post(key(issued.value))).status).toBe(303);
  });

  it("本文は 4096 バイトまで。超え・長さなし・0 は 413", async () => {
    const pad = (n: number) => `${key(issued.value)}&x=`.padEnd(n, "a");
    expect((await post(pad(4096))).status).toBe(303);
    const over = await post(pad(4097));
    expect(over.status).toBe(413);
    expect(setCookie(over)).toBeNull();
    await expectPage(over, "送る内容が大きすぎます");
    expect((await post(key(issued.value), { "content-length": null })).status).toBe(413);
    expect((await post("")).status).toBe(413);
    // 長さを偽っても、読んだ後に確かめる
    expect((await post(pad(5000), { "content-length": "10" })).status).toBe(413);
  });

  async function expectRejected(value: string) {
    const res = await post(key(value));
    expect(res.status).toBe(403);
    expect(setCookie(res)).toBeNull();
    const html = await res.text();
    expect(html).toContain("正しくないか、期限が切れています");
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain("<title>入力を確かめてください");
    if (value) expect(html).not.toContain(value);
    expect(logs.join("\n")).toContain("invalid_bypass");
    if (value) expect(logs.join("\n")).not.toContain(value);
  }

  it("誤った値は 403", async () => {
    await expectRejected(generateBypass(new Date()).value);
  });
  it("空の値は 403", async () => {
    await expectRejected("");
  });
  it("ハッシュを値として送っても 403", async () => {
    await expectRejected(issued.entry.hash);
  });
  it("期限切れは 403", async () => {
    entries = [{ ...issued.entry, expiresAt: new Date(Date.now() - 1000).toISOString() }];
    await expectRejected(issued.value);
  });
  it("取り消した後は 403", async () => {
    entries = [];
    await expectRejected(issued.value);
  });

  it("切（off）の後は Cookie を置かずトップへ", async () => {
    enabled = false;
    const res = await post(key(issued.value));
    expect(res.status).toBe(303);
    expect(setCookie(res)).toBeNull();
  });

  // ブラウザは、__Host- で始まる Cookie の Set-Cookie に Secure と Path=/ が無いと丸ごと捨てる（消す指示も同じ）
  it.each([true, false])("action=stop は Cookie を消す指示を、ブラウザが受け付ける形で返す（入=%s）", async (on) => {
    enabled = on;
    const res = await post("action=stop");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`${ORIGIN}/`);
    const cookie = setCookie(res)!;
    expect(cookie).toMatch(new RegExp(`^${BYPASS_COOKIE}=;`));
    expect(cookie).toMatch(/Expires=Thu, 01 Jan 1970|Max-Age=0/i);
    expect(cookie).toMatch(/;\s*Path=\/(;|$)/i);
    expect(cookie).toMatch(/;\s*Secure/i);
    expect(cookie).toMatch(/;\s*HttpOnly/i);
    expect(cookie).toMatch(/;\s*SameSite=lax/i);
  });
});
