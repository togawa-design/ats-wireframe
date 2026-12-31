import { test, expect } from "@playwright/test";

test("LINE連携済みの応募者への一斉送信を受け付け、進み具合のページで止まった理由が分かり、取り消せる", async ({ page, request }) => {
  const lastName = "E2E";
  const firstName = `送信${Date.now()}`;
  const email = `e2e-line-send-${Date.now()}@example.com`;

  await page.goto("/applicants");
  await page.getByLabel("姓").fill(lastName);
  await page.getByLabel("名").fill(firstName);
  await page.getByLabel("メールアドレス").fill(email);
  await page.getByRole("button", { name: "登録", exact: true }).click();

  const row = page.getByRole("row").filter({ hasText: `${lastName} ${firstName}` });
  await row.getByRole("button", { name: "登録リンクを発行" }).click();
  const url = await row.locator("code").getAttribute("title");
  const token = new URL(url!).searchParams.get("token");
  await request.post("/api/line/register", {
    headers: { Authorization: `Bearer e2e:Ue2esend${Date.now()}` },
    data: { token },
  });

  await page.goto("/line-send");
  // 送信・取り消しは確かめてから行う（確認のダイアログは受け入れる）
  page.on("dialog", (dialog) => dialog.accept());
  const messageText = `{{last_name}} {{first_name}} さん、こんにちは(${Date.now()})`;
  await page.getByLabel("メッセージ本文").fill(messageText);
  await page.getByRole("button", { name: "送信" }).click();

  // 送信は裏で進む（ADR-0003）。押すと進み具合のページへ移る
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { name: "LINE の一斉送信" })).toBeVisible();
  // E2E には本物の LINE チャネルが無い（トークンが空）ので、1 通も送らずに一時停止する
  await expect(page.getByText("LINE の接続の設定がないため、送信を止めました")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("一時停止", { exact: true })).toBeVisible();

  // 取り消すと、まだ送っていない相手には送らない
  await page.getByRole("button", { name: "取り消す" }).click();
  await expect(page.getByText("取り消しました。まだ送っていなかった相手には送りません。")).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "取り消しました。" }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "再開する" })).toHaveCount(0);

  // FR033: 送信履歴に今回の送信が記録され、進み具合のページへのリンクが付く（受付数は 0）
  await page.goto("/line-send");
  const historyRow = page.getByRole("row").filter({ hasText: messageText });
  await expect(historyRow).toBeVisible();
  await expect(historyRow.locator("td").nth(5)).toHaveText("0");
  await expect(historyRow.getByRole("link", { name: "取り消し" })).toBeVisible();
  // 書き出しと共通の一覧にも出る
  await page.goto("/jobs");
  await expect(page.getByRole("heading", { name: "送信・書き出しの状況" })).toBeVisible();
  await expect(page.getByRole("link", { name: "LINE の一斉送信" }).first()).toBeVisible();
});

test("送る相手がいなくて断られた後も選んだタグが表示に残り、次の送信もそのタグ宛てになる", async ({ page }) => {
  const tagName = `E2E対象なしタグ-${Date.now()}`;
  await page.goto("/masters/tags");
  await page.getByLabel("タグ名").fill(tagName);
  await page.getByRole("button", { name: "追加" }).click();
  await expect(page.getByRole("row").filter({ hasText: tagName })).toBeVisible();

  await page.goto("/line-send");
  const select = page.getByLabel("送信対象(タグで絞り込み)");
  await select.selectOption({ label: tagName });
  const tagId = await select.inputValue();
  await page.getByLabel("メッセージ本文").fill(`架空の本文 ${Date.now()}`);
  // このタグの応募者はいないので、ジョブは作られず断られる
  for (let i = 0; i < 2; i++) {
    const dialog = page.waitForEvent("dialog");
    const request = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/line-send"));
    const response = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/line-send"));
    const click = page.getByRole("button", { name: "送信" }).click();
    const shown = await dialog;
    expect(shown.message()).toContain(`送信対象「${tagName}」`);
    await shown.accept();
    await click;
    expect((await request).postData()).toContain(tagId);
    await (await response).finished();
    await expect(page.getByRole("button", { name: "送信" })).toBeEnabled();
    await expect(page.getByText("送れる相手がいません")).toBeVisible();
    await expect(select).toHaveValue(tagId);
  }
});
