import { execSync } from "node:child_process";
import path from "node:path";
import { test, expect, type Browser, type BrowserContext, type Page, type Request } from "@playwright/test";
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { dragCardToStage } from "./drag";

// 更新の操作（Server Action）は、画面にボタンが無くても直接呼べる。管理者の画面が送る要求を
// 送らせずに控え、見てはいけないスタッフの Cookie で送り直して、DB が変わらないことを確かめる。
// 同じ要求を管理者が送れば変わることも確かめる（送り直しの仕方が正しいことの確認）。
// データはすべて架空。書き込み先は E2E 用の DB だけ。

const run = `${Date.now()}`;

const STAFF = {
  recruiterGino: { role: "recruiter", access: "gino" },
  recruiterSogo: { role: "recruiter", access: "sogo" },
  interviewer: { role: "interviewer", access: "both" },
  viewer: { role: "viewer", access: "both" },
} as const;

type Applicant = { id: string; selectionId: string; name: string };
type State = Record<
  string,
  { stageId: string; result: string; callLogs: number; tokens: number; interviewerIds: string[] }
>;
type Captured = { url: string; headers: Record<string, string>; body: Buffer };

let seeded: {
  staffIds: Record<keyof typeof STAFF, string>;
  applicants: Record<"sogo" | "unset" | "removable", Applicant>;
  surveyId: string;
  stageIds: string[];
  otherStageId: string;
};
const contexts = {} as Record<keyof typeof STAFF, BrowserContext>;

function runSeed<T>(input: object): T {
  return JSON.parse(
    execSync("npx tsx e2e/update-access.seed.ts", {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, UPDATE_ACCESS_SEED: JSON.stringify(input) },
      encoding: "utf8",
    })
  );
}

const state = () =>
  runSeed<State>({ mode: "state", applicantIds: Object.values(seeded.applicants).map((a) => a.id) });

async function login(browser: Browser, baseURL: string, uid: string, email: string) {
  const app = getApps()[0] ?? initializeApp({ projectId: "fujiarte-ats-e2e" });
  await getAuth(app).createUser({ uid, email, emailVerified: true });
  const customToken = await getAuth(app).createCustomToken(uid);
  const exchanged = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const { idToken } = (await exchanged.json()) as { idToken: string };
  const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
  const res = await context.request.post("/api/auth/session", { data: { idToken } });
  expect(res.ok()).toBeTruthy();
  const [name, value] = res.headers()["set-cookie"].split(";")[0].split("=");
  await context.addCookies([{ name, value, domain: new URL(baseURL).hostname, path: "/" }]);
  return context;
}

/** 画面の操作が送る Server Action の要求を、サーバーに届けずに控える。 */
async function capture(page: Page, operate: () => Promise<unknown>): Promise<Captured> {
  let captured: Request | undefined;
  await page.route("**/*", async (route) => {
    const request = route.request();
    if (request.method() === "POST" && request.headers()["next-action"]) {
      captured = request;
      await route.abort();
    } else {
      await route.continue();
    }
  });
  await operate();
  await expect.poll(() => !!captured).toBe(true);
  await page.unroute("**/*");
  const headers = { ...(await captured!.allHeaders()) };
  // Cookie は送り直す側のものを使う
  for (const name of Object.keys(headers)) {
    if (name.startsWith(":") || ["cookie", "content-length", "host"].includes(name)) delete headers[name];
  }
  return { url: captured!.url(), headers, body: captured!.postDataBuffer()! };
}

async function send(context: BrowserContext, { url, headers, body }: Captured) {
  const res = await context.request.post(url, { headers, data: body, maxRedirects: 0 });
  await res.body();
  return res;
}

/** 要求の本文の中の値を差し替える（差し替える値が無ければ失敗させる）。 */
function replaceBody(captured: Captured, from: string, to: string): Captured {
  const body = captured.body.toString("utf8");
  expect(body).toContain(from);
  return { ...captured, body: Buffer.from(body.replaceAll(from, to)) };
}

/** ハイドレートの前に操作すると Server Action が飛ばないため、通信が落ち着くまで待つ。 */
async function open(page: Page, url: string) {
  await page.goto(url);
  await page.waitForLoadState("networkidle");
}

