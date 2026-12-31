import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { logSecurityEvent } from "@/lib/security-log";
import { MAX_ATTEMPTS, QUEUED_MAX_WAIT_MS, STALL_MS } from "./config";
import { deleteExportCsv } from "./export-storage";
import { enqueueJobStep } from "./queue";
import { logJobFailed } from "./runner";
import { purgeExportFiles, runSweep } from "./sweeper";

vi.mock("@/lib/prisma", () => ({ prisma: mockDeep<PrismaClient>() }));
vi.mock("@/lib/security-log", () => ({ logSecurityEvent: vi.fn() }));
vi.mock("./export-storage", () => ({ deleteExportCsv: vi.fn() }));
vi.mock("./queue", () => ({ enqueueJobStep: vi.fn() }));
vi.mock("./runner", async () => ({
  ...(await vi.importActual<typeof import("./runner")>("./runner")),
  logJobFailed: vi.fn(),
}));

const db = prisma as unknown as DeepMockProxy<PrismaClient>;
const now = new Date("2026-12-30T03:00:00Z");
const updatedAt = new Date("2026-12-30T02:00:00Z");
const job = (extra: object = {}) => ({
  id: "job-1",
  type: "export_offers",
  status: "running",
  created_by: "staff-1",
  created_at: new Date("2026-12-30T01:00:00Z"),
  attempts: 0,
  next_seq: 0,
  updated_at: updatedAt,
  file_path: null,
  ...extra,
});
const events = () => vi.mocked(logSecurityEvent).mock.calls.map(([e]) => e);
const setup = (stalled: object[], expired: object[] = []) => {
  // 3 つ目・4 つ目は一斉送信の後片付け（一時停止中・明細の期限切れ）。ここでは無し
  db.backgroundJob.findMany
    .mockResolvedValueOnce(stalled as never)
    .mockResolvedValueOnce(expired as never)
    .mockResolvedValueOnce([] as never)
    .mockResolvedValueOnce([] as never)
    .mockResolvedValueOnce([] as never);
};

beforeEach(() => {
  vi.clearAllMocks();
  mockReset(db);
  db.backgroundJob.updateMany.mockResolvedValue({ count: 1 });
  vi.mocked(enqueueJobStep).mockResolvedValue(undefined);
  vi.mocked(deleteExportCsv).mockResolvedValue(undefined);
});

describe("runSweep の止まったジョブ", () => {
  it("動いている状態で、STALL_MS より前から更新がなく、占有が切れたものを 100 件まで拾う", async () => {
    setup([]);
    await runSweep(now);

    expect(db.backgroundJob.findMany.mock.calls[0][0]).toMatchObject({
      where: {
        status: { in: ["queued", "running"] },
        updated_at: { lt: new Date(now.getTime() - STALL_MS) },
        OR: [{ lease_until: null }, { lease_until: { lt: now } }],
      },
      take: 100,
    });
  });

  it("占有が切れた running は回数を進めて積み直し、job.stalled（lease_expired）", async () => {
    setup([job({ attempts: 1, next_seq: 2 })]);

    await expect(runSweep(now)).resolves.toEqual({ resumed: 1, failed: 0, filesDeleted: 0, cancelled: 0, recipientsDeleted: 0 });

    expect(db.backgroundJob.updateMany).toHaveBeenCalledWith({ where: { id: "job-1", updated_at: updatedAt }, data: { attempts: 2 } });
    expect(enqueueJobStep).toHaveBeenCalledWith({ jobId: "job-1", seq: 2, attempt: 2 }, "export_offers");
    expect(events()[0]).toMatchObject({ event: "job.stalled", reason: "lease_expired", jobId: "job-1" });
  });

  it("順番待ち（queued）は回数を進めずに積み直す。タスクの名前が重ならないよう時刻を付ける", async () => {
    setup([job({ status: "queued", attempts: MAX_ATTEMPTS - 1, next_seq: 0 })]);

    await expect(runSweep(now)).resolves.toEqual({ resumed: 1, failed: 0, filesDeleted: 0, cancelled: 0, recipientsDeleted: 0 });

    expect(db.backgroundJob.updateMany).toHaveBeenCalledWith({
      where: { id: "job-1", updated_at: updatedAt },
      data: { attempts: MAX_ATTEMPTS - 1 },
    });
    expect(enqueueJobStep).toHaveBeenCalledWith({ jobId: "job-1", seq: 0, attempt: MAX_ATTEMPTS - 1, nonce: now.getTime() }, "export_offers");
    expect(events()[0]).toMatchObject({ event: "job.stalled", reason: "not_started" });
  });

  it("順番待ちのまま作成から QUEUED_MAX_WAIT_MS を超えたら failed（stalled）", async () => {
    setup([job({ status: "queued", created_at: new Date(now.getTime() - QUEUED_MAX_WAIT_MS - 1) })]);

    await expect(runSweep(now)).resolves.toMatchObject({ resumed: 0, failed: 1 });
    expect(enqueueJobStep).not.toHaveBeenCalled();
  });

  it("ほかが先に更新したジョブは積まない", async () => {
    setup([job()]);
    db.backgroundJob.updateMany.mockResolvedValue({ count: 0 });

    await expect(runSweep(now)).resolves.toEqual({ resumed: 0, failed: 0, filesDeleted: 0, cancelled: 0, recipientsDeleted: 0 });
    expect(enqueueJobStep).not.toHaveBeenCalled();
  });

  it("積み直せなければ job.enqueue_failed を出し、次のジョブは続ける", async () => {
    setup([job(), job({ id: "job-2" })]);
    vi.mocked(enqueueJobStep).mockRejectedValueOnce(new Error("x"));

    await expect(runSweep(now)).resolves.toMatchObject({ resumed: 1 });
    expect(events()[0]).toMatchObject({ event: "job.enqueue_failed", severity: "ERROR", jobId: "job-1" });
    expect(enqueueJobStep).toHaveBeenCalledTimes(2);
  });

  it(`回数の上限の手前（${MAX_ATTEMPTS - 2} 回）はまだ積み直す`, async () => {
    setup([job({ attempts: MAX_ATTEMPTS - 2 })]);
    await expect(runSweep(now)).resolves.toMatchObject({ resumed: 1, failed: 0 });
  });

  it("回数の上限に達したら failed（stalled）にして、ファイルを消し、積まない", async () => {
    setup([job({ attempts: MAX_ATTEMPTS - 1, file_path: "exports/job-1.csv" })]);

    await expect(runSweep(now)).resolves.toEqual({ resumed: 0, failed: 1, filesDeleted: 0, cancelled: 0, recipientsDeleted: 0 });

    expect(db.backgroundJob.updateMany.mock.calls[0][0]).toEqual({
      where: { id: "job-1", updated_at: updatedAt },
      // 占有も消し、古い呼び出しが「完了」で上書きできないようにする
      data: {
        status: "failed",
        pause_reason: "stalled",
        finished_at: now,
        next_seq: { increment: 1 },
        lease_token: null,
        lease_until: null,
      },
    });
    expect(deleteExportCsv).toHaveBeenCalledWith("exports/job-1.csv");
    expect(logJobFailed).toHaveBeenCalledWith(expect.objectContaining({ id: "job-1" }), "stalled");
    expect(enqueueJobStep).not.toHaveBeenCalled();
  });
});

