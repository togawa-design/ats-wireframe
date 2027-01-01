import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCurrentStaff } from "@/lib/auth";
import { countApplicantsForExport, countOfferAndAcceptanceSelections, iterateApplicantsForExport } from "@/lib/analytics";
import { recordAuditLog } from "@/lib/audit-log";
import { withRateLimit } from "@/lib/rate-limit";
import { createExportJob } from "@/lib/jobs/create";
import { handleExportPost } from "./handle-export";

vi.mock("@/lib/security-log", () => ({ logPermissionDenied: vi.fn(), logSecurityEvent: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getCurrentStaff: vi.fn() }));
vi.mock("@/lib/analytics", async () => ({
  ...(await vi.importActual<typeof import("@/lib/analytics")>("@/lib/analytics")),
  countApplicantsForExport: vi.fn(),
  countOfferAndAcceptanceSelections: vi.fn(),
  iterateApplicantsForExport: vi.fn(),
  iterateOfferAndAcceptanceSelections: vi.fn(),
}));
vi.mock("@/lib/audit-log", () => ({ recordAuditLog: vi.fn() }));
vi.mock("@/lib/rate-limit", async () => (await import("@/lib/rate-limit.mock")).rateLimitMock());
vi.mock("@/lib/jobs/create", () => ({ createExportJob: vi.fn() }));

const KEY = "22222222-2222-4222-8222-222222222222";
const post = (fields: Record<string, string> | null = { idempotency_key: KEY }, kind: "applicants" | "offers" = "applicants") => {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields ?? {})) body.set(k, v);
  return handleExportPost(new Request(`http://localhost/api/export/${kind}`, { method: "POST", ...(fields ? { body } : {}) }), kind);
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("EXPORT_JOB_THRESHOLD", "10");
  vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "recruiter", position_type_access: "sogo" } as never);
  vi.mocked(iterateApplicantsForExport).mockImplementation(async function* () {});
  vi.mocked(createExportJob).mockResolvedValue({ ok: true, jobId: "job-1" });
});
afterEach(() => vi.unstubAllEnvs());

describe("handleExportPost のしきい", () => {
  it.each([0, 9, 10])("%i 件（しきい 10 以下）はその場で CSV。ジョブを作らない", async (count) => {
    vi.mocked(countApplicantsForExport).mockResolvedValue(count);

    const res = await post();

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(createExportJob).not.toHaveBeenCalled();
    expect(recordAuditLog).toHaveBeenCalledWith({ staffId: "staff-1", action: "export", targetType: "applicants" });
  });

  it("しきい＋1 件なら、ジョブを作って 303 で /jobs/<id> へ。その場では読まない", async () => {
    vi.mocked(countApplicantsForExport).mockResolvedValue(11);

    const res = await post();

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/jobs/job-1");
    expect(iterateApplicantsForExport).not.toHaveBeenCalled();
    expect(createExportJob).toHaveBeenCalledWith(
      expect.objectContaining({ id: "staff-1" }),
      expect.objectContaining({ kind: "applicants" }),
      { positionType: "sogo" },
      {},
      KEY
    );
  });

  it("数えるのは しきい＋1 件まで。範囲は本人のもの", async () => {
    vi.mocked(countApplicantsForExport).mockResolvedValue(0);
    await post();
    expect(countApplicantsForExport).toHaveBeenCalledWith("sogo", 11);
  });

  it("内定者は、決まった形の期間だけをジョブに渡す", async () => {
    vi.mocked(countOfferAndAcceptanceSelections).mockResolvedValue(11);

    await post({ idempotency_key: KEY, from: "2026-01-01", to: "x'; drop", extra: "a" }, "offers");

    expect(vi.mocked(createExportJob).mock.calls[0][3]).toEqual({ from: "2026-01-01" });
    expect(vi.mocked(countOfferAndAcceptanceSelections).mock.calls[0]).toEqual([
      { positionType: "sogo", from: new Date("2026-01-01T00:00:00.000+09:00"), to: undefined },
      11,
    ]);
  });
});

describe("handleExportPost で断るとき", () => {
  beforeEach(() => vi.mocked(countApplicantsForExport).mockResolvedValue(1));

  it.each([
    ["フォームでない", null],
    ["ID がない", {}],
    ["ID が UUID でない", { idempotency_key: "abc" }],
  ])("%s なら /analytics?export_error=invalid。数えない・回数を使わない", async (_name, fields) => {
    const res = await post(fields as never);

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/analytics?export_error=invalid");
    expect(countApplicantsForExport).not.toHaveBeenCalled();
    expect(withRateLimit).not.toHaveBeenCalled();
  });

  it("ジョブの作成が回数の制限で断られたら rate_limited", async () => {
    vi.mocked(countApplicantsForExport).mockResolvedValue(11);
    vi.mocked(createExportJob).mockResolvedValue({ ok: false, reason: "rate_limited" });

    const res = await post();

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/analytics?export_error=rate_limited");
  });

  it("別サイトからは、数える前に 403", async () => {
    const res = await handleExportPost(
      new Request("http://localhost/api/export/applicants", { method: "POST", headers: { "sec-fetch-site": "cross-site" } }),
      "applicants"
    );

    expect(res.status).toBe(403);
    expect(countApplicantsForExport).not.toHaveBeenCalled();
    expect(createExportJob).not.toHaveBeenCalled();
  });

  it.each(["rate_limited", "invalid"] as const)("内定者で %s のときは、確かめ済みの期間を付けて戻す", async (reason) => {
    vi.mocked(countOfferAndAcceptanceSelections).mockResolvedValue(11);
    vi.mocked(createExportJob).mockResolvedValue({ ok: false, reason });

    const res = await post({ idempotency_key: KEY, from: "2026-01-01", to: "bad" }, "offers");

    expect(res.headers.get("location")).toBe(`/analytics?from=2026-01-01&export_error=${reason}`);
  });

  it("操作の ID が不正でも、期間は付けて戻す", async () => {
    const res = await post({ from: "2026-01-01", to: "2026-03-31" }, "offers");

    expect(res.headers.get("location")).toBe("/analytics?from=2026-01-01&to=2026-03-31&export_error=invalid");
  });

  it("その場の書き出しが回数の制限なら、期間を付けて戻し、読まない", async () => {
    vi.mocked(countOfferAndAcceptanceSelections).mockResolvedValue(1);
    vi.mocked(withRateLimit).mockResolvedValueOnce({ ok: false });

    const res = await post({ idempotency_key: KEY, to: "2026-03-31" }, "offers");

    expect(res.headers.get("location")).toBe("/analytics?to=2026-03-31&export_error=rate_limited");
  });
});