async function openList(page: Page) {
  await open(page, "/selections");
  await page.getByRole("link", { name: "リスト" }).click();
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }, testInfo) => {
  const baseURL = testInfo.project.use.baseURL!;
  const staff = Object.fromEntries(
    Object.entries(STAFF).map(([key, value]) => [
      key,
      { ...value, email: `e2e-update-${key}-${run}@fujiarte.local`.toLowerCase() },
    ])
  );
  seeded = runSeed({ mode: "seed", run, staff });
  for (const [key, { email }] of Object.entries(staff)) {
    contexts[key as keyof typeof STAFF] = await login(browser, baseURL, `update-${key}-${run}`, email);
  }
});

test.afterAll(async () => {
  await Promise.all(Object.values(contexts).map((context) => context.close()));
});

/** 控えた要求が、拒否されるスタッフでは何も変えず、管理者では変えることを確かめる。 */
async function expectOnlyAdminCan(
  admin: BrowserContext,
  denied: BrowserContext,
  captured: Captured,
  changed: (after: State) => void
) {
  const before = state();
  expect((await send(denied, captured)).status()).toBeGreaterThanOrEqual(400);
  expect(state()).toEqual(before);

  expect((await send(admin, captured)).status()).toBe(200);
  changed(state());
}

test("別の職種区分の採用担当は、選考のステージと結果を変えられない", async ({ page, context }) => {
  const { sogo } = seeded.applicants;
  const row = page.getByRole("row").filter({ hasText: sogo.name });

  await openList(page);
  const advance = await capture(page, () => row.getByRole("button", { name: "次のステージへ" }).click());
  await expectOnlyAdminCan(context, contexts.recruiterGino, advance, (after) =>
    expect(after[sogo.id].stageId).toBe(seeded.stageIds[1])
  );

  await openList(page);
  const result = await capture(page, () => row.locator("select").selectOption("passed"));
  await expectOnlyAdminCan(context, contexts.recruiterGino, result, (after) =>
    expect(after[sogo.id].result).toBe("passed")
  );
});

test("一括登録は、見てはいけない応募者が 1 人でも混ざると全部拒否する", async ({ page, context }) => {
  const { sogo, unset } = seeded.applicants;
  await openList(page);
  for (const { name } of [sogo, unset]) {
    await page.getByRole("checkbox", { name: `${name}を選択` }).check();
  }
  await page.getByLabel("一括変更後の結果").selectOption("failed");
  const bulk = await capture(page, () =>
    page.getByRole("button", { name: "選択した応募者に一括適用" }).click()
  );

  await expectOnlyAdminCan(context, contexts.recruiterGino, bulk, (after) => {
    expect(after[sogo.id].result).toBe("failed");
    expect(after[unset.id].result).toBe("failed");
  });
});

test("カンバンの移動は、別の職種区分からも、別のフローのステージへもできない", async ({ page, context }) => {
  const { unset, sogo } = seeded.applicants;
  await open(page, "/selections");
  const move = await capture(page, () => dragCardToStage(page, unset.name, "書類選考"));
  const before = state();

  // 移動先だけを別のフローのステージに差し替える（管理者でも拒否）
  const otherFlow = replaceBody(move, seeded.stageIds[1], seeded.otherStageId);
  expect((await send(context, otherFlow)).status()).toBeGreaterThanOrEqual(400);
  // 対象を別の職種区分の応募者に差し替える
  const forSogo = replaceBody(move, unset.selectionId, sogo.selectionId);
  expect((await send(contexts.recruiterGino, forSogo)).status()).toBeGreaterThanOrEqual(400);
  expect(state()).toEqual(before);

  expect((await send(context, move)).status()).toBe(200);
  expect(state()[unset.id].stageId).toBe(seeded.stageIds[1]);
});

test("閲覧のみは CSV を書き出せず、ボタンも出ない", async ({ page }) => {
  for (const url of ["/api/export/applicants", "/api/export/offers"]) {
    const form = { idempotency_key: crypto.randomUUID() };
    expect((await contexts.viewer.request.post(url, { form })).status(), url).toBe(403);
    expect((await contexts.recruiterGino.request.post(url, { form })).status(), url).toBe(200);
  }
  const viewerPage = await contexts.viewer.newPage();
  await viewerPage.goto("/analytics");
  await expect(viewerPage.getByRole("heading", { name: "分析・レポート" })).toBeVisible();
  await expect(viewerPage.getByRole("button", { name: /CSV で書き出す/ })).toHaveCount(0);
  await viewerPage.close();

  await page.goto("/analytics");
  await expect(page.getByRole("button", { name: /CSV で書き出す/ })).toHaveCount(2);
});

