import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyJobsCaller } from "./oidc";

const verifyIdToken = vi.hoisted(() => vi.fn());
vi.mock("google-auth-library", () => ({
  OAuth2Client: class {
    verifyIdToken = verifyIdToken;
  },
}));

const AUDIENCE = "https://ats.example.com/jobs";
const CALLER = "invoker@example.iam.gserviceaccount.com";
const request = (authorization?: string) =>
  new Request("http://attacker.example/api/jobs/worker", { method: "POST", headers: authorization ? { authorization } : {} });
const ticket = (payload: object | undefined) => ({ getPayload: () => payload });
const good = { iss: "https://accounts.google.com", email: CALLER, email_verified: true };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("JOBS_OIDC_AUDIENCE", AUDIENCE);
  vi.stubEnv("JOBS_INVOKER_SERVICE_ACCOUNT", CALLER);
  verifyIdToken.mockResolvedValue(ticket(good));
});
afterEach(() => vi.unstubAllEnvs());

describe("verifyJobsCaller", () => {
  it.each(["JOBS_OIDC_AUDIENCE", "JOBS_INVOKER_SERVICE_ACCOUNT"])("%s がなければ not_configured（空白だけも同じ）", async (name) => {
    for (const value of ["", "  "]) {
      vi.stubEnv(name, value);
      await expect(verifyJobsCaller(request("Bearer a.b.c"))).resolves.toEqual({ ok: false, reason: "not_configured" });
    }
    expect(verifyIdToken).not.toHaveBeenCalled();
  });

  it.each([undefined, "Basic abc", "Bearer ", "Bearer a b", "bearer a.b.c"])("見出しが %j なら token_missing", async (header) => {
    await expect(verifyJobsCaller(request(header))).resolves.toEqual({ ok: false, reason: "token_missing" });
    expect(verifyIdToken).not.toHaveBeenCalled();
  });

  it("audience は設定値を渡す（リクエストの Host から作らない）", async () => {
    await expect(verifyJobsCaller(request("Bearer a.b.c"))).resolves.toEqual({ ok: true });
    expect(verifyIdToken).toHaveBeenCalledWith({ idToken: "a.b.c", audience: AUDIENCE });
  });

  it("iss は https なしの形も受け付ける", async () => {
    verifyIdToken.mockResolvedValue(ticket({ ...good, iss: "accounts.google.com" }));
    await expect(verifyJobsCaller(request("Bearer a.b.c"))).resolves.toEqual({ ok: true });
  });

  it("署名・期限・audience の確認が失敗したら token_invalid", async () => {
    verifyIdToken.mockRejectedValue(new Error("Wrong recipient"));
    await expect(verifyJobsCaller(request("Bearer a.b.c"))).resolves.toEqual({ ok: false, reason: "token_invalid" });
  });

  it.each([
    ["payload がない", undefined],
    ["iss がない", { ...good, iss: undefined }],
    ["iss が Google でない", { ...good, iss: "https://accounts.google.com.evil.example" }],
  ])("%s なら token_invalid", async (_name, payload) => {
    verifyIdToken.mockResolvedValue(ticket(payload));
    await expect(verifyJobsCaller(request("Bearer a.b.c"))).resolves.toEqual({ ok: false, reason: "token_invalid" });
  });

  it.each([
    ["呼び出し元が違う", { ...good, email: "other@example.iam.gserviceaccount.com" }],
    ["email がない", { ...good, email: undefined }],
    ["email_verified が false", { ...good, email_verified: false }],
    ["email_verified がない", { ...good, email_verified: undefined }],
    ["email_verified が文字列", { ...good, email_verified: "true" }],
  ])("%s なら caller_mismatch", async (_name, payload) => {
    verifyIdToken.mockResolvedValue(ticket(payload));
    await expect(verifyJobsCaller(request("Bearer a.b.c"))).resolves.toEqual({ ok: false, reason: "caller_mismatch" });
  });
});
