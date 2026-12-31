import { randomUUID } from "node:crypto";
import { test, expect, type APIRequestContext, type Page, type Request } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./database-url";
import { E2E_STAFF_EMAIL } from "./global-setup";
import { writeRawState } from "./maintenance-state";

// 開いたままの画面の途中でメンテナンスに入ったとき（ADR-0004 の PR 3、画面の仕様 6・7・8 節）。
// 状態を入にするので maintenance の project で 1 本ずつ流す。画面の問い合わせは 30 秒ごとなので、
// テストでは「画面に戻った」（visibilitychange）か、送信の失敗で読み直させる。LINE のトークンは無い（本物には届かない）。

const run = `${Date.now()}`;
const UNKNOWN = "できたかどうか確認できませんでした。再開後に、結果を確かめてから、必要ならやり直してください。";
const BLOCKED = "メンテナンス中のため、送っていません。再開後にもう一度押してください。";
const LINE_UNKNOWN = "送れたかどうか確認できませんでした。二重に送らないよう、再開後に送信の結果を確かめてください。";
const CHANGE = "メンテナンス中のため、変更できませんでした。";
const VERSION = "画面が新しくなりました。入力内容をコピーしてから、読み込み直してください。";
const STOPPED = "メンテナンス中です。今は保存や送信ができません。";
const RESUMED = "利用を再開しました。もう一度、保存や送信ができます。";
const PAUSED = "メンテナンス中は処理を止めています。終了後に自動で続きから再開します。";

type Schedule = { startAt?: string; endAt?: string };
const fromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

async function setState(request: APIRequestContext, enabled: boolean, schedule: Schedule = {}) {
  await writeRawState(JSON.stringify({ version: 1, enabled, bypass: [], windows: [], ...schedule }));
  // サーバーの保持（1 秒）が入れ替わるまで待つ
  await expect
    .poll(
      async () => {
        const s = await (await request.get("/api/maintenance")).json();
        return `${s.maintenance} ${s.startAt ?? ""} ${s.endAt ?? ""}`;
      },
      { timeout: 15_000 }
    )
    .toBe(enabled ? `true  ${schedule.endAt ?? ""}` : `false ${schedule.startAt ?? ""} ${schedule.endAt ?? ""}`);
}
const on = (request: APIRequestContext) => setState(request, true, { endAt: fromNow(60) });
const off = (request: APIRequestContext) => setState(request, false);

/** 画面に戻ったことにして状態を読み直させ、期待の表示になるまで繰り返す */
async function comeBack(page: Page, check: () => Promise<void>) {
  await expect(async () => {
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await check();
  }).toPass({ timeout: 30_000, intervals: [1000] });
}
const stoppedBanner = (page: Page) => page.getByRole("status").filter({ hasText: STOPPED });
const notice = (page: Page, text: string) => page.getByRole("alert").filter({ hasText: text });
/** 失敗がエラー画面に流れていない */
const noErrorScreen = async (page: Page) => {
  await expect(page.getByRole("heading", { name: "画面を表示できませんでした" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "メンテナンス中です" })).toHaveCount(0);
};
/** Server Action の POST を数える */
function actionPosts(page: Page) {
  const list: Request[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.headers()["next-action"]) list.push(r);
  });
  return list;
}

async function query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const db = new Client({ connectionString: E2E_DATABASE_URL.split("?")[0] });
  await db.connect();
  try {
    return (await db.query(sql, params)).rows as T[];
  } finally {
    await db.end();
  }
}
const countApplicants = async (firstName: string) =>
  Number((await query<{ n: string }>('SELECT count(*) AS n FROM "Applicant" WHERE first_name = $1', [firstName]))[0].n);

async function fillApplicant(page: Page, label: string) {
  const firstName = `${label}${run}`;
  await page.goto("/applicants");
  const form = page.getByRole("form", { name: "新規応募者登録フォーム" });
  await form.getByLabel("姓").fill("E2E");
  await form.getByLabel("名").fill(firstName);
  await form.getByLabel("メールアドレス").fill(`mf-${randomUUID()}@example.com`);
  return { form, firstName, submit: form.getByRole("button", { name: "登録", exact: true }) };
}

