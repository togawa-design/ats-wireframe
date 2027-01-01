import { execSync, spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { readFileSync } from "node:fs";
import { test, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getStorage } from "firebase-admin/storage";
import { parse } from "csv-parse/sync";
import { E2E_DATABASE_URL } from "./database-url";

// 裏で作る書き出し（ADR-0003）。しきいは全部のテストにかけたくないので、playwright.config.ts は変えず、
// このファイルだけが「しきい 3 件」のサーバーをもう 1 つ起動する（webServer がビルドしたものを使う）。
// 応募者の削除がほかの書き出しに影響するので、ほかのテストが終わってから順に流す（after-all）。
// データはすべて架空。書き込み先は E2E 用の DB と Storage エミュレーターだけ。

test.describe.configure({ mode: "serial" });

const run = `${Date.now()}`;
const JOB_PORT = 3101;
const JOB_URL = `http://localhost:${JOB_PORT}`;
const cwd = path.join(__dirname, "..");

function runDb<T>(mode: string, extra: object = {}, runId = run): T {
  return JSON.parse(
    execSync("npx tsx --conditions=react-server e2e/export-jobs.db.ts", {
      cwd,
      env: { ...process.env, EXPORT_JOBS_DB: JSON.stringify({ run: runId, mode, ...extra }) },
      encoding: "utf8",
    })
  );
}

type State = {
  jobs: { id: string; type: string; status: string; total: number; path: string | null; params: object }[];
  audits: string[];
};
const stateOf = (key: string) => runDb<State>("ui-state", { key });

let server: ChildProcess | undefined;
let seeded: { emails: Record<string, string>; prefix: string };
let syncUrl: string;
const contexts = new Map<string, BrowserContext>();

async function loginAs(browser: Browser, key: string): Promise<BrowserContext> {
  const cached = contexts.get(key);
  if (cached) return cached;
  const app = getApps()[0] ?? initializeApp({ projectId: "fujiarte-ats-e2e" });
  const email = seeded.emails[key];
  const uid = email.split("@")[0];
  await getAuth(app).createUser({ uid, email, emailVerified: true });
  const exchanged = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: await getAuth(app).createCustomToken(uid), returnSecureToken: true }),
    }
  );
  const { idToken } = (await exchanged.json()) as { idToken: string };
  const context = await browser.newContext({ baseURL: JOB_URL, storageState: { cookies: [], origins: [] }, acceptDownloads: true });
  const res = await context.request.post("/api/auth/session", { data: { idToken } });
  expect(res.ok()).toBeTruthy();
  const [name, value] = res.headers()["set-cookie"].split(";")[0].split("=");
  // Cookie はポートを区別しないので、2 つのサーバーで同じものが使える
  await context.addCookies([{ name, value, domain: "localhost", path: "/" }]);
  contexts.set(key, context);
  return context;
}

test.beforeAll(async ({}, testInfo) => {
  if (!process.env.FIREBASE_STORAGE_EMULATOR_HOST) throw new Error("Storage エミュレーターが必要です");
  syncUrl = testInfo.project.use.baseURL!;
  seeded = runDb("ui-seed");
  server = spawn("npx", ["next", "start", "-p", String(JOB_PORT)], {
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
      EXPORT_BUCKET: "",
      EXPORT_JOB_THRESHOLD: "3",
    },
  });
  await expect
    .poll(async () => (await fetch(`${JOB_URL}/login`).catch(() => null))?.status, { timeout: 60_000 })
    .toBe(200);
});

test.afterAll(async () => {
  await Promise.all([...contexts.values()].map((c) => c.close()));
  // このテストが起動したサーバー（プロセスグループ）だけを止める
  if (server?.pid) process.kill(-server.pid);
  runDb("cleanup");
});

const APPLICANTS_BUTTON = "全応募者を CSV で書き出す";
const OFFERS_BUTTON = "内定者・承諾者を CSV で書き出す";
const records = (body: string) => parse(body, { bom: true, columns: true, record_delimiter: "\r\n" }) as Record<string, string>[];

