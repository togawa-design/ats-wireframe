import { test, expect } from "@playwright/test";
import { dragCardToStage } from "./drag";

test("カンバンでカードをドラッグするとステージが変わる", async ({ page }) => {
  const lastName = "E2E";
  const firstName = `カンバン${Date.now()}-${test.info().repeatEachIndex}`;
  const email = `e2e-kanban-${Date.now()}-${test.info().repeatEachIndex}@example.com`;

  await page.goto("/applicants");
  await page.getByLabel("姓").fill(lastName);
  await page.getByLabel("名").fill(firstName);
  await page.getByLabel("メールアドレス").fill(email);
  await page.getByRole("button", { name: "登録", exact: true }).click();
  await expect(
    page.getByRole("row").filter({ hasText: `${lastName} ${firstName}` })
  ).toBeVisible();

  await page.goto("/selections");
  // デフォルトでカンバン表示。応募登録時に作成されたSelectionは最初のステージ(エントリー)に入る。
  const card = page.getByText(`${lastName} ${firstName}`);
  await expect(card).toBeVisible();

  const targetColumn = page.locator('[data-stage-name="書類選考"]');
  await dragCardToStage(page, `${lastName} ${firstName}`, "書類選考");

  await expect(targetColumn.getByText(`${lastName} ${firstName}`)).toBeVisible({ timeout: 10000 });
});