/** 切の状態で応募者を作り、LINE 連携まで済ませて詳細の画面を開く（架空の値） */
async function linkedApplicant(page: Page, request: APIRequestContext, label: string) {
  const { firstName, submit } = await fillApplicant(page, label);
  await submit.click();
  const row = page.getByRole("row").filter({ hasText: `E2E ${firstName}` });
  await row.getByRole("button", { name: "登録リンクを発行" }).click();
  const token = new URL((await row.locator("code").getAttribute("title"))!).searchParams.get("token");
  const res = await request.post("/api/line/register", {
    headers: { Authorization: `Bearer e2e:Ue2emf${label.length}${run}${randomUUID().slice(0, 6)}` },
    data: { token },
  });
  expect(res.ok()).toBeTruthy();
  await row.getByRole("link", { name: `E2E ${firstName}` }).click();
  await expect(page.getByRole("heading", { name: `E2E ${firstName}` })).toBeVisible();
}

test.beforeEach(async ({ page, request }) => {
  await off(request);
  page.on("dialog", (d) => d.accept());
});
test.afterAll(async () => {
  await writeRawState(JSON.stringify({ version: 1, enabled: false, bypass: [], windows: [] }));
});

test("入力の途中で入: 確認できない → 送らない → 再開の帯。入力は残り、成功したときだけ初期化する", async ({ page, request }) => {
  test.setTimeout(90_000);
  const { form, firstName, submit } = await fillApplicant(page, "途中");
  const posts = actionPosts(page);
  await on(request);

  await submit.click();
  await expect(notice(page, UNKNOWN)).toBeVisible();
  await expect(form.getByLabel("名")).toHaveValue(firstName);
  await expect(form.getByLabel("姓")).toHaveValue("E2E");
  await noErrorScreen(page);
  await expect(stoppedBanner(page)).toBeVisible();
  await expect(stoppedBanner(page)).toContainText("終了予定は");
  await expect(stoppedBanner(page)).toContainText("必要ならコピーしておいてください。");
  expect(await countApplicants(firstName)).toBe(0);
  expect(posts).toHaveLength(1);

  await submit.click();
  await expect(notice(page, BLOCKED)).toBeVisible();
  await expect(form.getByLabel("名")).toHaveValue(firstName);
  expect(posts).toHaveLength(1);

  await off(request);
  const resumed = page.getByRole("status").filter({ hasText: RESUMED });
  await comeBack(page, () => expect(resumed).toBeVisible({ timeout: 500 }));
  // 自動で送り直さない
  expect(posts).toHaveLength(1);
  await expect(form.getByLabel("名")).toHaveValue(firstName);
  await resumed.getByRole("button", { name: "閉じる" }).click();
  await expect(page.getByText(RESUMED)).toHaveCount(0);
  await expect(page.locator('div[role="status"][tabindex="-1"]')).toBeFocused();

  await submit.click();
  await expect(page.getByRole("row").filter({ hasText: firstName })).toBeVisible();
  await expect(form.getByLabel("名")).toHaveValue("");
  await expect(notice(page, BLOCKED)).toHaveCount(0);
  expect(await countApplicants(firstName)).toBe(1);
});

test("帯が出たまま切に戻した直後に押すと、読み直して送る", async ({ page, request }) => {
  const { firstName, submit } = await fillApplicant(page, "直後");
  await on(request);
  await comeBack(page, () => expect(stoppedBanner(page)).toBeVisible({ timeout: 500 }));
  await off(request);
  await expect(stoppedBanner(page)).toBeVisible();
  await submit.click();
  await expect(page.getByRole("row").filter({ hasText: firstName })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: RESUMED })).toBeVisible();
});

