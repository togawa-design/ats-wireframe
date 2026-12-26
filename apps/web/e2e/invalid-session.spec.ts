import { test, expect } from "@playwright/test";

// 無効なセッション Cookie（偽物・期限切れ・停止したスタッフ）で、スタッフ用のページを開いても
// 応募者の情報が返らないことを確かめる。proxy は Cookie の有無しか見ないため、各ページが
// 自分でログインを確かめていないと、中身が応答に載ってしまう。
const PAGES = ["/", "/applicants", "/selections", "/interviews", "/analytics", "/line-send"];

test("無効なセッション Cookie では、スタッフ用のページに応募者の情報が載らない", async ({
  page,
  playwright,
}) => {
  const marker = `invalid-session-${Date.now()}`;
  const email = `${marker}@example.com`;

  // ログイン済みのスタッフで応募者を 1 人作る（名前とメールを目印にする）
  await page.goto("/applicants");
  await page.getByLabel("姓").fill("E2E");
  await page.getByLabel("名").fill(marker);
  await page.getByLabel("メールアドレス").fill(email);
  await page.getByRole("button", { name: "登録", exact: true }).click();
  await expect(page.getByRole("row").filter({ hasText: marker })).toBeVisible();

  const origin = new URL(page.url()).origin;
  const anonymous = await playwright.request.newContext({
    baseURL: origin,
    storageState: { cookies: [], origins: [] },
    extraHTTPHeaders: { Cookie: "ats_session=invalid" },
  });
  try {
    for (const path of PAGES) {
      for (const headers of [{}, { RSC: "1" }]) {
        const res = await anonymous.get(path, { headers, maxRedirects: 0 });
        const body = await res.text();
        expect(body, `${path} ${JSON.stringify(headers)}`).not.toContain(marker);
      }
    }
  } finally {
    await anonymous.dispose();
  }
});
