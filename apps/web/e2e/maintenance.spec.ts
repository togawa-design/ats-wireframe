import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { getStorage } from "firebase-admin/storage";
import { E2E_DATABASE_URL } from "./database-url";
import { E2E_MAINTENANCE_BUCKET, maintenanceCli, stateFile, writeRawState } from "./maintenance-state";

// メンテナンスモード（ADR-0004 の PR 1）。入にするとほかのテストが落ちるので、最後に単独で 1 本ずつ流す（project: maintenance）。
// 切り替えは本物のコマンドで Storage エミュレーターに書く。DB と Auth に触れないことは、
// 「接続を数えて切る」だけの待ち受けを DB と Auth の接続先にした、もう 1 つのサーバーで確かめる。

test.describe.configure({ mode: "serial" });

const cwd = path.join(__dirname, "..");
const MB = 1024 * 1024;
const run = `${Date.now()}`;
const anonymousState = { cookies: [], origins: [] };

/** 接続されたら数えて切る。DB・Auth の代わり（= 届かない状態） */
async function tripwire() {
  let count = 0;
  const server: Server = createServer((socket) => {
    count++;
    socket.destroy();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return { server, port, count: () => count };
}

const servers: ChildProcess[] = [];

async function startServer(port: number, env: Record<string, string>) {
  const child = spawn("npx", ["next", "start", "-p", String(port)], {
    cwd,
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      DATABASE_URL: E2E_DATABASE_URL,
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: "fujiarte-ats-e2e",
      FIREBASE_STORAGE_BUCKET: "fujiarte-ats-e2e.firebasestorage.app",
      LINE_CHANNEL_ACCESS_TOKEN: "",
      LINE_CHANNEL_SECRET: "",
      JOBS_QUEUE_MODE: "",
      PUBLIC_APP_ORIGIN: "",
      MAINTENANCE_STATE_CACHE_MS: "500",
      ...env,
    },
  });
  servers.push(child);
  const url = `http://localhost:${port}`;
  await expect
    .poll(() => fetch(`${url}/api/maintenance`).then((r) => r.status).catch(() => 0), { timeout: 60_000 })
    .toBe(200);
  return url;
}

/** 切り替えがサーバーに届くまで待つ */
async function waitFor(request: APIRequestContext, maintenance: boolean, base = "") {
  await expect
    .poll(async () => (await (await request.get(`${base}/api/maintenance`)).json()).maintenance, { timeout: 15_000 })
    .toBe(maintenance);
}

async function turnOn(request: APIRequestContext) {
  maintenanceCli(["on"]);
  await waitFor(request, true);
}
async function turnOff(request: APIRequestContext) {
  maintenanceCli(["off"]);
  await waitFor(request, false);
}

test.afterAll(async () => {
  for (const s of servers) {
    if (s.pid) process.kill(-s.pid);
  }
  await writeRawState(JSON.stringify({ version: 1, enabled: false, bypass: [], windows: [] }));
});

async function createApplicant(page: Page, label: string) {
  const firstName = `${label}${run}`;
  await page.goto("/applicants");
  await page.getByLabel("姓").fill("E2E");
  await page.getByLabel("名").fill(firstName);
  await page.getByLabel("メールアドレス").fill(`mt-${randomUUID()}@example.com`);
  await page.getByRole("button", { name: "登録", exact: true }).click();
  const row = page.getByRole("row").filter({ hasText: `E2E ${firstName}` });
  await expect(row).toBeVisible();
  return { row, name: `E2E ${firstName}` };
}

function fileOf(size: number, head: number[]) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i + 4 <= size; i += 4096) buf.writeUInt32LE(i, i);
  Buffer.from(head).copy(buf);
  return buf;
}
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];

test("切のとき、ログインの確認は今までと同じ", async ({ playwright, baseURL }) => {
  const anonymous = await playwright.request.newContext({ baseURL, storageState: anonymousState });
  try {
    for (const p of ["/", "/applicants", "/line-send", "/analytics", "/masters/surveys"]) {
      const res = await anonymous.get(p, { maxRedirects: 0 });
      expect(res.status(), p).toBe(307);
      const location = new URL(res.headers()["location"], baseURL);
      expect(location.pathname + location.search, p).toBe(`/login?next=${encodeURIComponent(p)}`);
    }
    for (const p of ["/login", "/line/mypage", "/line/register", "/line/survey"]) {
      expect((await anonymous.get(p, { maxRedirects: 0 })).status(), p).toBe(200);
    }
    expect((await anonymous.get("/api/files/applicants/00000000-0000-4000-8000-000000000000/resume")).status()).toBe(401);
    expect((await (await anonymous.get("/api/maintenance")).json()).maintenance).toBe(false);
  } finally {
    await anonymous.dispose();
  }
});

