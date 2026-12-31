import { beforeEach, describe, expect, it, vi } from "vitest";
import { logAuthFailed } from "@/lib/security-log";
import { verifyJobsCaller } from "@/lib/jobs/oidc";
import { runJobStep } from "@/lib/jobs/runner";
import { POST } from "./route";

vi.mock("@/lib/security-log", () => ({ logAuthFailed: vi.fn() }));
vi.mock("@/lib/jobs/oidc", () => ({ verifyJobsCaller: vi.fn() }));
vi.mock("@/lib/jobs/runner", () => ({ runJobStep: vi.fn() }));

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const post = (body: unknown) =>
  POST(new Request("http://localhost/api/jobs/worker", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(verifyJobsCaller).mockResolvedValue({ ok: true });
  vi.mocked(runJobStep).mockResolvedValue("done");
});

describe("POST /api/jobs/worker", () => {
  it("認証に失敗したら 401・auth.failed で、何も動かさない", async () => {
    vi.mocked(verifyJobsCaller).mockResolvedValue({ ok: false, reason: "token_missing" });

    const res = await post({ jobId: JOB_ID, seq: 0 });

    expect(res.status).toBe(401);
    expect(logAuthFailed).toHaveBeenCalledWith({ reason: "token_missing", targetType: "/api/jobs/worker" });
    expect(runJobStep).not.toHaveBeenCalled();
  });

  it.each([
    ["done", 200],
    ["skipped", 200],
    ["busy", 503],
    ["retry", 500],
  ] as const)("%s は %i", async (result, status) => {
    vi.mocked(runJobStep).mockResolvedValue(result);

    const res = await post({ jobId: JOB_ID, seq: 3, attempt: 1 });

    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ result });
    expect(runJobStep).toHaveBeenCalledWith(JOB_ID, 3);
  });

  it.each([
    ["JSON でない", "not json"],
    ["null", null],
    ["ID が UUID でない", { jobId: "1", seq: 0 }],
    ["seq がない", { jobId: JOB_ID }],
    ["seq が文字列", { jobId: JOB_ID, seq: "0" }],
    ["seq が負", { jobId: JOB_ID, seq: -1 }],
    ["seq が小数", { jobId: JOB_ID, seq: 0.5 }],
  ])("形の違うタスク（%s）は再試行させず 200 で、動かさない", async (_name, body) => {
    const res = await post(body);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "skipped" });
    expect(runJobStep).not.toHaveBeenCalled();
  });
});
