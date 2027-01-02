import { test, expect } from "@playwright/test";

test("分析ページでファネルが表示され、CSVエクスポートができる", async ({ page }) => {
  const lastName = "E2E";
  const firstName = `分析${Date.now()}`;
  const email = `e2e-analytics-${Date.now()}@example.com`;

  await page.goto("/applicants");
  await page.getByLabel("姓").fill(lastName);
  await page.getByLabel("名").fill(firstName);
  await page.getByLabel("メールアドレス").fill(email);
  await page.getByRole("button", { name: "登録", exact: true }).click();
  await expect(
    page.getByRole("row").filter({ hasText: `${lastName} ${firstName}` })
  ).toBeVisible();

  await page.goto("/analytics");
  await expect(page.getByRole("heading", { name: "分析・レポート" })).toBeVisible();
  await expect(page.getByText("エントリー")).toBeVisible();

  // FR042: QRコード別流入数・承諾率のカードが表示される(QRコード経由の登録導線は
  // まだ無いため空状態メッセージを確認する)
  await expect(page.getByText("QRコード別流入数・承諾率(FR042)")).toBeVisible();

  // FR102: ファネルの数値から学生一覧へドリルダウンできる
  const entryLink = page.getByRole("link").filter({ hasText: "エントリー" });
  await expect(entryLink.locator("span").nth(1)).not.toHaveText("0");
  await entryLink.click();
  await expect(page).toHaveURL(/\/applicants\?stage_id=/);
  await expect(
    page.getByRole("row").filter({ hasText: `${lastName} ${firstName}` })
  ).toBeVisible();

  // FR103: 集計期間を未来日に絞り込むと、該当する応募者がいなくなりファネル件数が0になる
  await page.goto("/analytics");
  // 期間は日本時間の日付。UTC の日付で作ると、日本の 0〜9 時は「明日」が今日になる
  const jstDate = (ms: number) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(ms);
  const tomorrow = jstDate(Date.now() + 24 * 60 * 60 * 1000);
  await page.getByLabel("開始日").fill(tomorrow);
  await page.getByRole("button", { name: "絞り込む" }).click();
  await expect(
    page.getByRole("link").filter({ hasText: "エントリー" }).locator("span").nth(1)
  ).toHaveText("0");

  // 開始日・終了日を今日（日本時間）にすると、いま登録した人が入る
  const today = jstDate(Date.now());
  await page.goto(`/analytics?from=${today}&to=${today}`);
  await expect(
    page.getByRole("link").filter({ hasText: "エントリー" }).locator("span").nth(1)
  ).not.toHaveText("0");

  await page.goto("/analytics");
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "全応募者を CSV で書き出す" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^applicants_\d+\.csv$/);
});
