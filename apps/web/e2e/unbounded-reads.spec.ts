import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { parse } from "csv-parse/sync";
import { dragCardToStage } from "./drag";

// 件数が増えても全件を読まない画面（選考管理・アンケートの詳細・応募者の CSV）。実際の DB で確かめる。データはすべて架空。

function runSeed<T>(input: object): T {
  return JSON.parse(
    execSync("npx tsx e2e/unbounded-reads.seed.ts", {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, UNBOUNDED_READS_SEED: JSON.stringify(input) },
      encoding: "utf8",
    })
  );
}

const pagerOf = (page: Page) => page.getByRole("navigation", { name: "ページ送り" });
const numberIn = (text: string, pattern: RegExp) => Number(text.match(pattern)![1].replaceAll(",", ""));

test("カンバンは列ごとに50名までで、全件数と残りのリンクを出し、リストは50名ずつ送れる", async ({ page }) => {
  const run = `${Date.now()}k`;
  const lastName = `上限${run}`;
  const { stageId, stageName, prevStageName, otherStageSelectionId } = runSeed<{
    stageId: string;
    stageName: string;
    prevStageName: string;
    otherStageSelectionId: string | null;
  }>({ mode: "seed", target: "selections", run });
  try {
    await page.goto("/selections");
    const column = page.locator(`[data-stage-name="${stageName}"]`);
    const cards = column.locator('[aria-roledescription="draggable"]');
    const rest = column.getByRole("link", { name: /名はリストで見る/ });
    await expect(cards).toHaveCount(50);
    const total = numberIn(await column.innerText(), /全 ([\d,]+) 名/);
    expect(total).toBeGreaterThanOrEqual(105);
    await expect(rest).toContainText(`ほか ${total - 50} 名はリストで見る`);

    // ドラッグで移すと、移し元と移し先の件数が増減する
    const target = page.locator(`[data-stage-name="${prevStageName}"]`);
    const targetTotal = numberIn(await target.innerText(), /全 ([\d,]+) 名/);
    const moved = (await cards.filter({ hasText: lastName }).first().innerText()).split("\n")[0];
    // 戻すステージへの移動は、理由の入力を求める
    page.once("dialog", (dialog) => void dialog.accept("テストの移動"));
    await dragCardToStage(page, moved, prevStageName);
    await expect(column).toContainText(`全 ${total - 1} 名`);
    await expect(target).toContainText(`全 ${targetTotal + 1} 名`);
    await expect(cards).toHaveCount(49);
    await expect(rest).toContainText(`ほか ${total - 50} 名はリストで見る`);
    await expect
      .poll(async () => {
        await page.reload();
        return numberIn(await column.innerText(), /全 ([\d,]+) 名/);
      })
      .toBe(total - 1);

    // リンクで、そのステージで絞ったリストが開く
    await rest.click();
    await expect(page).toHaveURL(`/selections?view=list&stage_id=${stageId}`);
    await expect(page.getByText(`「${stageName}」のステージの応募者だけを表示しています`)).toBeVisible();
    const rows = page.locator("tbody tr");
    const nav = pagerOf(page);
    await expect(rows).toHaveCount(50);
    await expect(nav).toContainText(`全 ${total - 1} 名（このページに 50 名）`);
    await expect(nav.getByRole("link", { name: "最初へ" })).toHaveCount(0);

    const namesOnPage = async () => (await rows.locator("td:nth-child(2)").allInnerTexts()).map((t) => t.trim());
    const stagesOnPage = async () => (await rows.locator("td:nth-child(3)").allInnerTexts()).map((t) => t.trim());
    const first = await namesOnPage();
    const seen = [...first];

    // 選んだまま次のページへ送ると、選択は消える（見えない行を一括変更しない）
    await rows.first().getByRole("checkbox").check();
    await expect(page.getByText("このページで 1 名選択中")).toBeVisible();

    for (let n = 2; ; n++) {
      const next = nav.getByRole("link", { name: "次へ" });
      if ((await next.count()) === 0) break;
      const before = page.url();
      await next.click();
      await expect(page).not.toHaveURL(before);
      expect(new URL(page.url()).searchParams.get("stage_id")).toBe(stageId);
      expect(new URL(page.url()).searchParams.get("view")).toBe("list");
      await expect(nav.getByRole("link", { name: "最初へ" })).toBeVisible();
      await expect(rows).toHaveCount(Math.min(50, total - 1 - (n - 1) * 50));
      await expect(page.getByText("このページで 0 名選択中")).toBeVisible();
      expect(new Set(await stagesOnPage())).toEqual(new Set([stageName]));
      seen.push(...(await namesOnPage()));
    }
    // 抜けも重なりもない（作った 105 名のうち、移した 1 名を除く）
    const mine = seen.filter((name) => name.startsWith(lastName));
    expect(mine).toHaveLength(104);
    expect(new Set(mine).size).toBe(104);
    expect(mine).not.toContain(moved);
    expect(seen).toHaveLength(total - 1);

    await nav.getByRole("link", { name: "最初へ" }).click();
    await expect(page).not.toHaveURL(/cursor=/);
    expect(new URL(page.url()).searchParams.get("stage_id")).toBe(stageId);
    await expect(rows).toHaveCount(50);
    expect(await namesOnPage()).toEqual(first);

    // 形の違う cursor・存在しない cursor・絞り込みの外の行の cursor は、最初のページ
    const cursors = ["abc", "00000000-0000-4000-8000-000000000000", ...(otherStageSelectionId ? [otherStageSelectionId] : [])];
    for (const cursor of cursors) {
      await page.goto(`/selections?view=list&stage_id=${stageId}&cursor=${cursor}`);
      await expect(rows).toHaveCount(50);
      await expect(nav.getByRole("link", { name: "最初へ" })).toHaveCount(0);
      expect(await namesOnPage()).toEqual(first);
    }

    // 形の違う stage_id・存在しない stage_id は、絞り込まない
    for (const bad of ["abc", "00000000-0000-4000-8000-000000000000"]) {
      await page.goto(`/selections?view=list&stage_id=${bad}`);
      await expect(nav).toContainText("このページに 50 名");
      await expect(page.getByText("のステージの応募者だけを表示しています")).toHaveCount(0);
      expect(numberIn(await nav.innerText(), /全 ([\d,]+) 名/)).toBeGreaterThanOrEqual(total - 1);
    }
  } finally {
    runSeed({ mode: "cleanup", run });
  }
});