async function exportFromScreen(page: Page, button: string, query = ""): Promise<string> {
  await page.goto(`/analytics${query}`);
  await page.waitForLoadState("networkidle");
  await page.getByRole("button", { name: button }).click();
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  return page.url().split("/").at(-1)!;
}

async function downloadFromScreen(page: Page): Promise<{ name: string; body: string }> {
  const link = page.getByRole("link", { name: "CSV をダウンロード" });
  // 画面は 4 秒ごとに自分で読み直す（読み込み直さずに待つ）
  await expect(link).toBeVisible({ timeout: 20_000 });
  const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
  return { name: download.suggestedFilename(), body: readFileSync(await download.path(), "utf8") };
}

const postForm = (context: BrowserContext, url: string, fields: Record<string, string> = {}, headers?: Record<string, string>) =>
  context.request.post(url, { form: { idempotency_key: crypto.randomUUID(), ...fields }, headers, maxRedirects: 0 });

const exists = async (filePath: string) =>
  (await getStorage(getApps()[0]).bucket("ats-exports-local").file(filePath).exists())[0];

test("しきいを超えると進み具合の画面に移り、できたら CSV をダウンロードできる。中身はその場の書き出しと同じ", async ({ browser }) => {
  const context = await loginAs(browser, "owner");
  const page = await context.newPage();
  const id = await exportFromScreen(page, APPLICANTS_BUTTON);
  await expect(page.getByRole("heading", { name: "全応募者の CSV" })).toBeVisible();

  const { name, body } = await downloadFromScreen(page);
  expect(name).toMatch(/^applicants_\d+\.csv$/);
  await expect(page.getByRole("main").getByRole("status").filter({ hasText: "件のファイルができました" })).toBeVisible();

  const sync = await postForm(context, `${syncUrl}/api/export/applicants`);
  expect(sync.status()).toBe(200);
  expect(body).toBe((await sync.body()).toString("utf8"));
  const rows = records(body);
  expect(rows.filter((r) => r["メールアドレス"].startsWith(seeded.prefix))).toHaveLength(12);
  expect(rows.find((r) => r["メールアドレス"] === `${seeded.prefix}a0000001@example.com`)!["名"]).toBe('\'=1+1,"行"');

  const state = stateOf("owner");
  expect(state.jobs).toEqual([expect.objectContaining({ id, status: "completed", total: rows.length, path: `exports/${id}.csv` })]);
  // ジョブの作成・ダウンロード・その場の書き出しがそれぞれ記録される
  expect(state.audits.sort()).toEqual(["download", "job", "sync"]);
  expect(await exists(`exports/${id}.csv`)).toBe(true);

  await page.goto("/jobs");
  const row = page.getByRole("row").filter({ hasText: "全応募者の CSV" });
  await expect(row).toContainText("完了");
  await expect(row).toContainText(rows.length.toLocaleString());
});

test("内定者の書き出しは、画面の集計期間を引き継いで裏で作る", async ({ browser }) => {
  const context = await loginAs(browser, "sogo");
  const page = await context.newPage();
  const id = await exportFromScreen(page, OFFERS_BUTTON, "?from=1997-01-01&to=1997-12-31");

  const { name, body } = await downloadFromScreen(page);
  expect(name).toMatch(/^offers_\d+\.csv$/);
  const emails = records(body).map((r) => r["メールアドレス"]).sort();
  // 総合職の担当者: 12 人のうち総合職（3 の倍数）と区分なし（3 で割って 2 余る）の 8 人
  expect(emails).toEqual([2, 3, 5, 6, 8, 9, 11, 12].map((i) => `${seeded.prefix}a${String(i).padStart(7, "0")}@example.com`));
  expect(stateOf("sogo").jobs).toEqual([
    expect.objectContaining({ id, type: "export_offers", params: { from: "1997-01-01", to: "1997-12-31" }, total: 8 }),
  ]);
});

