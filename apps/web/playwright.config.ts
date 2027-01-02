import { defineConfig, devices } from "@playwright/test";
import path from "node:path";
import { E2E_DATABASE_URL } from "./e2e/database-url";
import { AUTH_STATE_PATH } from "./e2e/global-setup";
import { E2E_MAINTENANCE_BUCKET } from "./e2e/maintenance-state";

const PORT = 3100;
const baseURL = `http://localhost:${PORT}`;

export default defineConfig({
  testDir: "./e2e",
  // e2e/*.spec.ts(機能ごとのハッピーパス) と e2e/scenarios/*.spec.ts(複数機能を
  // またぐ業務フローのシナリオテスト)の両方を拾う。
  testMatch: "**/*.spec.ts",
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  globalSetup: path.join(__dirname, "e2e/global-setup.ts"),
  use: {
    baseURL,
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "authenticated",
      testIgnore: ["**/invalid-session.spec.ts", "**/export-jobs.spec.ts", "**/maintenance*.spec.ts"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: AUTH_STATE_PATH,
      },
    },
    {
      // 多くのページをまとめて取得するテスト。ほかのテスト（特にカンバンのドラッグ）と同時に動くと
      // サーバーが遅れて、ドラッグが不発になるため、ほかが全部終わってから流す
      name: "after-all",
      // export-jobs は別のサーバーを起動し、応募者も削除するので、ほかの書き出しと同時に流さない
      testMatch: ["**/invalid-session.spec.ts", "**/export-jobs.spec.ts"],
      dependencies: ["authenticated"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: AUTH_STATE_PATH,
      },
    },
    {
      // メンテナンスを入にするとほかのテストが全部 503 になるので、一番最後に単独で流す
      name: "maintenance",
      testMatch: ["**/maintenance.spec.ts", "**/maintenance-bypass.spec.ts", "**/maintenance-forms.spec.ts"],
      dependencies: ["after-all"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: AUTH_STATE_PATH,
      },
    },
  ],
  webServer: {
    command: `npm run build && npm run start -- -p ${PORT}`,
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      // 本番（Cloud Run）と同じ UTC で動かす。日本時間の端末でも、時差の扱いの誤りを見逃さないため
      TZ: "UTC",
      DATABASE_URL: E2E_DATABASE_URL,
      // 確認用の通しの入口は、Origin がこの値と一致する POST だけを受け付ける（ADR-0004）
      PUBLIC_APP_ORIGIN: baseURL,
      FIREBASE_AUTH_EMULATOR_HOST: process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "localhost:9099",
      FIREBASE_STORAGE_EMULATOR_HOST:
        process.env.FIREBASE_STORAGE_EMULATOR_HOST ?? "localhost:9199",
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: "fujiarte-ats-e2e",
      FIREBASE_STORAGE_BUCKET: "fujiarte-ats-e2e.firebasestorage.app",
      // 実際のLINEチャネルには絶対に送信しない(line-send.spec.ts等が前提とする
      // 「E2E環境には本物のLINEチャネルが無い」を、手元シェルの環境変数に左右されず
      // 保証するため明示的に空にする)。
      LINE_CHANNEL_ACCESS_TOKEN: "",
      LINE_CHANNEL_SECRET: "",
      // メンテナンスの状態はエミュレーターに置き、切り替えがすぐ届くように保持を短くする（ADR-0004）
      MAINTENANCE_STATE_BUCKET: E2E_MAINTENANCE_BUCKET,
      MAINTENANCE_STATE_CACHE_MS: "1000",
    },
  },
});
