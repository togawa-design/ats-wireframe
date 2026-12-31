import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { logSecurityEvent } from "@/lib/security-log";
import { recordAuditLog } from "@/lib/audit-log";
import { withRateLimit } from "@/lib/rate-limit";
import { enqueueJobStep } from "./queue";
import { createBroadcastJob } from "./create";

// 重複の確認・回数の制限の直列化は、実際の DB（e2e/broadcast-job.spec.ts）で確かめる
vi.mock("@/lib/prisma", () => ({ prisma: mockDeep<PrismaClient>() }));
vi.mock("@/lib/security-log", () => ({ logSecurityEvent: vi.fn() }));
vi.mock("@/lib/audit-log", () => ({ recordAuditLog: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ RATE_RULES: { lineBroadcast: { name: "line_broadcast" }, export: {} }, withRateLimit: vi.fn() }));
vi.mock("./queue", () => ({ enqueueJobStep: vi.fn() }));

const db = prisma as unknown as DeepMockProxy<PrismaClient>;
const staff = { id: "staff-1", role: "recruiter", position_type_access: "sogo" } as never;
const KEY = "22222222-2222-4222-8222-222222222222";
const params = { text: "架空のお知らせ", tagId: null };
const create = (confirmDuplicate = false) => createBroadcastJob(staff, params, KEY, { confirmDuplicate });
const found = (extra: object = {}) => ({ id: "job-0", type: "line_broadcast", params, ...extra }) as never;

/** 回数の制限を、precheck → run → audit の順で動かす */
function passRateLimit() {
  vi.mocked(withRateLimit).mockImplementation(async (_s, _r, run, audit, precheck) => {
    const early = precheck ? await precheck(db as never) : null;
    if (early !== null) return { ok: true, value: early };
    const value = await run(db as never);
    const entry = audit(value);
    if (entry) await recordAuditLog(entry as never);
    return { ok: true, value };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockReset(db);
  db.backgroundJob.findUnique.mockResolvedValue(null);
  db.backgroundJob.findFirst.mockResolvedValue(null);
  db.applicant.findFirst.mockResolvedValue({ id: "a1" } as never);
  db.backgroundJob.create.mockResolvedValue({ id: "job-1", next_seq: 0, attempts: 0 } as never);
  db.lineBroadcast.create.mockResolvedValue({ id: "bc-1" } as never);
  vi.mocked(enqueueJobStep).mockResolvedValue(undefined);
  passRateLimit();
});

describe("createBroadcastJob", () => {
  it("ジョブ・送信履歴（件数 0）・監査ログを作り、LINE のジョブとして積む。件数は数えない", async () => {
    await expect(create()).resolves.toEqual({ ok: true, jobId: "job-1" });

    expect(db.backgroundJob.create.mock.calls[0][0].data).toEqual({
      type: "line_broadcast",
      created_by: "staff-1",
      idempotency_key: KEY,
      params,
      scope: { positionType: "sogo" },
    });
    expect(db.lineBroadcast.create.mock.calls[0][0].data).toEqual({
      template_text: params.text,
      tag_id: null,
      recipient_count: 0,
      sent_count: 0,
      sent_by: "staff-1",
      job_id: "job-1",
    });
    expect(recordAuditLog).toHaveBeenCalledWith({ targetType: "LineBroadcast", targetId: "bc-1", afterValue: { kind: "job", job_id: "job-1" } });
    expect(enqueueJobStep).toHaveBeenCalledWith({ jobId: "job-1", seq: 0, attempt: 0 }, "line_broadcast");
    expect(db.applicant.count).not.toHaveBeenCalled();
    expect(db.applicant.findMany).not.toHaveBeenCalled();
  });

  it("送れる相手が 0 人なら作らず、回数も使わない", async () => {
    db.applicant.findFirst.mockResolvedValue(null);
    await expect(create()).resolves.toEqual({ ok: false, reason: "no_recipients" });
    expect(withRateLimit).not.toHaveBeenCalled();
    expect(db.backgroundJob.create).not.toHaveBeenCalled();
  });

  it("同じ操作の ID なら同じジョブを返す（作らず、回数を使わず、積まない）", async () => {
    db.backgroundJob.findUnique.mockResolvedValue(found());
    await expect(create()).resolves.toEqual({ ok: true, jobId: "job-0" });
    expect(withRateLimit).not.toHaveBeenCalled();
    expect(enqueueJobStep).not.toHaveBeenCalled();
  });

  it.each([
    ["本文が違う", { params: { text: "別", tagId: null } }],
    ["タグが違う", { params: { text: params.text, tagId: "t" } }],
    ["種類が違う", { type: "export_offers" }],
  ])("同じ操作の ID で%sなら invalid", async (_, extra) => {
    db.backgroundJob.findUnique.mockResolvedValue(found(extra));
    await expect(create()).resolves.toEqual({ ok: false, reason: "invalid" });
    expect(db.backgroundJob.create).not.toHaveBeenCalled();
  });

  it("終わっていない同じ一斉送信があれば duplicate（本人の順番待ち・送信中・一時停止と比べる）", async () => {
    db.backgroundJob.findFirst.mockResolvedValue({ id: "job-running" } as never);
    await expect(create()).resolves.toEqual({ ok: false, reason: "duplicate", jobId: "job-running" });
    expect(db.backgroundJob.findFirst.mock.calls[0][0]!.where).toEqual({
      type: "line_broadcast",
      created_by: "staff-1",
      status: { in: ["queued", "running", "paused"] },
      params: { equals: params },
    });
    expect(db.backgroundJob.create).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
    expect(enqueueJobStep).not.toHaveBeenCalled();
  });

  it("確認して送るなら、重複を調べずに作る", async () => {
    db.backgroundJob.findFirst.mockResolvedValue({ id: "job-running" } as never);
    await expect(create(true)).resolves.toEqual({ ok: true, jobId: "job-1" });
    expect(db.backgroundJob.findFirst).not.toHaveBeenCalled();
  });

  it("回数の上限なら rate_limited で、積まない", async () => {
    vi.mocked(withRateLimit).mockResolvedValue({ ok: false });
    await expect(create()).resolves.toEqual({ ok: false, reason: "rate_limited" });
    expect(enqueueJobStep).not.toHaveBeenCalled();
  });

  it("一意の違反（P2002）なら、先に作られたジョブを返す", async () => {
    db.backgroundJob.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(found());
    db.backgroundJob.create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "x" }));
    await expect(create()).resolves.toEqual({ ok: true, jobId: "job-0" });
    expect(enqueueJobStep).not.toHaveBeenCalled();
  });

  it("積めなくても受け付けは成功。job.enqueue_failed（ERROR）を出し、例外の文は出さない", async () => {
    vi.mocked(enqueueJobStep).mockRejectedValue(new Error("secret"));
    await expect(create()).resolves.toEqual({ ok: true, jobId: "job-1" });
    expect(logSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "job.enqueue_failed", severity: "ERROR", jobId: "job-1" }));
    expect(JSON.stringify(vi.mocked(logSecurityEvent).mock.calls)).not.toContain("secret");
  });
});
