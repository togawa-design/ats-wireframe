import { test, expect, type Browser, type BrowserContext, type Page, type Request } from "@playwright/test";
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

// 業務時間の設定。管理者は保存でき、再表示しても値が残る。入力の誤りは画面に出る。
// 管理者以外にはリンクが出ず、URL を開くと / に戻り、保存の要求を直接送っても変わらない。
// 設定は 1 行だけなので、このファイルの中は順番に実行する。データはすべて架空。

test.describe.configure({ mode: "serial" });

const run = `${Date.now()}`;

/** ハイドレートの前に操作すると Server Action が飛ばないため、通信が落ち着くまで待つ。 */
async function open(page: Page) {
  await page.goto("/masters/business-hours");
  await page.waitForLoadState("networkidle");
  return page.getByRole("form", { name: "業務時間の設定" });
}

async function setDays(page: Page, days: string[]) {
  const form = page.getByRole("form", { name: "業務時間の設定" });
  for (const day of ["日", "月", "火", "水", "木", "金", "土"]) {
    await form.getByRole("checkbox", { name: day, exact: true }).setChecked(days.includes(day));
  }
}

async function expectValues(page: Page, days: string[], start: string, end: string) {
  const form = page.getByRole("form", { name: "業務時間の設定" });
  for (const day of ["日", "月", "火", "水", "木", "金", "土"]) {
    await expect(form.getByRole("checkbox", { name: day, exact: true })).toBeChecked({ checked: days.includes(day) });
  }
  await expect(form.getByLabel("開始")).toHaveValue(start);
  await expect(form.getByLabel("終了")).toHaveValue(end);
}

async function save(page: Page, start: string, end: string) {
  const form = page.getByRole("form", { name: "業務時間の設定" });
  await form.getByLabel("開始").fill(start);
  await form.getByLabel("終了").fill(end);
  await form.getByRole("button", { name: "保存" }).click();
}

test("管理者は業務時間を保存でき、再表示しても値が残る", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "業務時間" }).click();
  await expect(page.getByRole("heading", { name: "業務時間" })).toBeVisible();

  const form = await open(page);
  for (const [days, start, end] of [
    [["日", "水", "土"], "08:30", "17:45"],
    // 2 回目は作成済みの行の更新
    [["月", "火", "水", "木", "金"], "10:00", "18:00"],
  ] as const) {
    await open(page);
    await setDays(page, [...days]);
    await save(page, start, end);
    await expect(form.getByRole("status")).toHaveText("保存しました");
    await page.reload();
    await expectValues(page, [...days], start, end);
  }

  // 変更は監査ログに残る
  await page.goto("/masters/audit-logs");
  await expect(page.getByRole("row").filter({ hasText: "業務時間の変更" }).first()).toBeVisible();
});

test("入力の誤りは画面にエラーが出て、保存されない", async ({ page }) => {
  const form = await open(page);
  const status = form.getByRole("status");
  await setDays(page, ["月"]);
  await save(page, "09:00", "19:00");
  await expect(status).toHaveText("保存しました");

  // 値を変えると「保存しました」が消える
  await form.getByLabel("終了").fill("18:00");
  await expect(status).toHaveText("");

  await save(page, "19:00", "09:00");
  await expect(status).toHaveText("終了は開始より後の時刻にしてください");
  await expect(form.getByLabel("開始")).toHaveAttribute("aria-invalid", "true");

  await setDays(page, []);
  await save(page, "09:00", "19:00");
  await expect(status).toHaveText("業務日を 1 つ以上選んでください");
  await expect(form.getByRole("group", { name: "業務日" })).toHaveAttribute("aria-invalid", "true");

  // 7:00〜22:00 の外は、ブラウザの入力の確認（min・max）で送信されない
  await setDays(page, ["月"]);
  await save(page, "06:00", "19:00");
  expect(await form.getByLabel("開始").evaluate((el: HTMLInputElement) => el.validity.rangeUnderflow)).toBe(true);
  await save(page, "09:00", "23:00");
  expect(await form.getByLabel("終了").evaluate((el: HTMLInputElement) => el.validity.rangeOverflow)).toBe(true);

  await page.reload();
  await expectValues(page, ["月"], "09:00", "19:00");
});

test("管理者以外はリンクが出ず、URL を開くと / に戻り、保存の要求を送っても変わらない", async ({
  page,
  browser,
}, testInfo) => {
  const baseURL = testInfo.project.use.baseURL!;
  const email = `e2e-bh-recruiter-${run}@fujiarte.local`;

  // 管理者の画面で採用担当を追加する
  await page.goto("/users");
  await page.waitForLoadState("networkidle");
  await page.getByLabel("氏名").fill(`業務時間確認${run}`);
  await page.getByLabel("メールアドレス").fill(email);
  await page.getByLabel("ロール", { exact: true }).selectOption("recruiter");
  await page.getByRole("button", { name: "追加", exact: true }).click();
  await expect(page.getByRole("row").filter({ hasText: `業務時間確認${run}` })).toBeVisible();

  const context = await login(browser, baseURL, `bh-recruiter-${run}`, email);
  try {
    const other = await context.newPage();
    await other.goto("/");
    await expect(other.getByRole("link", { name: "ダッシュボード" })).toBeVisible();
    await expect(other.getByRole("link", { name: "業務時間" })).toHaveCount(0);

    await other.goto("/masters/business-hours");
    await expect(other).toHaveURL(`${baseURL}/`);
    await expect(other.getByRole("form", { name: "業務時間の設定" })).toHaveCount(0);

    // 管理者の画面が送る保存の要求を控え、採用担当の Cookie で送り直す
    await open(page);
    await setDays(page, ["火"]);
    let captured: Request | undefined;
    await page.route("**/*", async (route) => {
      const request = route.request();
      if (request.method() === "POST" && request.headers()["next-action"]) {
        captured = request;
        await route.abort();
      } else {
        await route.continue();
      }
    });
    await save(page, "11:00", "12:00");
    await expect.poll(() => !!captured).toBe(true);
    await page.unroute("**/*");
    const headers = { ...(await captured!.allHeaders()) };
    for (const name of Object.keys(headers)) {
      if (name.startsWith(":") || ["cookie", "content-length", "host"].includes(name)) delete headers[name];
    }
    const request = { headers, data: captured!.postDataBuffer()! };

    const denied = await context.request.post(captured!.url(), request);
    expect(await denied.text()).toContain("この操作を行う権限がありません");
    await open(page);
    await expect(page.getByRole("checkbox", { name: "火", exact: true })).not.toBeChecked();

    // 同じ要求を管理者が送れば変わる（送り直しの仕方が正しいことの確認）
    expect((await page.context().request.post(captured!.url(), request)).status()).toBe(200);
    await open(page);
    await expectValues(page, ["火"], "11:00", "12:00");
  } finally {
    await context.close();
    // ほかの実行に影響しないよう、既定の値に戻す
    await open(page);
    await setDays(page, ["月", "火", "水", "木", "金"]);
    await save(page, "09:00", "19:00");
    await expect(page.getByRole("form", { name: "業務時間の設定" }).getByRole("status")).toHaveText("保存しました");
  }
});

async function login(
  browser: Browser,
  baseURL: string,
  uid: string,
  email: string
): Promise<BrowserContext> {
  const app = getApps()[0] ?? initializeApp({ projectId: "fujiarte-ats-e2e" });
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