test("切のとき、上限の大きさの書類（5 MB）と LINE の画像（10 MB）が切れずに届く", async ({ page, request }) => {
  test.setTimeout(120_000);
  const { row, name } = await createApplicant(page, "大容量");
  await row.getByRole("button", { name: "登録リンクを発行" }).click();
  const token = new URL((await row.locator("code").getAttribute("title"))!).searchParams.get("token");
  const auth = { Authorization: `Bearer e2e:Ue2emt${run}` };
  expect((await request.post("/api/line/register", { headers: auth, data: { token } })).ok()).toBeTruthy();
  await row.getByRole("link", { name }).click();
  await expect(page.getByRole("heading", { name })).toBeVisible();

  // スタッフの代理アップロード（Server Action）
  const pdf = fileOf(5 * MB, PDF);
  const esRow = page.getByTestId("document-row-resume");
  await esRow.locator('input[type="file"]').setInputFiles({ name: "es.pdf", mimeType: "application/pdf", buffer: pdf });
  await esRow.getByRole("button", { name: "アップロード" }).click();
  const link = page.getByRole("link", { name: "表示・ダウンロード" });
  await expect(link).toBeVisible({ timeout: 30_000 });
  const href = (await link.getAttribute("href"))!;
  expect(sha(await (await page.request.get(href)).body())).toBe(sha(pdf));

  // 応募者のマイページ（Route Handler）
  const pdf2 = fileOf(5 * MB, PDF);
  pdf2.writeUInt32LE(0xabcdef, 100);
  const uploaded = await request.post("/api/mypage/documents", {
    headers: auth,
    multipart: { kind: "resume", file: { name: "es.pdf", mimeType: "application/pdf", buffer: pdf2 } },
  });
  expect(uploaded.status()).toBe(200);
  expect(sha(await (await page.request.get(href)).body())).toBe(sha(pdf2));

  // LINE の画像。LINE のトークンが無いので送信は失敗するが、保存までは通る
  stateFile(); // Admin SDK の初期化
  const bucket = getStorage().bucket("fujiarte-ats-e2e.firebasestorage.app");
  const outbound = async () => (await bucket.getFiles({ prefix: "line-outbound/" }))[0].map((f) => f.name);
  const before = await outbound();
  const jpg = fileOf(10 * MB, JPEG);
  const fileInput = page.locator('input[type="file"][accept="image/jpeg"][name="file"]').last();
  await fileInput.setInputFiles({ name: "big.jpg", mimeType: "image/jpeg", buffer: jpg });
  await page.getByRole("button", { name: "送信" }).click();
  await expect(page.getByText("LINE_CHANNEL_ACCESS_TOKEN が設定されていません")).toBeVisible({ timeout: 30_000 });
  const added = (await outbound()).filter((n) => !before.includes(n));
  expect(added).toHaveLength(1);
  const served = await request.get(`/api/line-images/${added[0].split("/")[1]}`);
  expect(served.status()).toBe(200);
  const body = await served.body();
  expect(body.length).toBe(10 * MB);
  expect(sha(body)).toBe(sha(jpg));

  // 1 バイト超えは、切られずに届いて「大きすぎる」と返る
  await fileInput.setInputFiles({ name: "over.jpg", mimeType: "image/jpeg", buffer: fileOf(10 * MB + 1, JPEG) });
  await page.getByRole("button", { name: "送信" }).click();
  await expect(page.getByText("画像サイズは10MB以下にしてください")).toBeVisible({ timeout: 30_000 });
});

test("本文の上限: ファイルを受け付けない経路は 1 MB を超えると 413", async ({ request }) => {
  const big = Buffer.alloc(MB + 1, "a");
  for (const p of ["/api/auth/session", "/api/line/register", "/login", "/api/webhooks/line"]) {
    const res = await request.post(p, { data: big, headers: { "Content-Type": "application/octet-stream" } });
    expect(res.status(), p).toBe(413);
  }
  const res = await request.post("/api/mypage/documents", {
    data: Buffer.alloc(12 * MB + 1),
    headers: { "Content-Type": "application/octet-stream" },
  });
  expect(res.status()).toBe(413);
});

