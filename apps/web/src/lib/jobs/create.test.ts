import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { logSecurityEvent } from "@/lib/security-log";
import { recordAuditLog } from "@/lib/audit-log";
import { withRateLimit } from "@/lib/rate-limit";
import { EXPORT_DEFINITIONS } from "@/lib/export/definitions";
import { enqueueJobStep } from "./queue";
import { createExportJob } from "./create";

vi.mock("@/lib/prisma", () => ({ prisma: mockDeep<PrismaClient>() }));
vi.mock("@/lib/security-log", () => ({ logSecurityEvent: vi.fn() }));
vi.mock("@/lib/audit-log", () => ({ recordAuditLog: vi.fn() }));
vi.mock("@/lib/rate-limit", async () => (await import("@/lib/rate-limit.mock")).rateLimitMock());
vi.mock("./queue", () => ({ enqueueJobStep: vi.fn() }));

const db = prisma as unknown as DeepMockProxy<PrismaClient>;
const staff = { id: "staff-1", role: "recruiter" };
const KEY = "22222222-2222-4222-8222-222222222222";
const scope = { positionType: null };
const create = () => createExportJob(staff, EXPORT_DEFINITIONS.applicants, scope, {}, KEY);
const found = (id: string, extra: object = {}) => ({ id, type: "export_applicants", params: {}, ...extra }) as never;
const p2002 = () => new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "x" });

beforeEach(() => {
  vi.clearAllMocks();
  mockReset(db);
  db.backgroundJob.findUnique.mockResolvedValue(null);
  db.backgroundJob.create.mockResolvedValue({ id: "job-1", next_seq: 0, attempts: 0 } as never);
  vi.mocked(enqueueJobStep).mockResolvedValue(undefined);
});

describe("createExportJob", () => {
  it("行と監査ログ（export）を書いて、ID と通し番号だけを積む", async () => {
    await expect(create()).resolves.toEqual({ ok: true, jobId: "job-1" });

    expect(db.backgroundJob.create.mock.calls[0][0].data).toEqual({
      type: "export_applicants",
      created_by: "staff-1",
      idempotency_key: KEY,
      params: {},
      scope,
    });
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: "staff-1",
      action: "export",
      targetType: "applicants",
      targetId: "job-1",
      afterValue: { kind: "job" },
    });
    expect(enqueueJobStep).toHaveBeenCalledWith({ jobId: "job-1", seq: 0, attempt: 0 }, "export_applicants");
  });

  it("同じ操作の ID なら同じジョブを返す（回数を使わず、作らず、積まない）", async () => {
    db.backgroundJob.findUnique.mockResolvedValue(found("job-0"));

    await expect(create()).resolves.toEqual({ ok: true, jobId: "job-0" });

    expect(db.backgroundJob.findUnique.mock.calls[0][0].where).toEqual({
      created_by_idempotency_key: { created_by: "staff-1", idempotency_key: KEY },
    });
    expect(withRateLimit).not.toHaveBeenCalled();
    expect(db.backgroundJob.create).not.toHaveBeenCalled();
    expect(enqueueJobStep).not.toHaveBeenCalled();
  });

  it("同時の 2 回目（P2002）は、先に作られたジョブを返し、積まない", async () => {
    db.backgroundJob.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(found("job-first"));
    db.backgroundJob.create.mockRejectedValue(p2002());

    await expect(create()).resolves.toEqual({ ok: true, jobId: "job-first" });
    expect(enqueueJobStep).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
  });

  it("P2002 でも先のジョブが無ければ、例外のまま", async () => {
    db.backgroundJob.create.mockRejectedValue(p2002());
    await expect(create()).rejects.toThrow("dup");
  });

  it("ほかの例外はそのまま投げる", async () => {
    db.backgroundJob.create.mockRejectedValue(new Error("db down"));
    await expect(create()).rejects.toThrow("db down");
    expect(enqueueJobStep).not.toHaveBeenCalled();
  });

  it("回数の制限で断られたら rate_limited で、積まない", async () => {
    vi.mocked(withRateLimit).mockResolvedValueOnce({ ok: false });

    await expect(create()).resolves.toEqual({ ok: false, reason: "rate_limited" });
    expect(enqueueJobStep).not.toHaveBeenCalled();
  });

  it("積めなくてもジョブは返し、job.enqueue_failed を ERROR で出す（例外の文は出さない）", async () => {
    vi.mocked(enqueueJobStep).mockRejectedValue(new Error("token abc"));

    await expect(create()).resolves.toEqual({ ok: true, jobId: "job-1" });

    expect(logSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: "job.enqueue_failed", severity: "ERROR", result: "failure", jobId: "job-1", jobType: "export_applicants" })
    );
    expect(JSON.stringify(vi.mocked(logSecurityEvent).mock.calls)).not.toContain("abc");
  });

  it.each([
    ["種類が違う", { type: "export_offers" }, {}],
    ["from が違う", { params: { from: "2026-01-01" } }, {}],
    ["to が違う", { params: {} }, { to: "2026-02-01" }],
  ])("同じ操作の ID でも%sなら invalid（前のジョブに移さない・作らない）", async (_name, saved, params) => {
    db.backgroundJob.findUnique.mockResolvedValue(found("job-old", saved));

    await expect(createExportJob(staff, EXPORT_DEFINITIONS.applicants, scope, params, KEY)).resolves.toEqual({ ok: false, reason: "invalid" });
    expect(db.backgroundJob.create).not.toHaveBeenCalled();
    expect(enqueueJobStep).not.toHaveBeenCalled();
  });

  it("同じ種類・同じ期間なら同じジョブ", async () => {
    const params = { from: "2026-01-01", to: "2026-02-01" };
    db.backgroundJob.findUnique.mockResolvedValue(found("job-0", { type: "export_offers", params }));

    await expect(createExportJob(staff, EXPORT_DEFINITIONS.offers, scope, { ...params }, KEY)).resolves.toEqual({ ok: true, jobId: "job-0" });
  });

  it("同時の 2 回目が別の種類なら invalid", async () => {
    db.backgroundJob.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(found("job-first", { type: "export_offers" }));
    db.backgroundJob.create.mockRejectedValue(p2002());

    await expect(create()).resolves.toEqual({ ok: false, reason: "invalid" });
  });
});