test("アンケートの詳細は、選択式をDBで数え、自由記述は50件ずつ、未回答の名前は50名まで出す", async ({ page }) => {
  const run = `${Date.now()}q`;
  const { surveyId, otherId } = runSeed<{ surveyId: string; otherId: string }>({ mode: "seed", target: "survey", run });
  try {
    await page.goto(`/masters/surveys/${surveyId}`);
    await expect(page.getByText("回答 55 名／送信 107 名")).toBeVisible();
    // 単一選択
    await expect(page.getByRole("listitem").filter({ hasText: /^東京:/ })).toHaveText("東京: 30件");
    await expect(page.getByRole("listitem").filter({ hasText: /^大阪:/ })).toHaveText("大阪: 25件");
    await expect(page.getByRole("listitem").filter({ hasText: /^どちらでも:/ })).toHaveText("どちらでも: 0件");
    // 複数選択（回答 55 件に対し、のべ 75。「営業」は「営業事務」を含めない）
    await expect(page.getByRole("listitem").filter({ hasText: /^営業:/ })).toHaveText("営業: 20件");
    await expect(page.getByRole("listitem").filter({ hasText: /^営業事務:/ })).toHaveText("営業事務: 45件");
    await expect(page.getByRole("listitem").filter({ hasText: /^開発:/ })).toHaveText("開発: 10件");
    await expect(page.getByRole("listitem").filter({ hasText: /^選ばれない:/ })).toHaveText("選ばれない: 0件");

    // 未回答は 52 名。名前は 50 名まで
    const unresponded = page.getByText(/^未回答（/);
    await expect(unresponded).toContainText("未回答（52 名）");
    await expect(unresponded).toContainText("ほか 2 名");
    expect((await unresponded.innerText()).match(new RegExp(`上限${run} u\\d{4}`, "g"))).toHaveLength(50);

    // 自由記述は新しい順に 50 件。51 件目以降は次のページ
    const texts = page.getByRole("listitem").filter({ hasText: /^・記述\d{4}$/ });
    const nav = pagerOf(page);
    await expect(texts).toHaveCount(50);
    await expect(nav).toContainText("全 55 名（このページに 50 名）");
    await expect(nav.getByRole("link", { name: "最初へ" })).toHaveCount(0);
    const first = await texts.allInnerTexts();
    expect(first[0]).toBe("・記述0054");

    await nav.getByRole("link", { name: "次へ" }).click();
    await expect(page).toHaveURL(new RegExp(`/masters/surveys/${surveyId}\\?cursor=`));
    await expect(texts).toHaveCount(5);
    await expect(nav).toContainText("全 55 名（このページに 5 名）");
    await expect(nav.getByRole("link", { name: "次へ" })).toHaveCount(0);
    expect(new Set([...first, ...(await texts.allInnerTexts())]).size).toBe(55);
    // 集計はページを送っても全体の数
    await expect(page.getByRole("listitem").filter({ hasText: /^東京:/ })).toHaveText("東京: 30件");

    await nav.getByRole("link", { name: "最初へ" }).click();
    await expect(page).not.toHaveURL(/cursor=/);
    await expect(texts).toHaveCount(50);

    // 形の違う cursor・存在しない cursor は、最初のページ
    for (const cursor of ["abc", "00000000-0000-4000-8000-000000000000"]) {
      await page.goto(`/masters/surveys/${surveyId}?cursor=${cursor}`);
      await expect(texts).toHaveCount(50);
      await expect(nav.getByRole("link", { name: "最初へ" })).toHaveCount(0);
    }

    // 別のアンケート: 回答は 1 件、未回答はちょうど 50 名（「ほか」は出ない）
    await page.goto(`/masters/surveys/${otherId}`);
    await expect(page.getByRole("listitem").filter({ hasText: /^営業:/ })).toHaveText("営業: 1件");
    await expect(page.getByRole("listitem").filter({ hasText: /^東京:/ })).toHaveText("東京: 0件");
    await expect(page.getByText(/^未回答（/)).toContainText("未回答（50 名）");
    await expect(page.getByText(/^未回答（/)).not.toContainText("ほか");
  } finally {
    runSeed({ mode: "cleanup", run });
  }
});