type Kind = "staff" | "applicant-line" | "applicant-qr" | "not-executed" | "json" | "action";
type Entry = [method: string, path: string, kind: Kind, headers?: Record<string, string>, data?: string];
const IMAGE = "0b6f1c1e-1d2e-4c3b-9a8f-123456789abc.jpg";

const CLOSED: Entry[] = [
  ["GET", "/", "staff"],
  ["GET", "/login", "staff"],
  ["GET", "/login/", "staff"],
  ["GET", "/applicants", "staff"],
  ["GET", "/applicants?q=1", "staff"],
  ["GET", "/applicants", "staff", { RSC: "1" }],
  ["GET", "/applicants.rsc", "staff"],
  ["GET", "/%61pplicants", "staff"],
  ["GET", "/line-send", "staff"],
  ["GET", "/unknown", "staff"],
  ["GET", "/maintenance", "staff"],
  ["PUT", "/maintenance/bypass", "not-executed"],
  ["GET", "/file.svg", "staff"],
  ["GET", "/_next/image?url=%2Ffile.svg&w=64&q=75", "staff"],
  ["GET", "/applicants", "staff", { "x-middleware-subrequest": "proxy:proxy:proxy:proxy:proxy" }],
  // 画面への送信（GET・HEAD 以外）は「直前の操作は実行されていません」（読み込み直しで二重に送らない）
  ["PUT", "/applicants", "not-executed"],
  ["DELETE", "/applicants", "not-executed"],
  // JavaScript からの Server Action は、画面が見分けられる目印の文（ADR-0004 の 6 節「実装で決めたこと」3）
  ["POST", "/applicants", "action", { "next-action": "0".repeat(40), "Content-Type": "text/plain" }, "[]"],
  ["POST", "/login", "action", { "next-action": "0".repeat(40), "Content-Type": "text/plain" }, "[]"],
  ["POST", "/applicants", "not-executed", { "Content-Type": "application/x-www-form-urlencoded" }, "$ACTION_ID_abc="],
  [
    "POST",
    "/applicants",
    "not-executed",
    { "Content-Type": "multipart/form-data; boundary=x" },
    '--x\r\nContent-Disposition: form-data; name="$ACTION_ID_abc"\r\n\r\n\r\n--x--\r\n',
  ],
  ["GET", "/line/mypage", "applicant-line"],
  ["GET", "/line/mypage/", "applicant-line"],
  ["GET", "/line/register?token=tok-e2e", "applicant-line"],
  ["GET", "/line/survey?surveyId=1", "applicant-line"],
  ["POST", "/line/register", "applicant-line", { "Content-Type": "application/x-www-form-urlencoded" }, "a=1"],
  ["GET", "/api/qr/abc", "applicant-qr"],
  ["GET", "/api/qr/abc/", "applicant-qr"],
  ["GET", "/api/mypage/me", "json"],
  ["POST", "/api/mypage/profile", "json"],
  ["POST", "/api/mypage/documents", "json"],
  ["GET", "/api/survey/abc", "json"],
  ["POST", "/api/survey/abc/respond", "json"],
  ["POST", "/api/line/register", "json", { accept: "text/html" }],
  ["GET", "/api/files/applicants/abc/resume", "json"],
  ["GET", "/api/files/exports/abc", "json"],
  ["GET", "/api/qr/abc/image", "json"],
  ["POST", "/api/export/offers", "json"],
  ["POST", "/api/export/applicants", "not-executed", { accept: "text/html,*/*" }],
  ["POST", "/api/auth/session", "json"],
  ["GET", "/api/auth/session", "json"],
  ["POST", "/api/maintenance", "json"],
  ["GET", "/api/%6daintenance", "json"],
  ["GET", "/api/webhooks/line", "json"],
  ["GET", "/api/jobs/worker", "json"],
  ["GET", "/api/jobs/sweep", "json"],
  ["GET", "/api/line-images/not-a-uuid.jpg", "json"],
  ["POST", `/api/line-images/${IMAGE}`, "json"],
  ["DELETE", "/api/auth/session", "action", { "next-action": "0".repeat(40) }],
];