test("他人の書き出しは、画面でもダウンロードでも開けず、存在しないものと同じに見える", async ({ browser }) => {
  const id = stateOf("owner").jobs[0].id;
  const context = await loginAs(browser, "other");
  const page = await context.newPage();
  for (const target of [id, "00000000-0000-4000-8000-000000000000"]) {
    await page.goto(`/jobs/${target}`);
    await expect(page.getByRole("heading", { name: "ページが見つかりません" })).toBeVisible();
    await expect(page.getByRole("link", { name: "CSV をダウンロード" })).toHaveCount(0);
    const res = await context.request.get(`/api/files/exports/${target}`, { maxRedirects: 0 });
    expect(res.status()).toBe(404);
    expect(await res.json()).toEqual({ error: "見つかりません" });
  }
  await page.goto("/jobs");
  await expect(page.getByText("まだありません。")).toBeVisible();

  // 未ログインはログインへ。別サイトからの要求は本人でも断る
  const anonymous = await browser.newContext({ baseURL: JOB_URL, storageState: { cookies: [], origins: [] } });
  const unauth = await anonymous.request.get(`/api/files/exports/${id}`, { maxRedirects: 0 });
  expect([unauth.status(), unauth.headers()["location"]]).toEqual([303, "/login"]);
  for (const url of ["/api/jobs/worker", "/api/jobs/sweep"]) {
    expect((await anonymous.request.post(url, { data: { jobId: id, seq: 0 } })).status(), url).toBe(401);
  }
  await anonymous.close();
  const owner = await loginAs(browser, "owner");
  expect((await owner.request.get(`/api/files/exports/${id}`, { headers: { "sec-fetch-site": "cross-site" } })).status()).toBe(403);
});

test("書き出しは POST だけで、同じ操作の ID で 2 回送ってもジョブは 1 つ", async ({ browser }) => {
  const context = await loginAs(browser, "other");
  expect((await context.request.get("/api/export/applicants")).status()).toBe(405);
  const key = crypto.randomUUID();
  const results = await Promise.all([1, 2, 3].map(() => postForm(context, "/api/export/applicants", { idempotency_key: key })));
  expect(results.map((r) => r.status())).toEqual([303, 303, 303]);
  expect(new Set(results.map((r) => r.headers()["location"])).size).toBe(1);
  // 同じ ID を別の種類に使い回したら、前のジョブに移さない
  const reused = await postForm(context, "/api/export/offers", { idempotency_key: key });
  expect(reused.headers()["location"]).toBe("/analytics?export_error=invalid");
  expect(stateOf("other").jobs).toHaveLength(1);
  expect(stateOf("other").audits).toEqual(["job"]);
});

test("分析の画面から続けて 2 種類を書き出して「戻る」をしても、それぞれのジョブになる", async ({ browser }) => {
  const context = await loginAs(browser, "other");
  const page = await context.newPage();
  const first = await exportFromScreen(page, APPLICANTS_BUTTON);
  await page.goBack();
  await expect(page).toHaveURL(/\/analytics/);
  await page.waitForLoadState("networkidle");
  await page.getByRole("button", { name: APPLICANTS_BUTTON }).click();
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  // 押し直しは新しい操作として扱う
  expect(page.url().split("/").at(-1)).not.toBe(first);
  await page.goBack();
  await page.waitForLoadState("networkidle");
  await page.getByRole("button", { name: OFFERS_BUTTON }).click();
  await expect(page.getByRole("heading", { name: "内定者・承諾者の CSV" })).toBeVisible();
});