test("応募者のCSVは、1,000件を超えても全件を重複なく書き出す", async ({ page }) => {
  const run = `${Date.now()}x`;
  try {
    const { prefix, total } = runSeed<{ prefix: string; total: number }>({ mode: "seed", target: "export", run });
    await page.goto("/analytics");
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: "全応募者を CSV で書き出す" }).click();
    const download = await downloadPromise;
    const body = readFileSync(await download.path(), "utf8");
    expect(body.startsWith("\uFEFF姓,名,メールアドレス")).toBe(true);

    const records = parse(body, { bom: true, columns: true, record_delimiter: "\r\n" }) as Record<string, string>[];
    const emails = records.map((r) => r["メールアドレス"]);
    expect(new Set(emails).size).toBe(emails.length);
    expect(emails.filter((email) => email.startsWith(prefix))).toHaveLength(2005);
    // ほかのテストが並行して増減しても、大きくはずれない
    expect(records.length).toBeGreaterThanOrEqual(2005);
    expect(records.length).toBeGreaterThanOrEqual(total - 10);
    // \r・カンマ・引用符を含む値が、1 つの値のまま読める
    expect(records.find((r) => r["メールアドレス"] === `${prefix}x0000@example.com`)!["名"]).toBe('x0000\r改,"行"');
  } finally {
    runSeed({ mode: "cleanup", run });
  }
});
