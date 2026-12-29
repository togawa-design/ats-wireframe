import { execSync } from "node:child_process";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";

// 一覧は 50 件ずつ。続きはカーソルで開き、絞り込みの条件は残る。データはすべて架空。

function runSeed<T>(input: object): T {
  return JSON.parse(
    execSync("npx tsx e2e/list-pagination.seed.ts", {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, LIST_PAGINATION_SEED: JSON.stringify(input) },
      encoding: "utf8",
    })
  );
}

const rowsOf = (page: Page, text: string) => page.getByRole("row").filter({ hasText: text });

test("応募者一覧は 51 件以上なら「次へ」で続きが出て、絞り込みが残り、最初へで戻れる", async ({ page }) => {
  const run = `${Date.now()}a`;
  const lastName = `送り${run}`;
  const { tagIds, outsideId, oldestId } = runSeed<{ tagIds: string[]; outsideId: string; oldestId: string }>({ mode: "seed", target: "applicants", run });
  try {
    const query = new URLSearchParams([["q", lastName], ...tagIds.map((id) => ["tag_ids", id])]);
    await page.goto(`/applicants?${query}`);
    const nav = page.getByRole("navigation", { name: "ページ送り" });
    const rows = rowsOf(page, lastName);
    const namesOnPage = async () =>
      (await rows.allInnerTexts()).map((text) => text.match(new RegExp(`${lastName} (n\\d\\d)`))![1]);

    await expect(rows).toHaveCount(50);
    await expect(nav).toContainText("全 55 件（このページに 50 件）");
    await expect(nav.getByRole("link", { name: "最初へ" })).toHaveCount(0);
    const first = await namesOnPage();

    await nav.getByRole("link", { name: "次へ" }).click();
    await expect(page).toHaveURL(/cursor=/);
    await expect(rows).toHaveCount(5);
    await expect(nav).toContainText("全 55 件（このページに 5 件）");
    await expect(nav.getByRole("link", { name: "次へ" })).toHaveCount(0);
    const second = await namesOnPage();
    // 抜けも重なりも無い
    expect(new Set([...first, ...second]).size).toBe(55);
    const params = new URL(page.url()).searchParams;
    expect(params.get("q")).toBe(lastName);
    expect(params.getAll("tag_ids").sort()).toEqual([...tagIds].sort());

    await nav.getByRole("link", { name: "最初へ" }).click();
    await expect(page).not.toHaveURL(/cursor=/);
    await expect(rows).toHaveCount(50);
    expect(await namesOnPage()).toEqual(first);
    expect(new URL(page.url()).searchParams.getAll("tag_ids")).toHaveLength(2);

    // 形の違う cursor は無視して最初のページを出す
    await page.goto(`/applicants?${query}&cursor=abc`);
    await expect(rows).toHaveCount(50);

    // 存在しない cursor・今の条件で見られない行の cursor は、最初のページを出す
    for (const id of ["00000000-0000-4000-8000-000000000000", outsideId]) {
      await page.goto(`/applicants?${query}&cursor=${id}`);
      await expect(rows).toHaveCount(50);
      await expect(nav.getByRole("link", { name: "最初へ" })).toHaveCount(0);
    }

    // 最後の行より後は空（最初へで戻れる）
    await page.goto(`/applicants?${query}&cursor=${oldestId}`);
    await expect(page.getByText("このページに表示する応募者はありません")).toBeVisible();
    await expect(nav.getByRole("link", { name: "最初へ" })).toBeVisible();

    await page.goto(`/applicants?q=${lastName}-none`);
    await expect(page.getByText("条件に合う応募者はいません")).toBeVisible();
  } finally {
    runSeed({ mode: "cleanup", run });
  }
});

test("面接記録の一覧は 51 件以上なら「次へ」で続きが出て、最初へで戻れる", async ({ page }) => {
  const run = `${Date.now()}i`;
  runSeed({ mode: "seed", target: "interviews", run });
  try {
    await page.goto("/interviews");
    const nav = page.getByRole("navigation", { name: "ページ送り" });
    const tableRows = page.locator("tbody tr");

    await expect(tableRows).toHaveCount(50);
    await expect(nav.getByRole("link", { name: "最初へ" })).toHaveCount(0);

    await nav.getByRole("link", { name: "次へ" }).click();
    await expect(page).toHaveURL(/\/interviews\?cursor=/);
    // いちばん古い 51 件がこのテストのもの。ほかのテストの記録があっても、2 ページ目に続きが出る
    await expect(rowsOf(page, `送り${run}`).first()).toBeVisible();

    await nav.getByRole("link", { name: "最初へ" }).click();
    await expect(page).not.toHaveURL(/cursor=/);
    await expect(tableRows).toHaveCount(50);
  } finally {
    runSeed({ mode: "cleanup", run });
  }
});

test("分析の内定者・承諾者一覧は 50 名ずつで、集計期間を残したまま「次へ」で続きが出る", async ({ page }) => {
  const run = `${Date.now()}o`;
  const lastName = `送り${run}`;
  runSeed({ mode: "seed", target: "offers", run });
  try {
    await page.goto("/analytics?from=2000-01-01&to=2000-01-01");
    const nav = page.getByRole("navigation", { name: "ページ送り" });
    const rows = rowsOf(page, lastName);
    const namesOnPage = async () =>
      (await rows.allInnerTexts()).map((text) => text.match(new RegExp(`${lastName} (o\\d\\d)`))![1]);

    await expect(rows).toHaveCount(50);
    await expect(nav).toContainText("全 51 名（このページに 50 名）");
    const first = await namesOnPage();

    await nav.getByRole("link", { name: "次へ" }).click();
    await expect(page).toHaveURL(/cursor=/);
    await expect(rows).toHaveCount(1);
    expect(new Set([...first, ...(await namesOnPage())]).size).toBe(51);
    const params = new URL(page.url()).searchParams;
    expect(params.get("from")).toBe("2000-01-01");
    expect(params.get("to")).toBe("2000-01-01");

    await nav.getByRole("link", { name: "最初へ" }).click();
    await expect(page).not.toHaveURL(/cursor=/);
    await expect(rows).toHaveCount(50);
  } finally {
    runSeed({ mode: "cleanup", run });
  }
});

