import { randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import path from "node:path";
import { test, expect, type Browser, type BrowserContext } from "@playwright/test";
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getStorage } from "firebase-admin/storage";

// ロール・職種区分ごとに、書類と LINE の画像を渡す相手と、登録リンクを見せる相手を実 DB で確かめる。
// データはすべて架空。書き込み先は E2E 用の DB と Storage エミュレーターだけ。

const BUCKET = "fujiarte-ats-e2e.firebasestorage.app";
const run = `${Date.now()}`;
const lastName = `権限${run}`;
const token = `e2e-access-token-${run}`;
const outboundName = `${randomUUID()}.jpg`;
let sentMessageId = "";
let richMenuId = "";

type Role = "admin" | "recruiter" | "interviewer" | "viewer";
type Access = "sogo" | "gino" | "both";
type Target = "assignedSogo" | "gino" | "unset";

const STAFF: Record<string, { role: Role; access: Access; visible: Target[] }> = {
  admin: { role: "admin", access: "both", visible: ["assignedSogo", "gino", "unset"] },
  recruiterSogo: { role: "recruiter", access: "sogo", visible: ["assignedSogo", "unset"] },
  viewerGino: { role: "viewer", access: "gino", visible: ["gino", "unset"] },
  interviewer: { role: "interviewer", access: "both", visible: ["assignedSogo"] },
  interviewerGino: { role: "interviewer", access: "gino", visible: [] },
};

const contexts: Record<string, BrowserContext> = {};
const applicants = {} as Record<Target, { id: string; messageId: string }>;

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

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }, testInfo) => {
  const baseURL = testInfo.project.use.baseURL!;
  const app = getApps()[0] ?? initializeApp({ projectId: "fujiarte-ats-e2e" });
  const bucket = getStorage(app).bucket(BUCKET);

  const staff = Object.fromEntries(
    Object.entries(STAFF).map(([key, { role, access }]) => [
      key,
      { role, access, email: `e2e-access-${key}-${run}@fujiarte.local`.toLowerCase() },
    ])
  );
  const output = execSync("npx tsx e2e/file-access.seed.ts", {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, FILE_ACCESS_SEED: JSON.stringify({ run, lastName, token, outboundName, staff }) },
    encoding: "utf8",
  });
  const seeded = JSON.parse(output);
  Object.assign(applicants, seeded.applicants);
  sentMessageId = seeded.sentMessageId;
  richMenuId = seeded.richMenuId;

  for (const [key, { email }] of Object.entries(staff)) {
    contexts[key] = await login(browser, baseURL, `access-${key}-${run}`, email);
  }

  await bucket
    .file(`line-outbound/${outboundName}`)
    .save(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), { contentType: "image/jpeg" });
  await bucket
    .file(`rich-menus/${richMenuId}/1.png`)
    .save(Buffer.from([4, 5, 6]), { contentType: "image/png" });

  for (const { id } of Object.values(applicants)) {
    await bucket
      .file(`applicants/${id}/resume-1.pdf`)
      .save(Buffer.from("%PDF-1.4"), { contentType: "application/pdf" });
    // 証明写真の欄に HTML を置き、画面で開かせないことを確かめる
    await bucket
      .file(`applicants/${id}/photo-1.html`)
      .save(Buffer.from("<script></script>"), { contentType: "text/html" });
    await bucket
      .file(`line-messages/${id}/in-1.png`)
      .save(Buffer.from([1, 2, 3]), { contentType: "image/png" });
  }
});

test.afterAll(async () => {
  await Promise.all(Object.values(contexts).map((context) => context.close()));
});

for (const [key, { visible }] of Object.entries(STAFF)) {
  test(`${key}: 見てよい応募者のファイルだけ 200、ほかは 404`, async () => {
    const api = contexts[key].request;
    for (const target of ["assignedSogo", "gino", "unset"] as const) {
      const { id, messageId } = applicants[target];
      const expected = visible.includes(target) ? 200 : 404;
      for (const url of [
        `/api/files/applicants/${id}/resume`,
        `/api/files/applicants/${id}/photo`,
        `/api/files/line-messages/${messageId}`,
      ]) {
        expect((await api.get(url)).status(), `${target} ${url}`).toBe(expected);
      }
    }
  });
}

test("種類ごとのヘッダーと、存在しない ID・未ログインの応答", async ({ playwright, baseURL }) => {
  const api = contexts.admin.request;
  const { id, messageId } = applicants.unset;

  const html = await api.get(`/api/files/applicants/${id}/photo`);
  expect(html.headers()["content-type"]).toBe("application/octet-stream");
  expect(html.headers()["content-disposition"]).toBe("attachment");

  const image = await api.get(`/api/files/line-messages/${messageId}`);
  expect(image.headers()["content-type"]).toBe("image/png");
  expect(image.headers()["content-disposition"]).toBe("inline");
  expect(image.headers()["cache-control"]).toBe("private, no-store");
  expect(image.headers()["x-content-type-options"]).toBe("nosniff");
  expect(image.headers()["content-security-policy"]).toContain("sandbox");

  const unknown = "00000000-0000-0000-0000-000000000000";
  expect((await api.get(`/api/files/applicants/${unknown}/resume`)).status()).toBe(404);
  expect((await api.get(`/api/files/line-messages/${unknown}`)).status()).toBe(404);

  const anonymous = await playwright.request.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });
  expect((await anonymous.get(`/api/files/applicants/${id}/resume`)).status()).toBe(401);
  expect((await anonymous.get(`/api/files/line-messages/${messageId}`)).status()).toBe(401);
  await anonymous.dispose();
});