test("回数の上限に達していると、分析の画面に理由が出る（裏で作る場合も、その場の場合も）", async ({ browser }) => {
  const context = await loginAs(browser, "limit");
  const page = await context.newPage();
  for (const origin of [JOB_URL, syncUrl]) {
    await page.goto(`${origin}/analytics?from=1997-01-01&to=1997-12-31`);
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: OFFERS_BUTTON }).click();
    await expect(page).toHaveURL(`${origin}/analytics?from=1997-01-01&to=1997-12-31&export_error=rate_limited`);
    await expect(page.getByRole("alert").filter({ hasText: "書き出しの回数の上限" })).toBeVisible();
  }
  expect(stateOf("limit").jobs).toEqual([]);
  expect(stateOf("limit").audits).toHaveLength(10);
});

test("しきい以下（既定 5 万件）は、画面からその場で CSV になり、ジョブを作らない", async ({ browser }) => {
  const context = await loginAs(browser, "owner");
  const page = await context.newPage();
  const before = stateOf("owner").jobs.length;
  await page.goto(`${syncUrl}/analytics`);
  await page.waitForLoadState("networkidle");
  const button = page.getByRole("button", { name: APPLICANTS_BUTTON });
  const [download] = await Promise.all([page.waitForEvent("download"), button.click()]);
  expect(download.suggestedFilename()).toMatch(/^applicants_\d+\.csv$/);
  expect(readFileSync(await download.path(), "utf8")).toContain(seeded.prefix);
  await expect(page).toHaveURL(`${syncUrl}/analytics`);
  // 少し待つと、もう一度押せる
  await expect(button.or(page.getByRole("button", { name: "書き出し中..." }))).toBeVisible();
  await expect(button).toBeEnabled({ timeout: 10_000 });
  expect(stateOf("owner").jobs).toHaveLength(before);
});

test("応募者を削除すると、作った書き出しのファイルは消え、ダウンロードできない", async ({ browser }) => {
  const context = await loginAs(browser, "owner");
  const id = stateOf("owner").jobs[0].id;
  const page = await context.newPage();
  await page.goto(`/jobs/${id}`);
  await expect(page.getByRole("link", { name: "CSV をダウンロード" })).toBeVisible();

  const applicants = await context.newPage();
  await applicants.goto(`/applicants?${new URLSearchParams({ q: "j12" })}`);
  await applicants.waitForLoadState("networkidle");
  const row = applicants.getByRole("row").filter({ has: applicants.getByRole("link", { name: "架空 j12", exact: true }) });
  applicants.once("dialog", (dialog) => dialog.accept());
  await row.getByRole("button", { name: "削除" }).click();
  await expect(row).toHaveCount(0);
  await expect.poll(() => exists(`exports/${id}.csv`)).toBe(false);

  // 開いたままだった画面のリンクからは、理由が出る
  await page.getByRole("link", { name: "CSV をダウンロード" }).click();
  await expect(page).toHaveURL(`${JOB_URL}/jobs/${id}?download_error=deleted`);
  await expect(page.getByRole("alert").filter({ hasText: "応募者の削除があった" })).toBeVisible();
  await expect(page.getByRole("link", { name: "CSV をダウンロード" })).toHaveCount(0);
  await page.goto("/jobs");
  await expect(page.getByRole("row").filter({ hasText: "全応募者の CSV" })).toContainText("ファイル削除済み");
});

test("占有と通し番号で、同時に何回動かしても 1 回しか作らない（実際の DB）", () => {
  const id = `${run}c`;
  try {
    const out = runDb<{ rounds: object[]; expired: string; held: string; writes: number }>("claim", {}, id);
    for (const round of out.rounds) {
      expect(round).toMatchObject({ writes: 1, late: ["skipped", "skipped"], status: "completed", next_seq: 1, lease: null });
      const { results } = round as { results: string[] };
      expect(results.filter((r) => r === "done")).toHaveLength(1);
      expect(results.every((r) => ["done", "busy", "skipped"].includes(r))).toBe(true);
    }
    expect([out.expired, out.held, out.writes]).toEqual(["done", "busy", 1]);
  } finally {
    runDb("cleanup", {}, id);
  }
});

