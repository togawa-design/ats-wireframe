import { test, expect, type Page } from "@playwright/test";
import { getApps, initializeApp } from "firebase-admin/app";
import { getStorage } from "firebase-admin/storage";

// 応募者を削除すると、登録リンクを発行していても削除でき、応募者ごとのファイルが Storage から消える。
// ほかの応募者のファイルと、共有の送信画像（line-outbound/）は残る。データはすべて架空。
// 書き込み先は E2E 用の DB と Storage エミュレーターだけ。

const BUCKET = "fujiarte-ats-e2e.firebasestorage.app";
const run = `${Date.now()}`;

function bucket() {
  // 実際の Storage を消さないよう、エミュレーターでなければ止める
  if (!process.env.FIREBASE_STORAGE_EMULATOR_HOST) throw new Error("Storage エミュレーターが必要です");
  const app = getApps()[0] ?? initializeApp({ projectId: "fujiarte-ats-e2e" });
  return getStorage(app).bucket(BUCKET);
}

const exists = async (path: string) => (await bucket().file(path).exists())[0];

/** 画面から応募者を登録し、詳細のリンクから id を読む。 */
async function createApplicant(page: Page, firstName: string): Promise<string> {
  await page.goto("/applicants");
  await page.waitForLoadState("networkidle");
  const form = page.getByRole("form", { name: "新規応募者登録フォーム" });
  await form.getByLabel("姓").fill("削除確認");
  await form.getByLabel("名").fill(firstName);
  await form.getByLabel("メールアドレス").fill(`e2e-delete-${firstName}@example.com`);
  await form.getByRole("button", { name: "登録", exact: true }).click();
  const link = page.getByRole("link", { name: `削除確認 ${firstName}`, exact: true });
  await expect(link).toBeVisible();
  return (await link.getAttribute("href"))!.split("/").at(-1)!;
}

test("登録リンクを発行した応募者を削除でき、その応募者のファイルだけが消える", async ({ page, request }) => {
  const keptId = await createApplicant(page, `kept${run}`);
  const targetId = await createApplicant(page, `target${run}`);

  const row = page.getByRole("row").filter({ hasText: `削除確認 target${run}` });
  await row.getByRole("button", { name: "登録リンクを発行" }).click();
  const url = await row.locator("code").getAttribute("title");
  const token = new URL(url!).searchParams.get("token")!;

  const own = [
    `applicants/${targetId}/resume-1.pdf`,
    `applicants/${targetId}/photo-1.jpg`,
    `line-messages/${targetId}/in-1.png`,
  ];
  const others = [
    `applicants/${keptId}/resume-1.pdf`,
    `line-messages/${keptId}/in-1.png`,
    // id の後ろに文字が続く場所には当たらない
    `applicants/${targetId}x/resume-1.pdf`,
    `line-outbound/e2e-delete-${run}.jpg`,
  ];
  for (const path of [...own, ...others]) await bucket().file(path).save(Buffer.from([1]));
  for (const path of [...own, ...others]) expect(await exists(path), path).toBe(true);

  page.once("dialog", (dialog) => dialog.accept());
  await row.getByRole("button", { name: "削除" }).click();
  await expect(row).toHaveCount(0);

  for (const path of own) await expect.poll(() => exists(path), { message: path }).toBe(false);
  for (const path of others) expect(await exists(path), path).toBe(true);
  await expect(page.getByRole("link", { name: `削除確認 kept${run}`, exact: true })).toBeVisible();

  // 削除は監査ログにも残る（security.html の delete_applicant。氏名は残さず id だけ）
  await page.goto("/masters/audit-logs");
  const auditRow = page.getByRole("row").filter({ hasText: `Applicant (${targetId})` });
  await expect(auditRow).toContainText("応募者の削除");
  await expect(auditRow).not.toContainText(`target${run}`);

  // 発行したリンクも使えなくなる
  const res = await request.post("/api/line/register", {
    headers: { Authorization: `Bearer e2e:Udelete${run}` },
    data: { token },
  });
  expect(res.ok()).toBe(false);
  expect(res.status()).toBeLessThan(500);

  await Promise.all(others.map((path) => bucket().file(path).delete()));
});

test("ファイルが 1 つも無い応募者も削除できる", async ({ page }) => {
  const name = `nofile${run}`;
  await createApplicant(page, name);
  const row = page.getByRole("row").filter({ hasText: `削除確認 ${name}` });
  page.once("dialog", (dialog) => dialog.accept());
  await row.getByRole("button", { name: "削除" }).click();
  await expect(row).toHaveCount(0);
});
