import { beforeEach, describe, expect, it, vi } from "vitest";
import { logAuthFailed } from "@/lib/security-log";
import { verifyJobsCaller } from "@/lib/jobs/oidc";
import { runSweep } from "@/lib/jobs/sweeper";
import { POST } from "./route";

vi.mock("@/lib/security-log", () => ({ logAuthFailed: vi.fn() }));
vi.mock("@/lib/jobs/oidc", () => ({ verifyJobsCaller: vi.fn() }));
vi.mock("@/lib/jobs/sweeper", () => ({ runSweep: vi.fn() }));

const post = () => POST(new Request("http://localhost/api/jobs/sweep", { method: "POST" }));

beforeEach(() => vi.clearAllMocks());

describe("POST /api/jobs/sweep", () => {
  it.each(["not_configured", "token_missing", "token_invalid", "caller_mismatch"] as const)("%s は 401 で、掃除しない", async (reason) => {
    vi.mocked(verifyJobsCaller).mockResolvedValue({ ok: false, reason });

    expect((await post()).status).toBe(401);
    expect(logAuthFailed).toHaveBeenCalledWith({ reason, targetType: "/api/jobs/sweep" });
    expect(runSweep).not.toHaveBeenCalled();
  });

  it("認証できたら掃除して、件数を 200 で返す", async () => {
    vi.mocked(verifyJobsCaller).mockResolvedValue({ ok: true });
    vi.mocked(runSweep).mockResolvedValue({ resumed: 1, failed: 2, filesDeleted: 3, cancelled: 0, recipientsDeleted: 0 });

    const res = await post();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ resumed: 1, failed: 2, filesDeleted: 3, cancelled: 0, recipientsDeleted: 0 });
  });
});