test("予告の帯: 閉じる・覚える・予定が変わると出す・30 分前からは閉じられない・開始後。ログイン画面には出さない", async ({ page, request }) => {
  test.setTimeout(150_000);
  const region = page.locator('div[role="status"][tabindex="-1"]');
  const close = region.getByRole("button", { name: "閉じる" });
  const open = async (path = "/masters/tags") => {
    const got = page.waitForResponse((r) => r.url().endsWith("/api/maintenance"));
    await page.goto(path);
    await got;
  };
  const early = { startAt: fromNow(120), endAt: fromNow(180) };
  await setState(request, false, early);
  await open();
  await expect(region).toContainText("メンテナンスの予定: ");
  await expect(region).toContainText("ごろ。その間は利用できません。");

  await page.setViewportSize({ width: 390, height: 700 });
  await expect(close).toBeInViewport();
  expect((await close.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 1280, height: 720 });

  await close.click();
  await expect(region).toHaveText("");
  await expect(region).toBeFocused();
  await open();
  await expect(region).toHaveText("");

  // 予定が変わったら、もう一度出す
  await setState(request, false, { startAt: fromNow(150), endAt: fromNow(200) });
  await open();
  await expect(region).toContainText("メンテナンスの予定: ");

  // 30 分前から: 閉じられない。同じ予定を閉じた記録があっても出す
  const soon = { startAt: fromNow(20), endAt: fromNow(80) };
  await setState(request, false, soon);
  await page.evaluate((key) => localStorage.setItem("ats-maintenance-notice-dismissed", key), `${soon.startAt}|${soon.endAt}`);
  await open();
  await expect(region).toContainText("まもなくメンテナンスです（");
  await expect(close).toHaveCount(0);

  await setState(request, false, { startAt: fromNow(-1), endAt: fromNow(60) });
  await open();
  await expect(region).toContainText("まもなくメンテナンスを始めます。");
  await expect(close).toHaveCount(0);

  await open("/login");
  await expect(page.getByRole("button", { name: "Googleでログイン" })).toBeVisible();
  await expect(page.getByText("まもなくメンテナンス")).toHaveCount(0);
});

test("ログイン画面を開いたまま入: 帯が出て、ログインは開かずに知らせる", async ({ page, request }) => {
  const got = page.waitForResponse((r) => r.url().endsWith("/api/maintenance"));
  await page.goto("/login");
  await got;
  await on(request);
  await comeBack(page, () => expect(stoppedBanner(page)).toBeVisible({ timeout: 500 }));
  let popups = 0;
  page.on("popup", () => popups++);
  await page.getByRole("button", { name: "Googleでログイン" }).click();
  await expect(notice(page, "ただいまメンテナンス中です。時間をおいて、もう一度お試しください。")).toBeVisible();
  expect(popups).toBe(0);
});

test("選択欄と名前の欄は、失敗したら元に戻して知らせる（確認できない場合・送らない場合）", async ({ page, request }) => {
  test.setTimeout(90_000);
  const name = `E2E切替${run}`;
  await page.goto("/users");
  await page.getByLabel("氏名").fill(name);
  await page.getByLabel("メールアドレス").fill(`mf-${run}@example.com`);
  await page.getByLabel("ロール", { exact: true }).selectOption("recruiter");
  await page.getByLabel("職種区分(FR095)").selectOption("gino");
  await page.getByRole("button", { name: "追加", exact: true }).click();
  const row = page.getByRole("row").filter({ hasText: name });
  const role = row.getByLabel("ロールを変更");
  const access = row.getByLabel("職種区分を変更");
  await expect(role).toHaveValue("recruiter");
  const posts = actionPosts(page);
  await on(request);

  await role.selectOption("interviewer");
  await expect(row.getByRole("alert").filter({ hasText: CHANGE })).toBeVisible();
  await expect(role).toHaveValue("recruiter");
  await noErrorScreen(page);
  expect(posts).toHaveLength(1);

  await access.selectOption("sogo");
  await expect(row.getByRole("alert").filter({ hasText: CHANGE })).toHaveCount(2);
  await expect(access).toHaveValue("gino");
  expect(posts).toHaveLength(1);
  // 表の中でも折り返し、画面の幅を超えない
  expect((await row.getByRole("alert").first().boundingBox())!.width).toBeLessThanOrEqual(384);

  await row.getByRole("button", { name: "停止する" }).click();
  await expect(row.getByRole("alert").filter({ hasText: BLOCKED })).toBeVisible();
  await expect(row.getByText("有効")).toBeVisible();

  await off(request);
  await page.reload();
  await expect(role).toHaveValue("recruiter");
  await expect(access).toHaveValue("gino");
  // 切では今と同じに保存できる
  await role.selectOption("interviewer");
  await expect(role).toBeEnabled();
  await page.reload();
  await expect(role).toHaveValue("interviewer");
});

