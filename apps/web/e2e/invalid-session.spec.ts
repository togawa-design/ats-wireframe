import { test, expect } from "@playwright/test";
import { E2E_STAFF_EMAIL } from "./global-setup";

// 無効なセッション Cookie（偽物・期限切れ・停止したスタッフ）で、スタッフ用のページを開いても
// 応募者の情報が返らないことを確かめる。proxy は Cookie の有無しか見ないため、各ページが
// 自分でログインを確かめていないと、中身が応答に載ってしまう。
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
  const row = page.getByRole("row").filter({ hasText: marker });
  await expect(row).toBeVisible();

  // 詳細ページ。架電を記録して、監査ログにも応募者の id が出るようにする
  await row.getByRole("link", { name: `E2E ${marker}` }).click();
  await page.waitForURL(/\/applicants\/.+/);
  await page.waitForLoadState("networkidle");
  const applicantPath = new URL(page.url()).pathname;
  const applicantId = applicantPath.split("/").pop()!;
  const callLogForm = page.getByRole("form", { name: "架電履歴の登録フォーム" });
  await callLogForm.getByLabel("架電日時").fill("2027-01-15T10:00");
  await callLogForm.getByLabel("内容").fill(`${marker}-call`);
  await callLogForm.getByRole("button", { name: "記録を追加" }).click();
  await expect(page.getByText(`${marker}-call`)).toBeVisible();

  // アンケート（詳細ページの確認用）
  const surveyTitle = `${marker}-survey`;
  await page.goto("/masters/surveys");
  await page.getByLabel("タイトル").fill(surveyTitle);
  await page.locator("#survey-create-form").getByLabel("内容").first().fill("感想");
  await page.getByRole("button", { name: "下書きとして作成" }).click();
  await page.getByRole("row").filter({ hasText: surveyTitle }).getByRole("link", { name: surveyTitle }).click();
  await page.waitForURL(/\/masters\/surveys\/.+/);
  const surveyPath = new URL(page.url()).pathname;

  // 面接の画面にも目印が出るように、面接記録を 1 件作る（応募者の選択欄は、探すまで候補を出さない）
  await page.goto("/interviews");
  await page.waitForLoadState("networkidle");
  await page.getByLabel("応募者を探す").fill(marker);
  const candidate = page.getByLabel("候補から選ぶ");
  await expect(candidate.locator("option")).toHaveText(["選択してください", `E2E ${marker}（${email}）`]);
  await candidate.selectOption({ label: `E2E ${marker}（${email}）` });
  await page.getByLabel("面接官").selectOption({ label: "E2Eテストスタッフ" });
  await page.getByLabel("面接日時").fill("2027-01-15T10:00");
  await page.getByRole("button", { name: "登録", exact: true }).click();
  await expect(page.getByRole("row").filter({ hasText: marker })).toBeVisible();

  // [パス, ログインしていればそのページの本文に出る文]
  const pages: [string, string][] = [
    ["/", "エントリー"],
    ["/applicants", marker],
    [applicantPath, marker],
    ["/selections", marker],
    ["/interviews", marker],
    ["/analytics", "QRコード別流入数・承諾率(FR042)"],
    ["/line-send", "メッセージ本文"],
    [surveyPath, surveyTitle],
    ["/users", E2E_STAFF_EMAIL],
    ["/masters/audit-logs", applicantId],
  ];

  const origin = new URL(page.url()).origin;
  const anonymous = await playwright.request.newContext({
    baseURL: origin,
    storageState: { cookies: [], origins: [] },
    extraHTTPHeaders: { Cookie: "ats_session=invalid" },
  });
  try {
    for (const [path, text] of pages) {
      // ログイン済みなら目印が出る（目印が合っていないと、下の確認が素通りするため）
      expect(await (await page.request.get(path)).text(), path).toContain(text);
      for (const headers of [{}, { RSC: "1" }]) {
        const res = await anonymous.get(path, { headers, maxRedirects: 0 });
        const body = await res.text();
        const label = `${path} ${JSON.stringify(headers)}`;
        expect(body, label).not.toContain(text);
        expect(body, label).not.toContain(marker);
      }
    }
  } finally {
    await anonymous.dispose();
  }
});
