import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { logSecurityEvent } from "@/lib/security-log";
import { MAX_ATTEMPTS, PAUSED_MAX_MS, RECIPIENT_RETENTION_MS } from "./config";
import { expireStaleSending, stopRecipients } from "./broadcast-job";
import { enqueueJobStep } from "./queue";
import { runSweep } from "./sweeper";

vi.mock("@/lib/prisma", () => ({ prisma: mockDeep<PrismaClient>() }));
vi.mock("@/lib/security-log", () => ({ logSecurityEvent: vi.fn() }));
vi.mock("./broadcast-job", () => ({ expireStaleSending: vi.fn(), stopRecipients: vi.fn() }));
vi.mock("./export-storage", () => ({ deleteExportCsv: vi.fn() }));
vi.mock("./queue", () => ({ enqueueJobStep: vi.fn() }));
vi.mock("./runner", () => ({ logJobFailed: vi.fn(), removeExportFile: vi.fn() }));

const db = prisma as unknown as DeepMockProxy<PrismaClient>;
const now = new Date("2026-12-30T03:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);
const paused = (id: string, extra: object) => ({ id, type: "line_broadcast", created_by: "s", updated_at: ago(1000), paused_at: null, ...extra });
/** 止まったジョブ → ファイル → 一時停止中 → 取り消し・失敗の残り → 明細の期限切れ、の順に読む */
const setup = (stalled: object[], pausedJobs: object[] = [], expired: object[] = []) => {
  for (const rows of [stalled, [], pausedJobs, [], expired]) db.backgroundJob.findMany.mockResolvedValueOnce(rows as never);
};

beforeEach(() => {
  vi.clearAllMocks();
  mockReset(db);
  db.backgroundJob.updateMany.mockResolvedValue({ count: 1 });
});

describe("掃除役の一斉送信の後片付け", () => {
  it("一時停止が 30 日を超えたら取り消す（操作で更新時刻が進んでいても、止めた時刻から数える）", async () => {
    setup([], [paused("old", { paused_at: ago(PAUSED_MAX_MS + 1) }), paused("edge", { paused_at: ago(PAUSED_MAX_MS) })]);

    await expect(runSweep(now)).resolves.toMatchObject({ cancelled: 1 });

    expect(db.backgroundJob.updateMany).toHaveBeenCalledTimes(1);
    expect(db.backgroundJob.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: "old", status: "paused" },
      data: { status: "cancelled", pause_reason: "paused_too_long", next_seq: { increment: 1 } },
    });
    expect(stopRecipients).toHaveBeenCalledWith("old", "cancelled");
    expect(expireStaleSending).toHaveBeenCalledWith("edge");
    expect(logSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "job.cancelled", reason: "paused_too_long", jobId: "old" }));
  });

  it("その間に操作されていたら（更新 0 件）、相手を止めない", async () => {
    setup([], [paused("old", { paused_at: ago(PAUSED_MAX_MS + 1) })]);
    db.backgroundJob.updateMany.mockResolvedValue({ count: 0 });
    await expect(runSweep(now)).resolves.toMatchObject({ cancelled: 0 });
    expect(stopRecipients).not.toHaveBeenCalled();
  });

  it("明細は、終わってから 30 日を超えたジョブだけ、5,000 件ずつ消す", async () => {
    setup([], [], [{ id: "11111111-1111-4111-8111-111111111111" }]);
    db.$executeRaw.mockResolvedValueOnce(5000).mockResolvedValueOnce(7);

    await expect(runSweep(now)).resolves.toMatchObject({ recipientsDeleted: 5007 });

    expect(db.backgroundJob.findMany.mock.calls[4][0]!.where).toEqual({
      type: { in: ["line_broadcast", "survey_send", "survey_remind"] },
      status: { in: ["completed", "failed", "cancelled"] },
      finished_at: { lt: ago(RECIPIENT_RETENTION_MS) },
      recipients: { some: {} },
    });
  });

  it("1 回の掃除で消すのは 50,000 件まで", async () => {
    setup([], [], [{ id: "a" }, { id: "b" }]);
    db.$executeRaw.mockResolvedValue(5000);
    await expect(runSweep(now)).resolves.toMatchObject({ recipientsDeleted: 50_000 });
    expect(db.$executeRaw).toHaveBeenCalledTimes(10);
  });

  it("止まった一斉送信は LINE のジョブとして積み直す。上限なら失敗にして相手を止める", async () => {
    const stalled = (extra: object) => ({
      id: "j", type: "line_broadcast", status: "running", created_by: "s", created_at: ago(3_600_000),
      started_at: ago(3_600_000), updated_at: ago(3_600_000), next_seq: 3, attempts: 0, file_path: null, ...extra,
    });
    setup([stalled({})]);
    await runSweep(now);
    expect(enqueueJobStep).toHaveBeenCalledWith({ jobId: "j", seq: 3, attempt: 1 }, "line_broadcast");
    expect(stopRecipients).not.toHaveBeenCalled();

    setup([stalled({ attempts: MAX_ATTEMPTS - 1 })]);
    await expect(runSweep(now)).resolves.toMatchObject({ failed: 1 });
    expect(stopRecipients).toHaveBeenCalledWith("j", "stopped");
  });
});
