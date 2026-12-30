import { execSync } from "node:child_process";
import path from "node:path";
import { test, expect, type Browser, type BrowserContext } from "@playwright/test";
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

// LINE の送信と CSV の書き出しの回数の制限。回数は担当者ごとに数えるので、専用の担当者を作り、
// 終わったら担当者・監査ログ・送信の記録を消す（ほかのテストの回数に影響しないように）。
// データはすべて架空。書き込み先は E2E 用の DB だけ。

const run = `${Date.now()}`;
const prefix = `e2e-safety-${run}-`;

function runDb<T>(runId: string, mode: string, extra: object = {}): T {
  return JSON.parse(
    execSync("npx tsx --conditions=react-server e2e/send-safety.db.ts", {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, SEND_SAFETY_DB: JSON.stringify({ run: runId, mode, ...extra }) },
      encoding: "utf8",
    })
  );
}

const uiState = (key: string) => runDb<{ exports: number; lineSends: number; broadcasts: number }>(run, "ui-state", { key });

async function login(browser: Browser, baseURL: string, email: string) {
  const app = getApps()[0] ?? initializeApp({ projectId: "fujiarte-ats-e2e" });
  const uid = email.split("@")[0];
  await getAuth(app).createUser({ uid, email, emailVerified: true });
  const customToken = await getAuth(app).createCustomToken(uid);
  const exchanged = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const { idToken } = (await exchanged.json()) as { idToken: string };
  const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
  const res = await context.request.post("/api/auth/session", { data: { idToken } });
  expect(res.ok()).toBeTruthy();
  const [name, value] = res.headers()["set-cookie"].split(";")[0].split("=");
  await context.addCookies([{ name, value, domain: new URL(baseURL).hostname, path: "/" }]);
  return context;
}

const contexts: BrowserContext[] = [];
async function loginAs(browser: Browser, baseURL: string, key: string, access: "both" | "sogo" = "both") {
  const { email } = runDb<{ email: string }>(run, "ui-staff", { key, access });
  const context = await login(browser, baseURL, email);
  contexts.push(context);
  return { context };
}

test.afterAll(async () => {
  await Promise.all(contexts.map((c) => c.close()));
  runDb(run, "cleanup");
});

test("回数の制限は、実際の DB で上限・時間の窓・同時の要求・ロールバックを守る", async () => {
  const id = `${run}r`;
  try {
    const out = runDb<Record<string, never>>(id, "rate") as never as {
      sequence: Record<string, boolean[]>;
      counts: Record<string, number>;
      targets: { export: boolean[]; line: boolean[] };
      surveyCounts: boolean;
      windows: Record<string, boolean>;
      concurrency: Record<string, { passed: number; refused: number; errors: string[] }>;
      concurrencyCounts: number[];
      isolation: boolean[];
      isolationConcurrent: boolean[];
      rollback: object;
      ips: string[];
      bigCounts: number[];
      log: object;
    };
    expect((out as unknown as { directResult: boolean[] }).directResult).toEqual([true, false]);
    expect((out as unknown as { broadcastAfterDirect: boolean }).broadcastAfterDirect).toBe(true);
    expect((out as unknown as { directConcurrent: object }).directConcurrent).toEqual({ passed: 3, refused: 5, errors: [] });
    const yes = (ok: number, ng: number) => [...Array(ok).fill(true), ...Array(ng).fill(false)];
    expect(out.sequence).toEqual({
      recruiterLine: yes(1, 2),
      adminLine: yes(3, 2),
      recruiterExport: yes(10, 2),
      adminExport: yes(10, 1),
    });
    // 断った分は記録しない
    expect(out.counts).toEqual({ recruiter: 11, admin: 13 });
    expect(out.targets).toEqual({ export: yes(1, 1), line: yes(1, 1) });
    expect(out.surveyCounts).toBe(false);
    expect(out.windows).toEqual({
      "line:inside": false,
      "line:edge": false,
      "line:outside": true,
      "export:inside": false,
      "export:edge": false,
      "export:outside": true,
    });
    expect(out.concurrency).toEqual({
      recruiterLine: { passed: 1, refused: 4, errors: [] },
      adminLine: { passed: 3, refused: 7, errors: [] },
      export: { passed: 2, refused: 3, errors: [] },
      many: { passed: 1, refused: 29, errors: [] },
    });
    expect(out.concurrencyCounts).toEqual([1, 3, 10, 1]);
    expect(out.isolation).toEqual([false, true]);
    expect(out.isolationConcurrent).toEqual([true, true]);
    expect(out.rollback).toEqual({ runThrew: true, auditThrew: true, broadcasts: 0, audits: 0, after: true });
    expect(out.ips).toEqual(["2001:db8::1", "unknown", "unknown", "unknown"]);
    expect(out.bigCounts).toEqual([40_000, 40_000]);
    expect(out.log).toEqual({ reasons: ["export", "line_broadcast", "line_direct"], severity: ["WARNING"], rawStaffId: false });
  } finally {
    runDb(id, "cleanup");
  }
});