for (const [key, canSee] of [
  ["admin", true],
  ["recruiterSogo", true],
  ["interviewer", false],
] as const) {
  test(`${key}: 応募者一覧の登録リンクは${canSee ? "見える" : "見えない"}`, async () => {
    const page = await contexts[key].newPage();
    await page.goto(`/applicants?q=${encodeURIComponent(lastName)}`);
    const row = page.getByRole("row").filter({ hasText: `${lastName} assignedSogo` });
    await expect(row).toBeVisible();
    if (canSee) {
      await expect(row.locator("code")).toHaveAttribute("title", new RegExp(`token=${token}$`));
    } else {
      await expect(row.locator("code")).toHaveCount(0);
      await expect(row.getByText("未連携")).toBeVisible();
      // 画面に出さないだけでなく、ページの中身にも含めない
      expect(await page.content()).not.toContain(token);
    }
    await page.close();
  });
}

test("閲覧のみのスタッフには、応募者一覧の登録リンクを含めない", async () => {
  // 閲覧のみ（技能職）には担当の応募者が見えないため、職種区分が未設定の応募者で確かめる
  const page = await contexts.viewerGino.newPage();
  await page.goto(`/applicants?q=${encodeURIComponent(lastName)}`);
  const row = page.getByRole("row").filter({ hasText: `${lastName} unset` });
  await expect(row.getByText("未連携")).toBeVisible();
  await expect(row.locator("code")).toHaveCount(0);
  expect(await page.content()).not.toContain(token);
  await page.close();
});

test("送った画像は認証なしの /api/line-images から取れ、ほかの保存先は読めない", async ({ playwright, baseURL }) => {
  const anonymous = await playwright.request.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });
  const res = await anonymous.get(`/api/line-images/${outboundName}`, { maxRedirects: 0 });
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toBe("image/jpeg");
  expect([...(await res.body())]).toEqual([0xff, 0xd8, 0xff, 0xd9]);

  for (const name of [
    "resume-1.pdf",
    encodeURIComponent(`../applicants/${applicants.unset.id}/resume-1.pdf`),
    `${randomUUID()}.jpg`,
  ]) {
    expect((await anonymous.get(`/api/line-images/${name}`)).status(), name).toBe(404);
  }
  await anonymous.dispose();

  // スタッフの画面では、応募者を見てよいかを確かめる経路から渡す
  const url = `/api/files/line-messages/${sentMessageId}`;
  expect((await contexts.admin.request.get(url)).status()).toBe(200);
  expect((await contexts.interviewer.request.get(url)).status()).toBe(404);
});

test("リッチメニューの画像は、ログインしたスタッフにだけ渡す", async ({ playwright, baseURL }) => {
  const url = `/api/files/rich-menus/${richMenuId}`;
  const res = await contexts.viewerGino.request.get(url);
  expect(res.status()).toBe(200);
  expect([...(await res.body())]).toEqual([4, 5, 6]);

  const anonymous = await playwright.request.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });
  expect((await anonymous.get(url)).status()).toBe(401);
  await anonymous.dispose();

  const page = await contexts.admin.newPage();
  await page.goto(`/masters/rich-menus/${richMenuId}`);
  await expect(page.locator(`img[src="${url}"]`)).toBeVisible();
  await page.close();
});

test("書類を開くと、監査ログに書類出力が残る", async () => {
  const { id } = applicants.gino;
  expect((await contexts.admin.request.get(`/api/files/applicants/${id}/resume`)).status()).toBe(200);
  const page = await contexts.admin.newPage();
  await page.goto("/masters/audit-logs");
  await expect(
    page.getByRole("row").filter({ hasText: id }).filter({ hasText: "書類出力" }).first()
  ).toBeVisible();
  await page.close();
});

test("登録トークンは、同時に 2 回送っても 1 回だけ通り、ほかのトークンも失効し、付け替えられない", async ({ request }) => {
  const register = (registrationToken: string, userId: string) =>
    request.post("/api/line/register", {
      headers: { Authorization: `Bearer e2e:${userId}` },
      data: { token: registrationToken },
    });

  const results = await Promise.all([
    register(`${token}-reg1`, `Ua${run}`),
    register(`${token}-reg1`, `Ub${run}`),
  ]);
  expect(results.map((r) => r.status()).sort()).toEqual([200, 409]);
  // 同じ応募者のもう 1 つのトークンは失効している
  expect((await register(`${token}-reg2`, `Uc${run}`)).status()).toBe(409);
  // 別の応募者への、使用済みの UserId の紐付けは拒む
  const winner = results[0].ok() ? `Ua${run}` : `Ub${run}`;
  expect((await register(`${token}-reg3`, winner)).status()).toBe(409);
  expect((await register(`${token}-reg3`, `Ud${run}`)).status()).toBe(200);
});