test("同じ操作の ID で同時に作っても 1 つ。回数の制限は同時でも超えない（実際の DB）", () => {
  const id = `${run}k`;
  try {
    expect(runDb("samekey", {}, id)).toEqual({
      same: { ok: true, ids: 1, jobs: 1, audits: 1, enqueued: 1 },
      other: { ok: false, reason: "invalid" },
      many: { ok: 10, jobs: 10 },
    });
  } finally {
    runDb("cleanup", {}, id);
  }
});

test("掃除役は、止まったジョブだけを積み直し、上限と待ちすぎで失敗にし、期限切れと残ったファイルを消す（実際の DB）", () => {
  const id = `${run}w`;
  try {
    expect(runDb("sweeper", {}, id)).toEqual({
      // 2 つ同時に動かしても、積み直しは 1 回ずつ
      state: {
        // 順番待ちの積み直しは回数に数えない
        queued: { status: "queued", attempts: 0, enqueued: ["0-0"], file: false },
        expiredLease: { status: "running", attempts: 2, enqueued: ["3-2"], file: false },
        fresh: { status: "queued", attempts: 0, enqueued: [], file: false },
        leased: { status: "running", attempts: 0, enqueued: [], file: false },
        exhausted: { status: "failed", attempts: 4, enqueued: [], file: false },
        waitedTooLong: { status: "failed", attempts: 0, enqueued: [], file: false },
        expiredFile: { status: "completed", attempts: 0, enqueued: [], file: false },
        keptFile: { status: "completed", attempts: 0, enqueued: [], file: true },
        failedFile: { status: "failed", attempts: 0, enqueued: [], file: false },
      },
      resumed: 2,
      failed: 2,
      files: 1,
    });
  } finally {
    runDb("cleanup", {}, id);
  }
});

test("メンテナンスの後の掃除役は、回数を増やさず積み直し、停止の時間は 24 時間に数えない（実際の DB。250 件を超える場合も）", () => {
  const id = `${run}m`;
  try {
    const { maxSweepMs, sweeps, ...out } = runDb<{ maxSweepMs: number; sweeps: number; failed: number; state: object; bulk: object }>("maintenance", {}, id);
    expect(out).toEqual({
      state: {
        running: { status: "running", attempts: 4, enqueued: ["3-4-nonce"] },
        queuedRecent: { status: "queued", attempts: 0, enqueued: ["0-0-nonce"] },
        queued40h: { status: "queued", attempts: 0, enqueued: ["0-0-nonce"] },
        queued60h: { status: "failed", attempts: 0, enqueued: [] },
        afterEnd: { status: "running", attempts: 1, enqueued: [] },
        leased: { status: "running", attempts: 1, enqueued: [] },
        paused: { status: "paused", attempts: 2, enqueued: [] },
      },
      failed: 1,
      bulk: { n: 250, attempts: [4], status: ["running"], enqueuedPerJob: [1] },
    });
    console.log(`[maintenance sweep] ${sweeps} 回、最大 ${maxSweepMs}ms`);
    expect(sweeps).toBeGreaterThanOrEqual(3);
  } finally {
    runDb("cleanup", {}, id);
  }
});

test("作成中の応募者の削除は作り直し、完了後の削除は拒否の判定になる（実際の DB）", () => {
  const id = `${run}d`;
  try {
    expect(runDb("deletion", {}, id)).toEqual({
      once: { writes: 2, status: "completed", reason: null, path: true, pathKeptDuringRunning: true, file: true, invalidated: false },
      always: {
        writes: 3,
        status: "failed",
        reason: "applicant_deleted_during_export",
        path: false,
        pathKeptDuringRunning: true,
        file: false,
        invalidated: null,
      },
      completed: { before: false, afterDelete: true, path: null, file: false },
    });
  } finally {
    runDb("cleanup", {}, id);
  }
});