describe("runSweep のファイルの後片付け", () => {
  const left = (id: string) => ({ id, type: "export_offers", created_by: "staff-1", file_path: `exports/${id}.csv` });

  it("期限切れと、失敗・取り消しで残ったファイルを消して、パスを外す", async () => {
    setup([], [left("job-9")]);

    await expect(runSweep(now)).resolves.toEqual({ resumed: 0, failed: 0, filesDeleted: 1, cancelled: 0, recipientsDeleted: 0 });

    expect(db.backgroundJob.findMany.mock.calls[1][0]).toMatchObject({
      where: { file_path: { not: null }, OR: [{ expires_at: { lt: now } }, { status: { in: ["failed", "cancelled"] } }] },
      orderBy: { updated_at: "asc" },
      take: 100,
    });
    expect(deleteExportCsv).toHaveBeenCalledWith("exports/job-9.csv");
    expect(db.backgroundJob.updateMany).toHaveBeenCalledWith({ where: { id: "job-9", file_path: "exports/job-9.csv" }, data: { file_path: null } });
    expect(events().at(-1)).toMatchObject({ event: "job.sweeper_ran", total: 1 });
  });

  it("応募者の削除があれば、その時刻より前に作り始めた完了済みのファイルも対象にする", async () => {
    const deletedAt = new Date("2026-12-31T08:00:00Z");
    db.auditLog.findFirst.mockResolvedValue({ created_at: deletedAt } as never);
    setup([], []);

    await runSweep(now);

    expect(db.auditLog.findFirst.mock.calls[0][0]).toMatchObject({ where: { action: "delete_applicant" }, orderBy: { created_at: "desc" } });
    expect(db.backgroundJob.findMany.mock.calls[1][0]!.where!.OR).toContainEqual({ status: "completed", started_at: { lte: deletedAt } });
  });

  it("1 件消せなくても次へ進み、消せなかった分のパスは残して ERROR を出す", async () => {
    setup([], [left("a"), left("b")]);
    vi.mocked(deleteExportCsv).mockRejectedValueOnce(new Error("x"));

    await expect(runSweep(now)).resolves.toMatchObject({ filesDeleted: 1 });

    expect(db.backgroundJob.updateMany).toHaveBeenCalledTimes(1);
    expect(db.backgroundJob.updateMany.mock.calls[0][0]!.where).toMatchObject({ id: "b" });
    expect(events()).toContainEqual(expect.objectContaining({ reason: "export_file_cleanup_failed", jobId: "a" }));
  });
});

describe("purgeExportFiles", () => {
  const files = [
    { id: "a", file_path: "exports/a.csv" },
    { id: "b", file_path: "exports/b.csv" },
  ];
  const cleared = () => db.backgroundJob.updateMany.mock.calls.map(([args]) => args!.where);

  it("ファイルのあるジョブ（作成中を除く）をすべて消して、パスを外す", async () => {
    db.backgroundJob.findMany.mockResolvedValue(files as never);

    await expect(purgeExportFiles()).resolves.toBe(2);

    // 画面の操作の中で動くので件数に上限を付ける（残りは掃除役が消す）
    expect(db.backgroundJob.findMany.mock.calls[0][0]).toMatchObject({
      where: { file_path: { not: null }, status: { not: "running" } },
      orderBy: { updated_at: "asc" },
      take: 100,
    });
    expect(cleared()).toEqual(files);
  });

  it("ファイルが無ければ何もしない", async () => {
    db.backgroundJob.findMany.mockResolvedValue([]);

    await expect(purgeExportFiles()).resolves.toBe(0);
    expect(db.backgroundJob.updateMany).not.toHaveBeenCalled();
  });

  it("1 つ消せなくても残りは消し、消せた分だけパスを外してから例外を投げる", async () => {
    db.backgroundJob.findMany.mockResolvedValue(files as never);
    vi.mocked(deleteExportCsv).mockRejectedValueOnce(new Error("storage down"));

    await expect(purgeExportFiles()).rejects.toThrow("storage down");

    expect(deleteExportCsv).toHaveBeenCalledTimes(2);
    expect(cleared()).toEqual([files[1]]);
  });
});