test("アンケートの詳細は、見てよい応募者の回答だけを出す", async ({ page }) => {
  const url = `/masters/surveys/${seeded.surveyId}`;
  const restricted = await contexts.recruiterGino.newPage();
  await restricted.goto(url);
  await expect(restricted.getByText(`回答-unset${run}`)).toBeVisible();
  await expect(restricted.getByText("回答 1 名／送信 1 名")).toBeVisible();
  // 画面に出さないだけでなく、ページの中身にも含めない
  expect(await restricted.content()).not.toContain(`回答-sogo${run}`);
  await restricted.close();

  await page.goto(url);
  await expect(page.getByText(`回答-sogo${run}`)).toBeVisible();
  await expect(page.getByText("回答 2 名／送信 2 名")).toBeVisible();
});

test("アンケートの一覧の送信数・回答数は、見てよい応募者の分だけを数える", async ({ page }) => {
  const expectCounts = async (target: Page, title: string, sent: string, answered: string) => {
    const cells = target.getByRole("row").filter({ has: target.getByRole("link", { name: title, exact: true }) }).getByRole("cell");
    // タイトル・ステータス・質問数・送信数・回答数
    await expect(cells.nth(3)).toHaveText(sent);
    await expect(cells.nth(4)).toHaveText(answered);
  };
  const both = `権限アンケート${run}`;
  const sogoOnly = `総合職のみアンケート${run}`;

  for (const [key, counts] of [
    ["recruiterGino", ["1", "0"]],
    ["interviewer", ["1", "0"]], // 担当は unset だけ
    ["viewer", ["2", "1"]],
  ] as const) {
    const staffPage = await contexts[key].newPage();
    await staffPage.goto("/masters/surveys");
    await expectCounts(staffPage, both, counts[0], counts[0]);
    await expectCounts(staffPage, sogoOnly, counts[1], counts[1]);
    await staffPage.close();
  }

  await page.goto("/masters/surveys");
  await expectCounts(page, both, "2", "2");
  await expectCounts(page, sogoOnly, "1", "1");
});

test("新規登録フォームの職種区分は、扱える区分だけを選べる", async ({ page }) => {
  const options = (target: Page) =>
    target.getByRole("form", { name: "新規応募者登録フォーム" }).locator('select[name="position_type"] option');

  for (const [key, labels] of [
    ["recruiterGino", ["(未設定)", "技能職"]],
    ["recruiterSogo", ["(未設定)", "総合職"]],
  ] as const) {
    const staffPage = await contexts[key].newPage();
    await staffPage.goto("/applicants");
    await expect(options(staffPage)).toHaveText([...labels]);
    await staffPage.close();
  }

  await page.goto("/applicants");
  await expect(options(page)).toHaveText(["(未設定)", "総合職", "技能職"]);
});

test("別の職種区分の採用担当は、架電の記録・登録リンクの発行・削除ができない", async ({ page, context }) => {
  const { sogo, removable } = seeded.applicants;
  await open(page, `/applicants/${sogo.id}`);
  const form = page.getByRole("form", { name: "架電履歴の登録フォーム" });
  await form.getByLabel("架電日時").fill("2027-01-15T10:00");
  const callLog = await capture(page, () => form.getByRole("button", { name: "記録を追加" }).click());
  await expectOnlyAdminCan(context, contexts.recruiterGino, callLog, (after) =>
    expect(after[sogo.id].callLogs).toBe(1)
  );

  const list = `/applicants?q=${encodeURIComponent(sogo.name.split(" ")[1])}`;
  const row = page.getByRole("row").filter({ hasText: sogo.name });
  await open(page, list);
  const issue = await capture(page, () => row.getByRole("button", { name: "登録リンクを発行" }).click());
  await expectOnlyAdminCan(context, contexts.recruiterGino, issue, (after) =>
    expect(after[sogo.id].tokens).toBe(1)
  );

  await open(page, `/applicants?q=${encodeURIComponent(removable.name.split(" ")[1])}`);
  const removableRow = page.getByRole("row").filter({ hasText: removable.name });
  page.once("dialog", (dialog) => dialog.accept());
  const remove = await capture(page, () => removableRow.getByRole("button", { name: "削除" }).click());
  expect(state()[removable.id].tokens).toBe(1);
  await expectOnlyAdminCan(context, contexts.recruiterGino, remove, (after) =>
    expect(after[removable.id]).toBeUndefined()
  );
});