test("応募者の詳細: 架電状況は元に戻し、選んだ書類は残し、LINE の送信は「送れたかどうか」", async ({ page, request }) => {
  test.setTimeout(90_000);
  await linkedApplicant(page, request, "詳細");
  const call = page.getByLabel("架電状況を変更");
  const before = await call.inputValue();
  const other = await call.locator("option").evaluateAll(
    (options, current) => options.map((o) => (o as HTMLOptionElement).value).find((v) => v !== current)!,
    before
  );
  const doc = page.getByTestId("document-row-resume");
  await doc.locator('input[type="file"]').setInputFiles({ name: "es.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 e2e") });
  const message = page.getByPlaceholder("メッセージを入力");
  await message.fill("架空の本文です");
  await on(request);

  await message.press("Enter");
  await expect(notice(page, LINE_UNKNOWN)).toBeVisible();
  await expect(message).toHaveValue("架空の本文です");

  await call.selectOption(other);
  await expect(notice(page, CHANGE)).toBeVisible();
  await expect(call).toHaveValue(before);

  await doc.getByRole("button", { name: "アップロード" }).click();
  await expect(doc.getByRole("alert").filter({ hasText: BLOCKED })).toBeVisible();
  expect(await doc.locator('input[type="file"]').evaluate((el: HTMLInputElement) => el.files?.[0]?.name)).toBe("es.pdf");
  await noErrorScreen(page);
});

test("LINE の一斉送信は本文を残す。進み具合の操作は、切なら今と同じに移り、入なら「送れたかどうか」", async ({ page, request }) => {
  test.setTimeout(150_000);
  await linkedApplicant(page, request, "一斉");

  // 一斉送信（useActionState）: 入の途中で送っても本文が残る
  await page.goto("/line-send");
  const body = page.getByLabel("メッセージ本文");
  await body.fill(`架空の一斉の本文 ${run}`);
  await on(request);
  await page.getByRole("button", { name: "送信" }).click();
  await expect(notice(page, LINE_UNKNOWN)).toBeVisible();
  await expect(body).toHaveValue(`架空の一斉の本文 ${run}`);
  await noErrorScreen(page);

  // 切に戻して送る → トークンが無いので一時停止になる
  await off(request);
  await page.getByRole("button", { name: "送信" }).click();
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  await expect(page.getByText("LINE の接続の設定がないため、送信を止めました")).toBeVisible({ timeout: 20_000 });
  const jobUrl = page.url();

  // 再開の途中で入
  await on(request);
  await page.getByRole("button", { name: "再開する" }).click();
  await expect(notice(page, LINE_UNKNOWN)).toBeVisible();
  expect(page.url()).toBe(jobUrl);
  await noErrorScreen(page);

  // 切: redirect は今と同じ。送っている間はボタンの言葉が変わり、押せない
  await off(request);
  await page.reload();
  await page.route(jobUrl, async (route) => {
    if (route.request().headers()["next-action"]) await new Promise((r) => setTimeout(r, 3000));
    await route.continue();
  });
  await page.getByRole("button", { name: "取り消す" }).click();
  await expect(page.getByRole("button", { name: "取り消しています..." })).toBeDisabled({ timeout: 2000 });
  await expect(page).toHaveURL(/\?op_done=cancel$/);
  await expect(page.getByText("取り消しました。まだ送っていなかった相手には送りません。")).toBeVisible();
  await noErrorScreen(page);
});