test("DB と Auth に届かない状態で起動し、入なら全入口が表のとおりで、接続は 1 回もない", async ({ playwright }) => {
  test.setTimeout(180_000);
  const db = await tripwire();
  const auth = await tripwire();
  maintenanceCli(["info", "--service-name", "E2E<ATS>", "--contact-staff", "staff-contact", "--contact-applicant", "applicant-contact"]);
  maintenanceCli(["on"]);
  const base = await startServer(3102, {
    DATABASE_URL: `postgresql://x:y@127.0.0.1:${db.port}/x`,
    FIREBASE_AUTH_EMULATOR_HOST: `127.0.0.1:${auth.port}`,
    MAINTENANCE_STATE_BUCKET: E2E_MAINTENANCE_BUCKET,
  });
  const api = await playwright.request.newContext({
    baseURL: base,
    storageState: anonymousState,
    extraHTTPHeaders: { cookie: "ats_session=dummy" },
  });
  try {
    for (const [method, p, kind, headers = {}, data] of CLOSED) {
      const label = `${method} ${p} ${JSON.stringify(headers)}`;
      const res = await api.fetch(p, { method, headers: { cookie: "ats_session=dummy", ...headers }, data });
      expect(res.status(), label).toBe(503);
      expect(res.headers()["cache-control"], label).toBe("no-store");
      expect(res.headers()["x-robots-tag"], label).toBe("noindex");
      expect(Number(res.headers()["retry-after"]), label).toBeGreaterThan(0);
      const body = await res.text();
      if (kind === "action") {
        // Next.js が本文を例外の文にするのは、Content-Type がちょうど text/plain のときだけ
        expect(res.headers()["content-type"], label).toBe("text/plain");
        expect(body, label).toBe("ats-maintenance");
        continue;
      }
      if (kind === "json") {
        expect(res.headers()["content-type"], label).toContain("application/json");
        expect(JSON.parse(body).code, label).toBe("maintenance");
        continue;
      }
      expect(res.headers()["content-type"], label).toContain("text/html");
      expect(body, label).toContain("メンテナンス中です");
      expect(body, label).not.toContain("tok-e2e");
      const applicant = kind === "applicant-line" || kind === "applicant-qr";
      expect(body, label).toContain(applicant ? "applicant-contact" : "staff-contact");
      expect(body, label).not.toContain(applicant ? "staff-contact" : "applicant-contact");
      expect(body.includes("LINE のトーク"), label).toBe(kind === "applicant-line");
      expect(body.includes("直前の操作は実行されていません"), label).toBe(kind === "not-executed");
      expect(body, label).not.toContain("E2E<ATS>");
    }

    for (const p of ["/applicants", "/line/mypage", "/api/qr/abc", "/api/mypage/me"]) {
      const res = await api.head(p);
      expect(res.status(), p).toBe(503);
      expect((await res.body()).length, p).toBe(0);
    }

    // 素通し
    const status = await api.get("/api/maintenance");
    expect(status.status()).toBe(200);
    const statusText = await status.text();
    expect(JSON.parse(statusText)).toMatchObject({ maintenance: true, stateKnown: true, overdue: false, bypass: false });
    for (const secret of ["staff-contact", "applicant-contact", "E2E<ATS>"]) expect(statusText).not.toContain(secret);
    expect((await api.get("/api/maintenance/")).status()).toBe(200);
    expect((await api.head("/api/maintenance")).status()).toBe(200);
    const image = await api.get(`/api/line-images/${IMAGE}`);
    expect(image.status()).toBe(404);
    expect((await image.json()).error).toBe("見つかりません");
    expect((await api.get("/favicon.ico")).status()).toBe(200);
    // ワーカーと掃除役は中の経路に任せる。OIDC の設定がないサーバーでは、DB に触れずに 401
    for (const p of ["/api/jobs/worker", "/api/jobs/sweep"]) {
      const res = await api.post(p, { data: {} });
      expect(res.status(), p).toBe(401);
    }
    // LINE の Webhook も中の経路に任せる。署名が合わなければ、状態も DB も読まずに 401（ADR-0004 の 4 節）
    const webhook = await api.post("/api/webhooks/line", { data: { events: [] }, headers: { "x-line-signature": "x" } });
    expect(webhook.status()).toBe(401);
    // 確認用の通しの入口は通す。公開のオリジンが未設定のサーバーでは、Origin が何でも拒否する
    expect((await api.get("/maintenance/bypass")).status()).toBe(200);
    for (const origin of [base, "null"]) {
      const res = await api.post("/maintenance/bypass", { form: { key: "x".repeat(43) }, headers: { origin } });
      expect(res.status(), origin).toBe(403);
      expect(res.headers()["set-cookie"], origin).toBeUndefined();
    }
    const staticDir = path.join(cwd, ".next/static/chunks");
    const chunk = readdirSync(staticDir).find((f) => f.endsWith(".js"))!;
    expect((await api.get(`/_next/static/chunks/${chunk}`)).status()).toBe(200);

    // ログアウトは DB と Auth に触れず Cookie を消す
    const logout = await api.delete("/api/auth/session");
    expect(logout.status()).toBe(200);
    expect(logout.headers()["set-cookie"]).toMatch(/ats_session=;.*(Expires=Thu, 01 Jan 1970|Max-Age=0)/i);

    // 予算（kanshi の性能の決まり・ADR-0004）: 状態の入口 p95 200ms、メンテナンス中の画面 p95 300ms
    for (const [p, budget] of [["/api/maintenance", 200], ["/applicants", 300], ["/line/mypage", 300]] as const) {
      const times: number[] = [];
      for (let i = 0; i < 100; i++) {
        const started = performance.now();
        await (await api.get(p)).body();
        times.push(performance.now() - started);
      }
      times.sort((a, b) => a - b);
      console.log(`[maintenance] ${p} p95=${times[94].toFixed(1)}ms (予算 ${budget}ms)`);
      expect.soft(times[94], p).toBeLessThan(budget);
    }

    expect({ db: db.count(), auth: auth.count() }).toEqual({ db: 0, auth: 0 });

    // 直前の値: 壊れても消えても「入」のまま
    await writeRawState("{broken");
    await new Promise((r) => setTimeout(r, 1500));
    expect((await api.get("/applicants")).status()).toBe(503);
    await stateFile().delete();
    await new Promise((r) => setTimeout(r, 6000));
    expect((await api.get("/applicants")).status()).toBe(503);
    expect((await (await api.get("/api/maintenance")).json()).maintenance).toBe(true);
    expect({ db: db.count(), auth: auth.count() }).toEqual({ db: 0, auth: 0 });
  } finally {
    await writeRawState(JSON.stringify({ version: 1, enabled: false, bypass: [], windows: [] }));
    await api.dispose();
    db.server.close();
    auth.server.close();
  }
});