test("送信履歴の開封数は以前の数え方と一致し、限られた人には自分の分だけが出る", async () => {
  const id = `${run}h`;
  try {
    const out = runDb<{
      old: [string, number][];
      current: [string, number][];
      opened: Record<string, number>;
      visible: Record<string, string[]>;
      foreign: Record<string, number>;
      duplicateRejected: boolean;
    }>(id, "history");
    expect(out.duplicateRejected).toBe(true);
    expect(out.current).toEqual(out.old);
    // b2 は以前、同じ人への 2 通を 2 と数えていた。1 回の一斉送信で同じ人に 2 通は作れなくなったので 1
    expect(out.opened).toEqual({ b0: 4, b1: 2, b2: 1, b3: 0, b4: 1 });
    expect(out.visible).toEqual({
      admin: ["b4", "b3", "b2", "b1", "b0"],
      sender: ["b4", "b3", "b2", "b1", "b0"],
      sogo: ["b2"],
      gino: ["b3"],
      interviewer: ["b4"],
    });
    expect([out.foreign.sogo, out.foreign.gino, out.foreign.interviewer]).toEqual([0, 0, 0]);
  } finally {
    runDb(id, "cleanup");
  }
});

test("アンケートの送信・リマインドは、並んで動いても同じ相手に 2 回送らず、リマインドは 1 時間あける", async () => {
  const id = `${run}s`;
  try {
    const out = runDb<object>(id, "survey");
    expect(out).toEqual({
      // 5 人の担当者が同時に送る。確保できた 1 人だけが送り、残り 4 人は「相手がいません」（記録しない）。20 人のうち 2 人は失敗
      first: { ok: false, totals: [-1, -1, -1, -1, 20], sent: 18, unique: 18, recipients: 18 },
      firstAudits: [20],
      retry: { ok: true, totals: [2], sent: 2, unique: 2, recipients: 20 },
      // リマインドから 59 分の 1 人と、案内から 30 分の 1 人を除く 18 人。うち 1 人は失敗
      remind: { ok: false, totals: [-1, -1, -1, -1, 18], sent: 17, unique: 17, recipients: 20 },
      remindAudits: [18],
      skipped: { recent: true, old: true, sentRecently: true },
      // 失敗した 1 人だけに送り直す
      again: { ok: true, totals: [1], sent: 1, unique: 1, recipients: 20 },
      failedResent: true,
      partial: 2,
      // 送った回だけ（確保が 0 件の回は出さない）
      finished: 4,
    });
  } finally {
    runDb(id, "cleanup");
  }
});

/** 画面のフォームと同じ形の書き出し */
const postExport = (context: BrowserContext, url: string, headers?: Record<string, string>) =>
  context.request.post(url, { form: { idempotency_key: crypto.randomUUID() }, headers, maxRedirects: 0 });

