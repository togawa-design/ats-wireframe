import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { test, expect, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./database-url";
import { E2E_STAFF_EMAIL } from "./global-setup";
import { E2E_MAINTENANCE_BUCKET, maintenanceCli, writeRawState } from "./maintenance-state";

// 確認用の通し（ADR-0004 の 3 節・画面の仕様 10 節）。入にするので maintenance の project で流す。
// 1 本の失敗がほかを止めないように、serial にしない（--workers=1 で順に流れる）。

const COOKIE = "__Host-ats_maintenance_bypass";
const HEADER = "x-ats-maintenance-bypass";
const BANNER = "確認用の表示";
const BASE = "http://localhost:3100";
const anonymousState = { cookies: [], origins: [] };
const OFF = JSON.stringify({ version: 1, enabled: false, bypass: [], windows: [] });

async function waitFor(request: APIRequestContext, maintenance: boolean) {
  await expect
    .poll(async () => (await (await request.get("/api/maintenance")).json()).maintenance, { timeout: 15_000 })
    .toBe(maintenance);
}

function issue() {
  const out = maintenanceCli(["bypass", "issue"]);
  return { id: /発行 ID: (\S+)/.exec(out)![1], value: /本人に渡す）: (\S+)/.exec(out)![1] };
}

/** 入口の画面を通さずに Cookie を置く（入口の画面は別のテストで確かめる） */
async function setBypass(context: BrowserContext, value: string) {
  await context.addCookies([
    { name: COOKIE, value, url: "https://localhost/", httpOnly: true, secure: true, sameSite: "Lax" },
  ]);
}
const bypassCookies = async (context: BrowserContext) => (await context.cookies()).filter((c) => c.name === COOKIE);

/**
 * 反映（最大 15 秒。E2E は短い）を待って、この値で通れるか（200）閉じるか（503）を確かめる。
 * Playwright の request は保存済みの Cookie を使うので、素の fetch で指定の Cookie だけを送る
 */
async function waitForStatus(value: string, status: number) {
  await expect
    .poll(async () => (await fetch(`${BASE}/login`, { headers: { cookie: `${COOKIE}=${value}` } })).status, { timeout: 15_000 })
    .toBe(status);
}

const banner = (page: Page) => page.getByRole("region", { name: BANNER });
const maintenanceHeading = (page: Page) => page.getByRole("heading", { name: "メンテナンス中です" });

test.beforeEach(async ({ request }) => {
  maintenanceCli(["on"]);
  await waitFor(request, true);
});
test.afterEach(async ({ request }) => {
  await writeRawState(OFF);
  await waitFor(request, false);
});

test("入口の画面に値を貼り付けて送ると、通って目印が出る", async ({ page }) => {
  const { value } = issue();
  await waitForStatus(value, 200);
  await page.goto("/applicants");
  await expect(maintenanceHeading(page)).toBeVisible();
  // 一般向けのメンテナンスの画面に、通るための入口は置かない
  await expect(page.locator('a[href*="bypass"], form[action*="bypass"]')).toHaveCount(0);

  await page.goto("/maintenance/bypass");
  await page.getByLabel("確認用の値").fill(value);
  const posted = page.waitForResponse((r) => r.request().method() === "POST");
  await page.getByRole("button", { name: "確認用に開く" }).click();
  const res = await posted;
  console.log(`[bypass] 入口の画面の POST: origin=${(await res.request().allHeaders())["origin"]} status=${res.status()}`);
  expect(res.status()).toBe(303);
  await expect(banner(page)).toBeVisible();
  expect(page.url()).not.toContain(value);
});

test("実ブラウザ: 入口に貼り付けて通り、やめる・ログアウトの後は Cookie が消える", async ({ page, context }) => {
  const { value } = issue();
  await waitForStatus(value, 200);
  const enter = async (key: string) => {
    await page.goto("/maintenance/bypass");
    await page.getByLabel("確認用の値").fill(key);
    await page.getByRole("button", { name: "確認用に開く" }).click();
  };

  // 誤った値は、同じ画面に日本語の案内
  await enter("x".repeat(43));
  await expect(page.getByRole("alert").filter({ hasText: "正しくないか、期限が切れています" })).toBeVisible();
  expect(await bypassCookies(context)).toHaveLength(0);

  await enter(value);
  await expect(banner(page)).toBeVisible();
  const [cookie] = await bypassCookies(context);
  expect(cookie).toMatchObject({ value, httpOnly: true, secure: true, sameSite: "Lax", path: "/" });
  await banner(page).getByRole("button", { name: "確認用の表示をやめる" }).click();
  await expect(maintenanceHeading(page)).toBeVisible();
  expect(await bypassCookies(context)).toHaveLength(0);
  await page.goto("/applicants");
  await expect(maintenanceHeading(page)).toBeVisible();

  await enter(value);
  await expect(banner(page)).toBeVisible();
  await page.goto("/applicants");
  await page.waitForLoadState("networkidle");
  const deleted = page.waitForResponse((r) => r.request().method() === "DELETE");
  await page.getByRole("button", { name: "ログアウト" }).click();
  expect((await deleted).status()).toBe(200);
  await expect.poll(async () => (await bypassCookies(context)).length).toBe(0);
  await page.goto("/login");
  await expect(maintenanceHeading(page)).toBeVisible();
});

test("入口の POST は公開のオリジンだけ。Cookie の属性と、誤った値の拒否", async ({ page, baseURL }) => {
  const { value } = issue();
  await waitForStatus(value, 200);
  const context = await page.context().browser()!.newContext({ baseURL, storageState: anonymousState });
  try {
    const send = (origin: string | null, key: string) =>
      context.request.post("/maintenance/bypass", {
        form: { key },
        headers: origin === null ? {} : { origin },
        maxRedirects: 0,
      });
    for (const origin of [null, "null", "http://evil.example.test", `${baseURL}.evil.test`]) {
      const res = await send(origin, value);
      expect(res.status(), String(origin)).toBe(403);
      expect(res.headers()["set-cookie"], String(origin)).toBeUndefined();
    }
    const wrong = await send(baseURL!, "x".repeat(43));
    expect(wrong.status()).toBe(403);
    expect(wrong.headers()["set-cookie"]).toBeUndefined();
    const big = await send(baseURL!, "a".repeat(5000));
    expect(big.status()).toBe(413);

    const ok = await send(baseURL!, value);
    expect(ok.status()).toBe(303);
    expect(new URL(ok.headers()["location"], baseURL).pathname).toBe("/");
    const cookie = ok.headers()["set-cookie"];
    expect(cookie).toContain(`${COOKIE}=${value}`);
    for (const attr of [/Secure/i, /HttpOnly/i, /SameSite=lax/i, /Path=\/(;|$)/i, /Expires=/i]) expect(cookie).toMatch(attr);
  } finally {
    await context.close();
  }
});

test("通っている人には、全部のスタッフの画面に目印と【確認用】。通っていない人には出ない", async ({ page, context, request }) => {
  test.setTimeout(120_000);
  const { value } = issue();
  await waitForStatus(value, 200);
  await setBypass(context, value);

  for (const p of [
    "/", "/analytics", "/applicants", "/interviews", "/jobs", "/line-send", "/selections", "/users",
    "/masters/tags", "/masters/surveys", "/masters/qrcodes", "/masters/media", "/masters/rich-menus",
    "/masters/schools", "/masters/audit-logs", "/masters/business-hours", "/masters/selection-flows", "/login",
  ]) {
    const res = await page.goto(p);
    expect(res!.status(), p).toBe(200);
    await expect(banner(page), p).toBeVisible();
    await expect(banner(page), p).toContainText("保存や送信は実際に反映されます");
    await expect.poll(() => page.title(), { message: p }).toMatch(/^【確認用】(?!【)/);
  }

  // 画面の中の移動でも残る
  await page.goto("/applicants");
  await page.getByRole("link", { name: "選考管理" }).click();
  await expect(page).toHaveURL(/\/selections/);
  await expect(banner(page)).toBeVisible();
  await expect.poll(() => page.title()).toMatch(/^【確認用】(?!【)/);

  // スクロールしても残る・390px で操作できる
  await page.setViewportSize({ width: 390, height: 700 });
  await page.locator("main").evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect(banner(page)).toBeInViewport();
  const button = banner(page).getByRole("button", { name: "確認用の表示をやめる" });
  await expect(button).toBeInViewport();
  expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  // 本文が 1 文字ずつ折り返すほど狭くならない・横にはみ出さない
  expect((await banner(page).locator("p").boundingBox())!.width).toBeGreaterThanOrEqual(250);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  // ログイン画面は、目印があっても画面の高さに収まる
  await page.goto("/login");
  await expect(banner(page)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(700);

  expect((await (await page.request.get("/api/maintenance")).json()).bypass).toBe(true);
  expect((await (await request.get("/api/maintenance", { headers: { cookie: "" } })).json()).bypass).toBe(false);

  // 通っていない人（切のときの通常の画面）には出ない
  await writeRawState(OFF);
  await waitFor(request, false);
  await context.clearCookies({ name: COOKIE });
  for (const p of ["/applicants", "/login"]) {
    await page.goto(p);
    await expect(banner(page), p).toHaveCount(0);
    expect(await page.title(), p).not.toContain("【確認用】");
  }
});

test("通っている人は保存の操作（Server Action）ができる", async ({ page, context }) => {
  const { value } = issue();
  await waitForStatus(value, 200);
  await setBypass(context, value);
  await page.goto("/applicants");
  const firstName = `通し${Date.now()}`;
  await page.getByLabel("姓").fill("E2E");
  await page.getByLabel("名").fill(firstName);
  await page.getByLabel("メールアドレス").fill(`bp-${randomUUID()}@example.com`);
  await page.getByRole("button", { name: "登録", exact: true }).click();
  await expect(page.getByRole("row").filter({ hasText: firstName })).toBeVisible();
  await expect(banner(page)).toBeVisible();
});

test("通しがあっても、応募者の入口・Webhook とジョブの GET・素通しの経路の Server Action は閉じたまま", async ({ page, context }) => {
  const { value } = issue();
  await waitForStatus(value, 200);
  await setBypass(context, value);
  for (const [method, p] of [
    ["GET", "/line/mypage"], ["GET", "/line/register?token=x"], ["GET", "/line/survey"], ["POST", "/line/register"],
    ["GET", "/api/qr/abc"], ["GET", "/api/mypage/me"], ["POST", "/api/mypage/profile"], ["POST", "/api/mypage/documents"],
    ["GET", "/api/survey/abc"], ["POST", "/api/survey/abc/respond"], ["POST", "/api/line/register"],
    ["GET", "/api/webhooks/line"], ["GET", "/api/jobs/worker"], ["GET", "/api/jobs/sweep"],
    ["GET", "/unknown"],
  ] as const) {
    const res = await page.request.fetch(p, { method });
    expect(res.status(), `${method} ${p}`).toBe(503);
  }
  // ワーカー・掃除役・LINE の Webhook の POST は、通しに関係なく中の経路が受ける（PR 4・5）。トークン・署名がないので 401
  for (const p of ["/api/jobs/worker", "/api/jobs/sweep", "/api/webhooks/line"]) {
    expect((await page.request.post(p, { data: {} })).status(), p).toBe(401);
  }
  for (const [method, p] of [["GET", "/api/maintenance"], ["GET", "/maintenance/bypass"], ["POST", "/maintenance/bypass"]] as const) {
    const res = await page.request.fetch(p, { method, headers: { "next-action": "0".repeat(40) } });
    expect(res.status(), `${method} ${p}`).toBe(503);
  }
});

test("通っても、ログインしていなければ /login へ。/login にも目印が出る", async ({ browser, baseURL }) => {
  const { value } = issue();
  await waitForStatus(value, 200);
  const context = await browser.newContext({ baseURL, storageState: anonymousState });
  try {
    await setBypass(context, value);
    const page = await context.newPage();
    await page.goto("/applicants");
    expect(new URL(page.url()).pathname).toBe("/login");
    expect(new URL(page.url()).searchParams.get("next")).toBe("/applicants");
    await expect(banner(page)).toBeVisible();
    await expect.poll(() => page.title()).toMatch(/^【確認用】/);
    // 中身の無効なログインの Cookie でも、権限の確認で止まる
    await context.addCookies([{ name: "ats_session", value: "forged", url: baseURL! }]);
    await page.goto("/applicants");
    await expect.poll(() => new URL(page.url()).pathname).toBe("/login");
    expect((await context.request.get("/api/files/applicants/00000000-0000-4000-8000-000000000000/resume")).status()).toBe(401);
  } finally {
    await context.close();
  }
});

test("印のヘッダーを外から付けても、入では通らず、切では目印が出ない", async ({ page, request }) => {
  const forged = { [HEADER]: "forged" };
  expect((await page.request.get("/applicants", { headers: forged })).status()).toBe(503);
  expect((await (await page.request.get("/api/maintenance", { headers: forged })).json()).bypass).toBe(false);
  await writeRawState(OFF);
  await waitFor(request, false);
  await page.setExtraHTTPHeaders(forged);
  for (const p of ["/applicants", "/login"]) {
    await page.goto(p);
    await expect(banner(page), p).toHaveCount(0);
    expect(await page.title(), p).not.toContain("【確認用】");
  }
  expect((await (await page.request.get("/api/maintenance", { headers: forged })).json()).bypass).toBe(false);
});

test("取り消し・期限切れ・off の後は通れない", async ({ page, context, request }) => {
  test.setTimeout(90_000);
  const a = issue();
  const b = issue();
  await waitForStatus(a.value, 200);
  await setBypass(context, a.value);
  await page.goto("/applicants");
  await expect(banner(page)).toBeVisible();

  maintenanceCli(["bypass", "revoke", a.id]);
  await waitForStatus(a.value, 503);
  await waitForStatus(b.value, 200);
  await page.reload();
  await expect(maintenanceHeading(page)).toBeVisible();

  const state = JSON.parse(maintenanceCli(["status"]));
  expect(JSON.stringify(state)).not.toContain(b.value);

  // 期限切れ
  const { createHash } = await import("node:crypto");
  const hash = createHash("sha256").update(b.value).digest("hex");
  await writeRawState(
    JSON.stringify({
      version: 1,
      enabled: true,
      bypass: [{ id: "expired", hash, expiresAt: new Date(Date.now() - 1000).toISOString() }],
      windows: [],
    })
  );
  await waitForStatus(b.value, 503);

  // off の後、もう一度入にしても使えない
  const c = issue();
  await waitForStatus(c.value, 200);
  maintenanceCli(["off"]);
  await waitFor(request, false);
  maintenanceCli(["on"]);
  await waitFor(request, true);
  await waitForStatus(c.value, 503);
});

for (const javaScriptEnabled of [true, false]) {
  test(`「確認用の表示をやめる」でメンテナンスの画面に戻る（JavaScript ${javaScriptEnabled ? "あり" : "なし"}）`, async ({
    browser,
    baseURL,
    storageState,
  }) => {
    const { value } = issue();
    await waitForStatus(value, 200);
    const context = await browser.newContext({ baseURL, storageState, javaScriptEnabled });
    try {
      await setBypass(context, value);
      const page = await context.newPage();
      await page.goto("/applicants");
      await banner(page).getByRole("button", { name: "確認用の表示をやめる" }).click();
      await expect(maintenanceHeading(page)).toBeVisible();
      expect(await bypassCookies(context)).toHaveLength(0);
    } finally {
      await context.close();
    }
  });
}

test("ログアウトで通しの Cookie も消える", async ({ page, context }) => {
  const { value } = issue();
  await waitForStatus(value, 200);
  await setBypass(context, value);
  await page.goto("/applicants");
  await page.waitForLoadState("networkidle");
  const deleted = page.waitForResponse((r) => r.request().method() === "DELETE");
  await page.getByRole("button", { name: "ログアウト" }).click();
  expect((await deleted).status()).toBe(200);
  await expect.poll(async () => (await context.cookies()).filter((c) => c.name === "ats_session").length).toBe(0);
  expect(await bypassCookies(context)).toHaveLength(0);
});

test("DB が止まって操作が失敗しても、目印は残る（画面の仕様 10 節）", async ({ browser, storageState }) => {
  test.setTimeout(120_000);
  const { value } = issue();
  await waitForStatus(value, 200);
  const db: Server = createServer((socket) => socket.destroy());
  await new Promise<void>((r) => db.listen(0, "127.0.0.1", r));
  const port = 3104;
  const server: ChildProcess = spawn("npx", ["next", "start", "-p", String(port)], {
    cwd: path.join(__dirname, ".."),
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      DATABASE_URL: `postgresql://x:y@127.0.0.1:${(db.address() as { port: number }).port}/x`,
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: "fujiarte-ats-e2e",
      FIREBASE_STORAGE_BUCKET: "fujiarte-ats-e2e.firebasestorage.app",
      LINE_CHANNEL_ACCESS_TOKEN: "",
      LINE_CHANNEL_SECRET: "",
      JOBS_QUEUE_MODE: "",
      MAINTENANCE_STATE_BUCKET: E2E_MAINTENANCE_BUCKET,
      MAINTENANCE_STATE_CACHE_MS: "500",
    },
  });
  const base = `http://localhost:${port}`;
  const context = await browser.newContext({ baseURL: base, storageState });
  try {
    await expect
      .poll(() => fetch(`${base}/api/maintenance`).then((r) => r.status).catch(() => 0), { timeout: 60_000 })
      .toBe(200);
    await setBypass(context, value);
    const page = await context.newPage();
    await page.goto("/applicants");
    await expect(page.getByRole("heading", { name: "画面を表示できませんでした" })).toBeVisible();
    await expect(banner(page)).toBeVisible();
  } finally {
    await context.close();
    if (server.pid) process.kill(-server.pid);
    db.close();
  }
});

test("ページのエラーは、レイアウトの内側に出て目印が残る（app/(app)/error.tsx）", async ({ page, context }) => {
  const { value } = issue();
  await waitForStatus(value, 200);
  await setBypass(context, value);
  // E2E の DB だけで、タグの表を一時的に読めなくする（レイアウトが読むスタッフの表は残る）
  const db = new Client({ connectionString: E2E_DATABASE_URL.split("?")[0] });
  await db.connect();
  try {
    await db.query('ALTER TABLE "Tag" RENAME TO "Tag_e2e_hidden"');
    try {
      await page.goto("/masters/tags");
      await expect(page.getByRole("heading", { name: "画面を表示できませんでした" })).toBeVisible();
      await expect(banner(page)).toHaveCount(1);
      await expect(banner(page)).toBeVisible();
      await expect(page.getByRole("button", { name: "ログアウト" })).toBeVisible();
      await expect.poll(() => page.title()).toMatch(/^【確認用】/);
    } finally {
      await db.query('ALTER TABLE "Tag_e2e_hidden" RENAME TO "Tag"');
    }
  } finally {
    await db.end();
  }
});

test("通しの人の進み具合の画面は、処理が止まっていて終了後に始まることを出し、読み直しを続ける", async ({ page, context }) => {
  const { value } = issue();
  await waitForStatus(value, 200);
  await setBypass(context, value);
  const notice = page.getByRole("status").filter({
    hasText: "メンテナンス中のため、処理は止まっています。メンテナンスの終了後に始まります（途中のものは続きから再開します）。",
  });
  const db = new Client({ connectionString: E2E_DATABASE_URL.split("?")[0] });
  await db.connect();
  // 始まらないまま順番待ちのジョブを直接置く（E2E の直接呼ぶ形は、ワーカーの経路の判定を通らないため）
  const id = randomUUID();
  try {
    await db.query(
      `INSERT INTO "BackgroundJob" (id, type, created_by, idempotency_key, scope, updated_at)
       SELECT $1, 'export_applicants', id, $2, '{"positionType": null}', now() FROM "Staff" WHERE email = $3`,
      [id, randomUUID(), E2E_STAFF_EMAIL]
    );
    await page.goto(`/jobs/${id}`);
    await expect(banner(page)).toBeVisible();
    await expect(notice).toBeVisible();
    await expect(page.getByText("メンテナンス中は処理を止めています")).toHaveCount(0);

    // 読み直しが続いていれば、状態が変わると画面に出る。終われば文は消える
    await db.query(`UPDATE "BackgroundJob" SET status = 'failed', pause_reason = 'stalled', finished_at = now() WHERE id = $1`, [id]);
    await expect(notice).toHaveCount(0, { timeout: 20_000 });
    await expect(page).toHaveURL(new RegExp(`/jobs/${id}$`));
  } finally {
    await db.query(`DELETE FROM "BackgroundJob" WHERE id = $1`, [id]);
    await db.end();
  }
});
