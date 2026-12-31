import { afterEach, describe, expect, it, vi } from "vitest";
import { register } from "./instrumentation";

afterEach(() => vi.unstubAllEnvs());

describe("起動時の確認", () => {
  const env = (vars: Record<string, string>) => {
    for (const name of ["NEXT_RUNTIME", "JOBS_QUEUE_MODE", "FIREBASE_AUTH_EMULATOR_HOST", "K_SERVICE"]) vi.stubEnv(name, vars[name] ?? "");
  };

  it.each([
    [{ NEXT_RUNTIME: "nodejs", JOBS_QUEUE_MODE: "direct" }],
    [{ NEXT_RUNTIME: "nodejs", JOBS_QUEUE_MODE: "direct", FIREBASE_AUTH_EMULATOR_HOST: "localhost:9099", K_SERVICE: "web" }],
  ])("本番の設定で direct が選ばれていたら起動を止める (%j)", async (vars) => {
    env(vars);
    await expect(register()).rejects.toThrow("エミュレーター");
  });

  it.each(["MAINTENANCE_STATE_BUCKET", "LINE_INBOX_BUCKET"])("本番で %s が欠けていたら起動を止める", async (missing) => {
    env({ NEXT_RUNTIME: "nodejs", K_SERVICE: "web" });
    vi.stubEnv("MAINTENANCE_STATE_BUCKET", "state-b");
    vi.stubEnv("LINE_INBOX_BUCKET", "inbox-b");
    vi.stubEnv(missing, "");
    await expect(register()).rejects.toThrow(missing);
  });

  it.each([
    [{ NEXT_RUNTIME: "nodejs" }],
    [{ NEXT_RUNTIME: "nodejs", JOBS_QUEUE_MODE: "direct", FIREBASE_AUTH_EMULATOR_HOST: "localhost:9099" }],
    [{ NEXT_RUNTIME: "edge", JOBS_QUEUE_MODE: "direct" }],
  ])("それ以外は起動する (%j)", async (vars) => {
    env(vars);
    await expect(register()).resolves.toBeUndefined();
  });
});
