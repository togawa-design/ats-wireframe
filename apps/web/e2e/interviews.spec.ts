import { test, expect } from "@playwright/test";

test("面接記録を登録して一覧に表示され、削除できる", async ({ page }) => {
  const lastName = "E2E";
  const firstName = `面接${Date.now()}`;
  const email = `e2e-interview-${Date.now()}@example.com`;

  await page.goto("/applicants");
  await page.getByLabel("姓").fill(lastName);
  await page.getByLabel("名").fill(firstName);
  await page.getByLabel("メールアドレス").fill(email);
  await page.getByRole("button", { name: "登録", exact: true }).click();
  await expect(
    page.getByRole("row").filter({ hasText: `${lastName} ${firstName}` })
  ).toBeVisible();

  await page.goto("/interviews");
  await page.waitForLoadState("networkidle");
  const query = page.getByLabel("応募者を探す");
  const candidate = page.getByLabel("候補から選ぶ");
  const status = page.locator("#candidate_status");
  const label = `${lastName} ${firstName}（${email}）`;
  // 探す前は候補が無い（全員を画面に読み込まない）
  await expect(candidate.locator("option")).toHaveText(["先に左の欄で探してください"]);
  await query.fill(`${firstName}-none`);
  await expect(status).toHaveText("見つかりませんでした");
  await expect(candidate.locator("option")).toHaveText(["候補がありません"]);
  // Enter は面接の登録を送らず、その場で探す。姓と名は空白で区切って探せる
  await query.fill(`${lastName} ${firstName}`);
  await query.press("Enter");
  await expect(status).toHaveText("1 件見つかりました");
  await expect(page.getByRole("row").filter({ hasText: firstName })).toHaveCount(0);
  // 打ち直した直後は、前の候補を出さない
  await query.fill(email.split("@")[0]);
  await expect(candidate.locator("option")).toHaveText(["選択してください", label]);
  await candidate.selectOption({ label });
  await page.getByLabel("面接官").selectOption({ label: "E2Eテストスタッフ" });
  await page.getByLabel("面接日時").fill("2027-01-15T10:00");
  await page.getByLabel("評価(1〜5)").fill("4");
  await page.getByRole("button", { name: "登録", exact: true }).click();

  const row = page.getByRole("row").filter({ hasText: `${lastName} ${firstName}` });
  await expect(row).toBeVisible();
  await expect(row.getByText("4/5")).toBeVisible();
  // 入力した日本時間のまま表示される（サーバーの時間帯に左右されない）
  await expect(row.getByText("2027/01/15 10:00")).toBeVisible();

  page.on("dialog", (dialog) => dialog.accept());
  await row.getByRole("button", { name: "削除" }).click();

  await expect(
    page.getByRole("row").filter({ hasText: `${lastName} ${firstName}` })
  ).toHaveCount(0);
});