test("面接官は、担当の応募者だけが見え、自分の面接だけを記録できる", async ({ page, context }) => {
  const { unset } = seeded.applicants;
  // 担当ではない応募者（管理者が作る）
  await open(page, "/applicants");
  const otherName = `担当外${run}`;
  const createForm = page.getByRole("form", { name: "新規応募者登録フォーム" });
  await createForm.getByLabel("姓").fill("更新権限");
  await createForm.getByLabel("名").fill(otherName);
  await createForm.getByLabel("メールアドレス").fill(`e2e-update-other-${run}@example.com`);
  await createForm.getByRole("button", { name: "登録", exact: true }).click();
  await expect(page.getByRole("row").filter({ hasText: otherName })).toBeVisible();

  const own = await contexts.interviewer.newPage();
  await own.goto("/interviews");
  await own.waitForLoadState("networkidle");
  const unsetLabel = `${unset.name}（e2e-update-unset-${run}@example.com）`;
  const otherLabel = `更新権限 ${otherName}（e2e-update-other-${run}@example.com）`;
  // 担当の応募者だけが候補に出る（同じ姓で探しても、担当外は出ない）
  await own.getByLabel("応募者を探す").fill("更新権限");
  await expect(own.getByLabel("候補から選ぶ").locator("option")).toHaveText([
    "選択してください",
    unsetLabel,
  ]);
  await expect(own.getByLabel("面接官").locator("option")).toHaveText([
    "選択してください",
    `interviewer${run}`,
  ]);
  await own.close();

  // 管理者の画面の要求（面接官は管理者自身）を控え、面接官が送る
  await open(page, "/interviews");
  const query = page.getByLabel("応募者を探す");
  const candidate = page.getByLabel("候補から選ぶ");
  const search = await capture(page, () => query.fill(otherName));
  // 探す操作を直接呼んでも、閲覧のみ・担当でない面接官には候補が返らない
  expect(await (await send(context, search)).text()).toContain(otherLabel);
  for (const [other, expected] of [
    [contexts.viewer, "面接を記録する権限がありません"],
    [contexts.interviewer, '"candidates":[]'],
  ] as const) {
    const res = await send(other, search);
    expect(res.status()).toBe(200);
    const body = await res.text();
    expect(body).toContain(expected);
    expect(body).not.toContain(`e2e-update-other-${run}`);
  }

  await open(page, "/interviews");
  await query.fill(otherName);
  await expect(candidate.locator("option")).toHaveText(["選択してください", otherLabel]);
  const otherSelectionId = await candidate.locator("option", { hasText: otherName }).getAttribute("value");
  await query.fill(`unset${run}`);
  await expect(candidate.locator("option")).toHaveText(["選択してください", unsetLabel]);
  await candidate.selectOption({ label: unsetLabel });
  await page.getByLabel("面接官").selectOption({ label: "E2Eテストスタッフ" });
  await page.getByLabel("面接日時").fill("2027-01-15T10:00");
  const create = await capture(page, () =>
    page.getByRole("button", { name: "登録", exact: true }).click()
  );

  // 担当外の選考に差し替えると拒否される
  const forged = replaceBody(create, unset.selectionId, otherSelectionId!);
  expect((await send(contexts.interviewer, forged)).status()).toBeGreaterThanOrEqual(400);
  await page.goto("/interviews");
  await expect(page.getByRole("row").filter({ hasText: otherName })).toHaveCount(0);

  // 担当の応募者には記録できるが、面接官は自分になる
  expect((await send(contexts.interviewer, create)).status()).toBe(200);
  expect(state()[unset.id].interviewerIds).toEqual([seeded.staffIds.interviewer]);
});
