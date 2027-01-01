// メンテナンスの状態（ADR-0004）を E2E で切り替える道具。書き込み先は Storage エミュレーターだけ。
import { execFileSync } from "node:child_process";
import path from "node:path";
import { getApps, initializeApp } from "firebase-admin/app";
import { getStorage } from "firebase-admin/storage";

export const E2E_MAINTENANCE_BUCKET = "fujiarte-ats-e2e-maintenance";
const cwd = path.join(__dirname, "..");

function requireEmulator() {
  const host = process.env.FIREBASE_STORAGE_EMULATOR_HOST;
  if (!host || !/^(localhost|127\.0\.0\.1):\d+$/.test(host)) {
    throw new Error("手元の Storage エミュレーターが必要です（`npm run test:e2e` で実行してください）");
  }
}

export function stateFile(bucket = E2E_MAINTENANCE_BUCKET) {
  requireEmulator();
  const app = getApps()[0] ?? initializeApp({ projectId: "fujiarte-ats-e2e" });
  return getStorage(app).bucket(bucket).file("state.json");
}

export async function writeRawState(text: string, bucket = E2E_MAINTENANCE_BUCKET) {
  await stateFile(bucket).save(text, { resumable: false, contentType: "application/json" });
}

/** 切り替えのコマンドを、本物のスクリプトでエミュレーターに向けて実行する。失敗すれば例外 */
export function maintenanceCli(args: string[], bucket = E2E_MAINTENANCE_BUCKET): string {
  requireEmulator();
  return execFileSync("npx", ["tsx", "scripts/maintenance.ts", ...args, "--bucket", bucket], {
    cwd,
    env: { ...process.env, NEXT_PUBLIC_FIREBASE_PROJECT_ID: "fujiarte-ats-e2e" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}
