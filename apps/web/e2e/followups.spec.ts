import { execSync } from "node:child_process";
import path from "node:path";
import { test, expect } from "@playwright/test";
import { parse } from "csv-parse/sync";

// 選択式の集計（選択肢ごとの count。制限されたスタッフを含む）と、内定者・承諾者の CSV の分割読み。実際の DB で確かめる。データはすべて架空。

function runDb<T>(run: string, mode: "choices" | "iterate" | "seed-pages" | "cleanup"): T {
  return JSON.parse(
    execSync("npx tsx --conditions=react-server e2e/followups.db.ts", {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, FOLLOWUPS_DB: JSON.stringify({ run, mode }) },
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    })
  );
}

test("選択式の件数は、制限されたスタッフでも見てよい応募者の回答だけを数える", async () => {
  const run = `${Date.now()}c`;
  try {
    const out = runDb<{
      results: { name: string; whereIds: string[]; before: [string, number][]; after: [string, number][]; fixed: number[] }[];
      onlySingle: string[];
      onlyMulti: string[];
      textOnly: number;
      empty: number;
    }>(run, "choices");
    for (const r of out.results) {
      expect(r.after, r.name).toEqual(r.before);
    }
    // 手で数えた件数。職種区分の制限があっても、区分が未設定の応募者は数える
    expect(Object.fromEntries(out.results.map((r) => [r.name, r.fixed]))).toEqual({
      "admin both": [12, 12, 12],
      "admin sogo": [8, 8, 8],
      "recruiter gino": [8, 8, 8],
      "viewer both": [12, 12, 12],
      "interviewer both": [3, 3, 3],
      "interviewer sogo": [2, 2, 2],
      "interviewer gino": [2, 2, 2],
      "interviewer 担当なし": [0, 0, 0],
    });
    // 比べる対象が空でないこと（全部 0 件で一致していないか）
    const byName = new Map(out.results.map((r) => [r.name, r]));
    const total = (name: string) => byName.get(name)!.after.reduce((s, [, n]) => s + n, 0);
    expect(byName.get("admin both")!.whereIds).toHaveLength(400);
    expect(byName.get("interviewer 担当なし")!.whereIds).toHaveLength(0);
    expect(total("interviewer sogo")).toBeGreaterThan(0);
    expect(total("interviewer sogo")).toBeLessThan(total("interviewer both"));
    expect(total("admin sogo")).toBeLessThan(total("admin both"));
    expect(out.onlySingle).toEqual(["q1"]);
    expect(out.onlyMulti).toEqual(["q2"]);
    expect(out.textOnly).toBe(0);
    expect(out.empty).toBe(0);
  } finally {
    runDb(run, "cleanup");
  }
});

test("内定者・承諾者の分割読みは、境目・同じ登録日時・書き出し中の削除で抜けも重なりもない", async () => {
  const run = `${Date.now()}i`;
  try {
    const out = runDb<{
      boundaries: { name: string; expected: string[]; runs: { size: number; sizes: number[]; ids: string[] }[] }[];
      deletion: { expected: string[]; seen: string[] };
    }>(run, "iterate");
    // 内定・承諾は 22 名。総合職は 15 名、技能職は 14 名（どちらも区分が未設定の 7 名を含む）
    expect(out.boundaries.map((b) => b.expected.length)).toEqual([22, 15, 14, 10, 0]);
    for (const b of out.boundaries) {
      for (const r of b.runs) {
        expect(r.ids, `${b.name} size=${r.size}`).toEqual(b.expected);
        expect(r.sizes.every((n) => n > 0 && n <= r.size), `${b.name} size=${r.size}`).toBe(true);
      }
    }
    expect(out.deletion.seen).toEqual(out.deletion.expected);
  } finally {
    runDb(run, "cleanup");
  }
});

test("内定者のCSVは1,000件を超えても全件を書き出し、アンケートの詳細は不正な形の回答があっても出る", async ({ page }) => {
  const run = `${Date.now()}p`;
  try {
    const { surveyId, prefix, responses } = runDb<{ surveyId: string; prefix: string; responses: number }>(run, "seed-pages");
    const exportOffers = (from: string, to: string) =>
      page.request.post("/api/export/offers", { form: { idempotency_key: crypto.randomUUID(), from, to } });
    const res = await exportOffers("1998-01-01", "1998-12-31");
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toBe("text/csv; charset=utf-8");
    expect(res.headers()["content-disposition"]).toMatch(/^attachment; filename="offers_\d+\.csv"$/);
    const body = (await res.body()).toString("utf8");
    expect(body.startsWith("\uFEFF姓,名,メールアドレス,学校,ステージ,担当者\r\n")).toBe(true);
    expect(body.endsWith("\r\n")).toBe(false);
    const records = parse(body, { bom: true, columns: true, record_delimiter: "\r\n" }) as Record<string, string>[];
    expect(records).toHaveLength(2005);
    expect(new Set(records.map((r) => r["メールアドレス"])).size).toBe(2005);
    expect(records.find((r) => r["メールアドレス"] === `${prefix}00000@example.com`)!["名"]).toBe('\'=1+1,"行"\r改');

    const empty = await exportOffers("1995-01-01", "1995-01-02");
    expect((await empty.body()).toString("utf8")).toBe("\uFEFF姓,名,メールアドレス,学校,ステージ,担当者");

    await page.goto(`/masters/surveys/${surveyId}`);
    await expect(page.getByText(`回答 ${responses} 名`)).toBeVisible();
    const item = (option: string) => page.getByRole("listitem").filter({ hasText: new RegExp(`^${option}: `) });
    // first は単一選択、last は複数選択
    await expect(item("A").first()).toHaveText("A: 3件");
    await expect(item("A").last()).toHaveText("A: 2件");
    await expect(item("AB").first()).toHaveText("AB: 1件");
    await expect(item("AB").last()).toHaveText("AB: 1件");
    await expect(item("1").first()).toHaveText("1: 0件");
    await expect(item("1").last()).toHaveText("1: 1件");
  } finally {
    runDb(run, "cleanup");
  }
});
