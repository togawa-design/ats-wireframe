import { execSync } from "node:child_process";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";

// 応募者の部分一致の検索（検索専用の列と pg_bigm の索引、ADR-0002）。実際の DB で確かめる。データはすべて架空。

function runSeed<T>(input: object): T {
  return JSON.parse(
    execSync("npx tsx e2e/applicant-search.seed.ts", {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, APPLICANT_SEARCH_SEED: JSON.stringify(input) },
      encoding: "utf8",
    })
  );
}

type Seeded = {
  personId: string;
  returnedKeys: string[][];
  stored: { search_name: string; search_email: string };
};

/** 一覧のキーワードで開き、当たった件数と、出た行の氏名を確かめる（expected は氏名の列の文） */
async function expectHits(page: Page, q: string, expected: string[]) {
  await page.goto(`/applicants?${new URLSearchParams({ q })}`);
  const names = page.locator("tbody tr td:first-child a");
  if (expected.length === 0) {
    await expect(page.getByText("条件に合う応募者はいません"), q).toBeVisible();
    await expect(names, q).toHaveCount(0);
    return;
  }
  await expect(page.getByRole("navigation", { name: "ページ送り" }), q).toContainText(`全 ${expected.length} 件`);
  expect((await names.allInnerTexts()).sort(), q).toEqual([...expected].sort());
}

test("応募者一覧のキーワードは、大文字小文字を区別せず、記号を文字として扱い、項目をまたがない", async ({ page }) => {
  const run = `${Date.now()}s`;
  runSeed({ mode: "seed", run });
  try {
    const person = `架空${run} 太郎`;
    const latin = `Kaku${run} Hanako`;
    const wide = `全角${run} ＡＢＣ`;
    const symbol = `記号${run} a%b_c\\d`;
    const plain = `記号${run} aXbYcZd`;

    // 漢字・カナの一部
    await expectHits(page, `架空${run}`, [person]);
    await expectHits(page, `カクウ${run}`, [person]);
    // 半角・全角の大文字小文字（全角は DB の lower() と画面の toLowerCase() がそろうこと）
    await expectHits(page, `KAKU${run.toUpperCase()}`, [latin]);
    await expectHits(page, `kaku${run}`, [latin]);
    await page.goto(`/applicants?${new URLSearchParams({ q: "ａｂｃ" })}`);
    await expect(page.getByRole("row").filter({ hasText: wide })).toBeVisible();

    // % _ \ は文字。全員や、似た形の名前には当たらない
    await expectHits(page, `記号${run}`, [symbol, plain]);
    await expectHits(page, `記号${run}%`, []);
    await expectHits(page, `記号${run}_`, []);
    for (const q of ["%", "_", "\\", "a%b", "b_c", "c\\d"]) {
      await page.goto(`/applicants?${new URLSearchParams({ q })}`);
      await expect(page.getByRole("row").filter({ hasText: symbol }), q).toBeVisible();
      await expect(page.getByRole("row").filter({ hasText: plain }), q).toHaveCount(0);
      await expect(page.getByRole("row").filter({ hasText: person }), q).toHaveCount(0);
    }

    // 姓と名、漢字とカナをまたいだ語は当たらない。メールは一覧では探さない
    await expectHits(page, person, []);
    await expectHits(page, `架空${run}太郎`, []);
    await expectHits(page, `太郎カクウ${run}`, []);
    await expectHits(page, `e2e-search-${run}`, []);
  } finally {
    runSeed({ mode: "cleanup", run });
  }
});

test("氏名・メールを更新したら、新しい値で当たる（トリガー）", async ({ page }) => {
  const run = `${Date.now()}u`;
  const { personId } = runSeed<Seeded>({ mode: "seed", run });
  try {
    await expectHits(page, `架空${run}`, [`架空${run} 太郎`]);
    runSeed({ mode: "rename", id: personId, run });
    await expectHits(page, `改姓${run}`, [`改姓${run} 太郎`]);
    await expectHits(page, `架空${run}`, []);
    // 変えていない項目は当たり続ける
    await expectHits(page, `カクウ${run}`, [`改姓${run} 太郎`]);

    await page.goto("/interviews");
    await page.waitForLoadState("networkidle");
    const query = page.getByLabel("応募者を探す");
    const status = page.locator("#candidate_status");
    await query.fill(`${run}-RENAMED`);
    await query.press("Enter");
    await expect(status).toHaveText("1 件見つかりました");
    await query.fill(`${run}-person`);
    await query.press("Enter");
    await expect(status).toHaveText("見つかりませんでした");
  } finally {
    runSeed({ mode: "cleanup", run });
  }
});

test("面接の候補検索は、大文字のメールの一部や複数の語で当たり、記号は文字として扱う", async ({ page }) => {
  const run = `${Date.now()}c`;
  runSeed({ mode: "seed", run });
  try {
    await page.goto("/interviews");
    await page.waitForLoadState("networkidle");
    const query = page.getByLabel("応募者を探す");
    const options = page.getByLabel("候補から選ぶ").locator("option");
    const status = page.locator("#candidate_status");
    const search = async (q: string) => {
      await query.fill(q);
      await query.press("Enter");
    };
    const personLabel = `架空${run} 太郎（e2e-search-${run}-Person@example.com）`;

    await search(`${run.toUpperCase()}-PERSON@EXAMPLE`);
    await expect(options).toHaveText(["選択してください", personLabel]);
    // 語ごとに、氏名かメールのどちらかに含まれればよい（語どうしは AND）
    await search(`太郎　架空${run}`);
    await expect(options).toHaveText(["選択してください", personLabel]);
    await search(`架空${run} PERSON`);
    await expect(options).toHaveText(["選択してください", personLabel]);
    await search(`架空${run} hanako`);
    await expect(status).toHaveText("見つかりませんでした");
    await search(`記号${run} a%b_c\\d`);
    await expect(status).toHaveText("1 件見つかりました");
    for (const q of [`記号${run} %%`, `記号${run} c_Z`, `${run}%`, `${run}_`]) {
      await search(`架空${run}`);
      await expect(status).toHaveText("1 件見つかりました");
      await search(q);
      await expect(status, q).toHaveText("見つかりませんでした");
    }
  } finally {
    runSeed({ mode: "cleanup", run });
  }
});

test("画面に渡す応募者のデータに、検索専用の列は含まれない", async ({ page }) => {
  const run = `${Date.now()}o`;
  const { personId, returnedKeys, stored } = runSeed<Seeded>({ mode: "seed", run });
  try {
    // DB には小文字の値が入っている
    expect(stored).toEqual({
      search_name: `架空${run}\n太郎\nカクウ${run}\n`,
      search_email: `e2e-search-${run}-person@example.com`,
    });
    // 作成・取得・関連の取得・更新の結果には出ない
    const renamed = runSeed<{ returnedKeys: string[] }>({ mode: "rename", id: personId, run });
    for (const keys of [...returnedKeys, renamed.returnedKeys]) {
      expect(keys).toContain("last_name");
      expect(keys.filter((key) => key.startsWith("search_"))).toEqual([]);
    }
    // 画面の応答（クライアントへ渡すデータを含む）にも出ない
    for (const url of [`/applicants?q=${run}`, `/applicants/${personId}`, "/interviews", "/selections", "/line-send"]) {
      const response = await page.request.get(url);
      expect(response.ok(), url).toBe(true);
      expect(await response.text(), url).not.toMatch(/search_(name|email)/);
    }
  } finally {
    runSeed({ mode: "cleanup", run });
  }
});