test("進み具合の画面: 入の間は読み直さず文を出し、切で再び読み直す", async ({ page, request }) => {
  test.setTimeout(90_000);
  const [staff] = await query<{ id: string }>('SELECT id FROM "Staff" WHERE email = $1', [E2E_STAFF_EMAIL]);
  // 動かす役がいないので queued のまま（画面は「動いている」と扱う）
  const [job] = await query<{ id: string }>(
    `INSERT INTO "BackgroundJob" (type, status, created_by, idempotency_key, updated_at)
     VALUES ('export_applicants', 'queued', $1, $2, now()) RETURNING id`,
    [staff.id, randomUUID()]
  );
  try {
    for (const path of [`/jobs/${job.id}`, "/jobs"]) {
      await off(request);
      let refreshes = 0;
      const count = (r: Request) => {
        const url = new URL(r.url());
        if (url.pathname === path && r.headers()["rsc"] && !r.headers()["next-router-prefetch"]) refreshes++;
      };
      page.on("request", count);
      await page.goto(path);
      await expect.poll(() => refreshes, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
      await expect(page.getByText(PAUSED)).toHaveCount(0);

      await on(request);
      await expect(page.getByRole("status").filter({ hasText: PAUSED })).toBeVisible({ timeout: 20_000 });
      const stopped = refreshes;
      await page.waitForTimeout(9000);
      expect(refreshes, path).toBe(stopped);
      await noErrorScreen(page);

      await off(request);
      await comeBack(page, () => expect(page.getByText(PAUSED)).toHaveCount(0, { timeout: 500 }));
      await expect.poll(() => refreshes, { timeout: 15_000 }).toBeGreaterThan(stopped);
      page.off("request", count);
    }
  } finally {
    await query('DELETE FROM "BackgroundJob" WHERE id = $1', [job.id]);
  }
});

test("削除のボタンと書き出し: 入では実行せず知らせる。切に戻した直後の書き出しは送り直す", async ({ page, request }) => {
  test.setTimeout(90_000);
  const tag = `E2E消さない${run}`;
  await page.goto("/masters/tags");
  await page.getByLabel("タグ名").fill(tag);
  await page.getByRole("button", { name: "追加" }).click();
  const row = page.getByRole("row").filter({ hasText: tag });
  await expect(row).toBeVisible();
  await on(request);
  await row.getByRole("button", { name: "削除" }).click();
  await expect(row.getByRole("alert").filter({ hasText: UNKNOWN })).toBeVisible();
  await noErrorScreen(page);
  await off(request);
  await page.reload();
  await expect(row).toBeVisible();

  await page.goto("/analytics");
  const posts: Request[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/api/export/applicants")) posts.push(r);
  });
  await on(request);
  await comeBack(page, () => expect(stoppedBanner(page)).toBeVisible({ timeout: 500 }));
  const button = page.getByRole("button", { name: "全応募者を CSV で書き出す" });
  await button.click();
  await expect(notice(page, BLOCKED)).toBeVisible();
  await expect(button).toBeEnabled();
  expect(posts).toHaveLength(0);
  expect(new URL(page.url()).pathname).toBe("/analytics");

  await off(request);
  const download = page.waitForEvent("download");
  await button.click();
  await download;
  expect(posts).toHaveLength(1);
  expect(posts[0].postData()).toContain("idempotency_key=");
});

test("CSV の取り込み: 入の途中で読み込んでも、選んだファイルが残る", async ({ page, request }) => {
  const media = `E2E媒体${run}`;
  await page.goto("/masters/media");
  await page.getByLabel("媒体名").fill(media);
  await page.getByRole("button", { name: "追加" }).click();
  await page.getByRole("row").filter({ hasText: media }).getByRole("link", { name: "CSV取込" }).click();
  const file = page.locator('input[type="file"]');
  await file.setInputFiles({ name: "a.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
  await on(request);
  await page.getByRole("button", { name: "読み込み" }).click();
  await expect(notice(page, UNKNOWN)).toBeVisible();
  expect(await file.evaluate((el: HTMLInputElement) => el.files?.[0]?.name)).toBe("a.csv");
  await noErrorScreen(page);
});

test("版が変わった送信は、読み込み直しの案内。メンテナンスでない失敗は今までどおりエラー画面", async ({ page }) => {
  const { form, firstName, submit } = await fillApplicant(page, "版");
  await page.route("**/applicants", (route) =>
    route.request().headers()["next-action"]
      ? route.fulfill({ status: 404, headers: { "x-nextjs-action-not-found": "1" }, contentType: "text/plain", body: "Server action not found." })
      : route.continue()
  );
  await submit.click();
  await expect(notice(page, VERSION)).toBeVisible();
  await expect(form.getByLabel("名")).toHaveValue(firstName);

  await page.unroute("**/applicants");
  await page.route("**/applicants", (route) => (route.request().headers()["next-action"] ? route.abort() : route.continue()));
  await submit.click();
  await expect(page.getByRole("heading", { name: "画面を表示できませんでした" })).toBeVisible();
});

test("JavaScript が無くても、フォームは今までどおり送れる", async ({ browser, baseURL, storageState }) => {
  const context = await browser.newContext({ baseURL, storageState, javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    const tag = `E2EJSなし${run}`;
    await page.goto("/masters/tags");
    await page.getByLabel("タグ名").fill(tag);
    await page.getByRole("button", { name: "追加" }).click();
    await expect(page.getByRole("row").filter({ hasText: tag })).toBeVisible();
  } finally {
    await context.close();
  }
});