test("書き出しは 1 時間に 10 回までで、11 回目は分析の画面に戻される", async ({ browser }, testInfo) => {
  const { context } = await loginAs(browser, testInfo.project.use.baseURL!, "export");
  for (let i = 0; i < 10; i++) {
    // 応募者と内定者を合わせて数える
    const res = await postExport(context, i % 2 ? "/api/export/offers" : "/api/export/applicants");
    expect(res.status(), `${i + 1} 回目`).toBe(200);
    await res.body();
  }
  for (const url of ["/api/export/applicants", "/api/export/offers"]) {
    const res = await postExport(context, url);
    expect(res.status()).toBe(303);
    expect(res.headers()["location"]).toBe("/analytics?export_error=rate_limited");
  }
  expect(uiState("export").exports).toBe(10);
});

test("別のサイトからの書き出しは 403 で、回数を使わない", async ({ browser }, testInfo) => {
  const { context } = await loginAs(browser, testInfo.project.use.baseURL!, "cross");
  for (const url of ["/api/export/applicants", "/api/export/offers"]) {
    const res = await postExport(context, url, { "sec-fetch-site": "cross-site" });
    expect(res.status()).toBe(403);
  }
  expect(uiState("cross").exports).toBe(0);
  // 画面のボタンからは書き出せる
  const page = await context.newPage();
  await page.goto("/analytics");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "全応募者を CSV で書き出す" }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^applicants_\d+\.csv$/);
});

test("一斉送信を続けて 2 回すると、2 回目は断られて画面に出る", async ({ browser }, testInfo) => {
  const { context } = await loginAs(browser, testInfo.project.use.baseURL!, "line");
  // 送れる相手を 1 人用意する（相手がいなければ一斉送信は作られない）
  runDb(run, "ui-line-target");
  const page = await context.newPage();
  // 送信は確かめてから行う（確認のダイアログは受け入れる）
  page.on("dialog", (dialog) => dialog.accept());
  await page.goto("/line-send");
  await page.waitForLoadState("networkidle");
  const send = async (text: string) => {
    await page.getByLabel("メッセージ本文").fill(text);
    await page.getByRole("button", { name: "送信" }).click();
  };

  await send(`${prefix}1回目`);
  // 受け付けたら進み具合のページへ移る
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  await page.goto("/line-send");

  // 同じ本文の一斉送信が終わっていなければ、確かめる（二重に届かないように）
  await send(`${prefix}1回目`);
  const duplicate = page.getByRole("alert").filter({ hasText: "まだ終わっていません" });
  await expect(duplicate).toBeVisible();
  await expect(duplicate.getByRole("link", { name: "終わっていない一斉送信を見る" })).toBeVisible();
  // それでも送ると、回数の制限で断られる（1 分に 1 回）
  await duplicate.getByRole("button", { name: "それでも送信する" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "短い間に続けて送信しています" })).toBeVisible();

  await send(`${prefix}2回目`);
  await expect(page.getByRole("alert").filter({ hasText: "短い間に続けて送信しています" })).toBeVisible();
  // 断られても、入力した本文は消えない
  await expect(page.getByLabel("メッセージ本文")).toHaveValue(`${prefix}2回目`);
  await expect(page).toHaveURL(/\/line-send$/);

  await page.reload();
  await expect(page.getByRole("row").filter({ hasText: `${prefix}1回目` })).toHaveCount(1);
  await expect(page.getByRole("row").filter({ hasText: `${prefix}2回目` })).toHaveCount(0);
  expect(uiState("line")).toMatchObject({ broadcasts: 1, lineSends: 1 });

  // 職種区分が限られた担当者の画面には、ほかの人の本文が出ない
  const restricted = await loginAs(browser, testInfo.project.use.baseURL!, "sogo", "sogo");
  const other = await restricted.context.newPage();
  await other.goto("/line-send");
  await expect(other.getByText("送信履歴がまだありません")).toBeVisible();
  await expect(other.getByText(`${prefix}1回目`)).toHaveCount(0);
});