test("状態を一度も読めなければ画面は通常どおり。DB だけ止まったときは共通のエラー画面", async ({ browser }) => {
  test.setTimeout(120_000);
  const db = await tripwire();
  const base = await startServer(3103, {
    DATABASE_URL: `postgresql://x:y@127.0.0.1:${db.port}/x`,
    MAINTENANCE_STATE_BUCKET: "fujiarte-ats-e2e-maintenance-missing",
  });
  const context = await browser.newContext({ baseURL: base });
  try {
    const status = await (await context.request.get("/api/maintenance")).json();
    expect(status).toMatchObject({ maintenance: false, stateKnown: false });
    expect((await context.request.get("/line/mypage")).status()).toBe(200);
    expect((await context.request.get("/login")).status()).toBe(200);
    const anonymous = await browser.newContext({ baseURL: base, storageState: anonymousState });
    expect((await anonymous.request.get("/applicants", { maxRedirects: 0 })).status()).toBe(307);
    await anonymous.close();

    const page = await context.newPage();
    await page.goto("/applicants");
    await expect(page.getByRole("heading", { name: "画面を表示できませんでした" })).toBeVisible();
    await expect(page.getByRole("button", { name: "もう一度読み込む" })).toBeVisible();
    await expect(page.locator("body")).not.toContainText("postgresql");
    expect(db.count()).toBeGreaterThan(0);
  } finally {
    await context.close();
    db.server.close();
  }
});

test("開いていた画面からの送信（JavaScript あり・なし、CSV の書き出し）は実行されない", async ({
  page,
  request,
  browser,
  baseURL,
}) => {
  const noJs = await browser.newContext({ baseURL, javaScriptEnabled: false });
  const forms: { page: Page; marker: string }[] = [
    { page, marker: `送信JSあり${run}` },
    { page: await noJs.newPage(), marker: `送信JSなし${run}` },
  ];
  const analytics = await page.context().newPage();
  try {
    for (const f of forms) {
      await f.page.goto("/applicants");
      await f.page.getByLabel("姓").fill("E2E");
      await f.page.getByLabel("名").fill(f.marker);
      await f.page.getByLabel("メールアドレス").fill(`mt-${randomUUID()}@example.com`);
    }
    await analytics.goto("/analytics");
    await analytics.waitForLoadState("networkidle");
    await turnOn(request);

    for (const f of forms) {
      const responded = f.page.waitForResponse((r) => r.request().method() === "POST");
      await f.page.getByRole("button", { name: "登録", exact: true }).click();
      expect((await responded).status(), f.marker).toBe(503);
    }
    await expect(forms[1].page.getByRole("heading", { name: "メンテナンス中です" })).toBeVisible();

    await analytics.getByRole("button", { name: "全応募者を CSV で書き出す" }).click();
    await expect(analytics.getByRole("heading", { name: "メンテナンス中です" })).toBeVisible();
    await expect(analytics.getByText("直前の操作は実行されていません")).toBeVisible();
    await analytics.getByRole("link", { name: "前の画面に戻る" }).click();
    await expect.poll(() => new URL(analytics.url()).pathname).toBe("/analytics");

    await turnOff(request);
    await page.goto("/applicants");
    for (const f of forms) {
      await expect(page.getByRole("row").filter({ hasText: f.marker })).toHaveCount(0);
    }
  } finally {
    if (maintenanceCli(["status"]).includes('"enabled": true')) maintenanceCli(["off"]);
    await noJs.close();
    await analytics.close();
  }
});

test("メンテナンスの画面は 390px で横にはみ出さず、引数を残して読み込み直し、終了を知らせる", async ({
  page,
  request,
}) => {
  maintenanceCli(["info", "--service-name", "E2E", "--contact-applicant", "c".repeat(150)]);
  await turnOn(request);
  try {
    await page.setViewportSize({ width: 390, height: 700 });
    await page.goto("/line/register?token=keep-me#frag");
    await expect(page).toHaveTitle("メンテナンス中 | E2E");
    await expect(page.locator("h1")).toHaveText("メンテナンス中です");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    const button = page.getByRole("link", { name: "もう一度読み込む" });
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(48);
    const reloaded = page.waitForResponse((r) => r.url().includes("/line/register"));
    await button.click();
    expect((await reloaded).status()).toBe(503);
    expect(page.url()).toContain("?token=keep-me#frag");

    await turnOff(request);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(page.locator("h1")).toHaveText("利用を再開しました");
    await expect(page.getByRole("link", { name: "画面を開く" })).toBeVisible();
    await expect(page.locator("#m-detail")).toBeHidden();
    await expect(page.getByRole("status")).toHaveText("利用を再開しました");
    // 自動では移らない
    expect(page.url()).toContain("/line/register");
  } finally {
    if (maintenanceCli(["status"]).includes('"enabled": true')) maintenanceCli(["off"]);
  }
});

test("開いていた画面でメンテナンス中にログアウトすると、Cookie が消えてメンテナンスの画面になる", async ({
  page,
  request,
}) => {
  await page.goto("/applicants");
  await page.waitForLoadState("networkidle");
  await turnOn(request);
  try {
    const deleted = page.waitForResponse((r) => r.request().method() === "DELETE");
    await page.getByRole("button", { name: "ログアウト" }).click();
    expect((await deleted).status()).toBe(200);
    await expect(page.getByRole("heading", { name: "メンテナンス中です" })).toBeVisible();
    expect((await page.context().cookies()).filter((c) => c.name === "ats_session")).toHaveLength(0);
  } finally {
    await turnOff(request);
  }
});

test("切り替えのコマンドがエミュレーターに対して通る（schedule・on・extend・off・status）", async ({ request }) => {
  const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
  const status = () => JSON.parse(maintenanceCli(["status"]));
  maintenanceCli(["schedule", "--start", at(1), "--end", at(2)]);
  await expect.poll(async () => (await (await request.get("/api/maintenance")).json()).startAt).toBeTruthy();
  maintenanceCli(["cancel"]);
  maintenanceCli(["schedule", "--start", at(25), "--end", at(26)]);
  await new Promise((r) => setTimeout(r, 1500));
  expect((await (await request.get("/api/maintenance")).json()).startAt).toBeUndefined();
  maintenanceCli(["on", "--until", at(1)]);
  await waitFor(request, true);
  const until = at(3);
  maintenanceCli(["extend", "--until", until]);
  expect(status().endAt).toBe(until);
  maintenanceCli(["off"]);
  await waitFor(request, false);
  expect(status()).toMatchObject({ enabled: false, startAt: null, endAt: null });
  expect(status().windows.at(-1).endedAt).toBeTruthy();
  expect(() => maintenanceCli(["status"], "fujiarte-ats-e2e-maintenance-missing")).toThrow();
});
