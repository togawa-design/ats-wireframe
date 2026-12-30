import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { logSecurityEvent } from "@/lib/security-log";
import { exportDefinitionForJobType } from "@/lib/export/definitions";
import { deleteExportCsv, ExportStorageNotConfigured, writeExportCsv } from "./export-storage";
import { DELETION_CLOCK_MARGIN_MS, LEASE_MS, MAX_ATTEMPTS } from "./config";
import { runJobStep } from "./runner";

vi.mock("@/lib/prisma", () => ({ prisma: mockDeep<PrismaClient>() }));
vi.mock("@/lib/security-log", () => ({ logSecurityEvent: vi.fn() }));
vi.mock("@/lib/export/definitions", () => ({ exportDefinitionForJobType: vi.fn() }));
vi.mock("./export-storage", () => ({
  ExportStorageNotConfigured: class extends Error {},
  exportObjectPath: (id: string) => `exports/${id}.csv`,
  writeExportCsv: vi.fn(),
  deleteExportCsv: vi.fn(),
}));

const db = prisma as unknown as DeepMockProxy<PrismaClient>;
const JOB_ID = "11111111-1111-4111-8111-111111111111";
const PATH = `exports/${JOB_ID}.csv`;
const rows = vi.fn();
const definition = { jobType: "export_applicants", headers: [], rows } as never;

const job = (extra: object = {}) => ({
  id: JOB_ID,
  type: "export_applicants",
  status: "queued",
  created_by: "staff-1",
  next_seq: 0,
  attempts: 0,
  scope: { positionType: null },
  params: {},
  started_at: null,
  ...extra,
});
const creator = (extra: object = {}) => ({ id: "staff-1", role: "admin", is_active: true, position_type_access: "both", ...extra });

const updates = () => db.backgroundJob.updateMany.mock.calls.map(([args]) => args as { where: Record<string, unknown>; data: Record<string, unknown> });
const updateWith = (status: string) => updates().find((u) => u.data.status === status);
const token = () => updates()[0].data.lease_token as string;
/** 作り始めと作り終わりに読む「応募者の削除」の監査ログを、回ごとに並べる */
const deletionsPerRound = (...rounds: [string[], string[]][]) => {
  for (const [before, after] of rounds) {
    db.auditLog.findMany.mockResolvedValueOnce(before.map((id) => ({ id })) as never);
    const added = after.find((id) => !before.includes(id));
    db.auditLog.findFirst.mockResolvedValueOnce((added ? { id: added } : null) as never);
  }
};
const roundUpdates = () => updates().filter((u) => u.data.file_path === PATH && !u.data.status);
const events = () => vi.mocked(logSecurityEvent).mock.calls.map(([e]) => e);

beforeEach(() => {
  vi.clearAllMocks();
  mockReset(db);
  db.backgroundJob.findUnique.mockResolvedValue(job() as never);
  db.backgroundJob.updateMany.mockResolvedValue({ count: 1 });
  db.staff.findUnique.mockResolvedValue(creator() as never);
  db.auditLog.findMany.mockResolvedValue([]);
  db.auditLog.findFirst.mockResolvedValue(null);
  vi.mocked(exportDefinitionForJobType).mockReturnValue(definition);
  vi.mocked(writeExportCsv).mockResolvedValue(3);
  vi.mocked(deleteExportCsv).mockResolvedValue(undefined);
});

describe("runJobStep の重複した配信と占有", () => {
  it.each([
    ["ジョブがない", null],
    ["完了している", job({ status: "completed" })],
    ["失敗している", job({ status: "failed" })],
    ["取り消されている", job({ status: "cancelled" })],
    ["一時停止", job({ status: "paused" })],
    ["古い通し番号", job({ next_seq: 1 })],
  ])("%s なら skipped で、何も書かず、作らない", async (_name, found) => {
    db.backgroundJob.findUnique.mockResolvedValue(found as never);

    await expect(runJobStep(JOB_ID, 0)).resolves.toBe("skipped");
    expect(db.backgroundJob.updateMany).not.toHaveBeenCalled();
    expect(writeExportCsv).not.toHaveBeenCalled();
  });

  it("占有が取れなければ busy で、作らない。占有の条件は通し番号・状態・期限切れ", async () => {
    db.backgroundJob.updateMany.mockResolvedValue({ count: 0 });

    await expect(runJobStep(JOB_ID, 0)).resolves.toBe("busy");
    expect(writeExportCsv).not.toHaveBeenCalled();
    expect(updates()).toHaveLength(1);
    expect(updates()[0].where).toMatchObject({
      id: JOB_ID,
      next_seq: 0,
      status: { in: ["queued", "running"] },
      OR: [{ lease_until: null }, { lease_until: { lt: expect.any(Date) } }],
    });
  });

  it("占有は LEASE_MS 先まで。開始の時刻は最初の 1 回だけ入れる", async () => {
    const started = new Date("2026-01-01T00:00:00Z");
    db.backgroundJob.findUnique.mockResolvedValue(job({ status: "running", started_at: started }) as never);
    const before = Date.now();

    await runJobStep(JOB_ID, 0);

    const lease = updates()[0].data as { lease_until: Date; started_at: Date };
    expect(lease.lease_until.getTime()).toBeGreaterThanOrEqual(before + LEASE_MS);
    expect(lease.lease_until.getTime()).toBeLessThanOrEqual(Date.now() + LEASE_MS);
    expect(lease.started_at).toEqual(started);
  });

  it("作り終えたら、占有を条件に completed・件数・期限・次の通し番号を書き、job.finished を出す", async () => {
    await expect(runJobStep(JOB_ID, 0)).resolves.toBe("done");

    const done = updateWith("completed")!;
    expect(done.where).toEqual({ id: JOB_ID, lease_token: token() });
    expect(done.data).toMatchObject({ total: 3, succeeded: 3, next_seq: { increment: 1 }, lease_token: null, lease_until: null });
    const data = done.data as { finished_at: Date; expires_at: Date };
    expect(data.expires_at.getTime() - data.finished_at.getTime()).toBe(24 * 60 * 60_000);
    expect(updates()[1].data).toEqual({ file_path: PATH, started_at: expect.any(Date) });
    expect(updates()[1].where).toEqual({ id: JOB_ID, lease_token: token() });
    expect(events()).toEqual([expect.objectContaining({ event: "job.finished", jobId: JOB_ID, total: 3 })]);
  });

  it("作り始める前に占有を失っていたら、ファイルを書かずに skipped", async () => {
    db.backgroundJob.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

    await expect(runJobStep(JOB_ID, 0)).resolves.toBe("skipped");
    expect(writeExportCsv).not.toHaveBeenCalled();
  });

  it("占有が切れて書けなかった古い呼び出しは skipped で、job.finished を出さない", async () => {
    db.backgroundJob.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await expect(runJobStep(JOB_ID, 0)).resolves.toBe("skipped");
    expect(logSecurityEvent).not.toHaveBeenCalled();
  });
});

describe("runJobStep の作成者の確認（実行のたびに DB から読み直す）", () => {
  it.each([
    ["作成者がいない", null, "creator_not_allowed"],
    ["無効になった", creator({ is_active: false }), "creator_not_allowed"],
    ["閲覧のみになった", creator({ role: "viewer" }), "creator_not_allowed"],
    ["面接官になった", creator({ role: "interviewer" }), "creator_not_allowed"],
    ["範囲が狭くなった", creator({ position_type_access: "sogo" }), "scope_changed"],
  ])("%s なら failed にして、ファイルを作らず消す", async (_name, staff, reason) => {
    db.staff.findUnique.mockResolvedValue(staff as never);

    await expect(runJobStep(JOB_ID, 0)).resolves.toBe("skipped");

    expect(db.staff.findUnique).toHaveBeenCalledWith({ where: { id: "staff-1" } });
    expect(writeExportCsv).not.toHaveBeenCalled();
    expect(updateWith("failed")!.data).toMatchObject({ pause_reason: reason, file_path: PATH, lease_token: null });
    // 消せてからパスを外す
    expect(updates().at(-1)).toEqual({ where: { id: JOB_ID, file_path: PATH }, data: { file_path: null } });
    expect(updateWith("failed")!.where).toEqual({ id: JOB_ID, lease_token: token() });
    expect(deleteExportCsv).toHaveBeenCalledWith(PATH);
    // 業務の上で起きる止め方なので、通知の要る ERROR にはしない
    expect(events()).toEqual([expect.objectContaining({ event: "job.failed", severity: "WARNING", reason })]);
  });

  it.each([
    ["広くなった", "sogo", "both"],
    ["別の区分になった", "sogo", "gino"],
  ])("範囲が%s場合も scope_changed", async (_name, atCreation, now) => {
    db.backgroundJob.findUnique.mockResolvedValue(job({ scope: { positionType: atCreation } }) as never);
    db.staff.findUnique.mockResolvedValue(creator({ position_type_access: now }) as never);

    await runJobStep(JOB_ID, 0);

    expect(updateWith("failed")!.data.pause_reason).toBe("scope_changed");
  });

  it("行には保存した範囲と条件を渡す", async () => {
    db.backgroundJob.findUnique.mockResolvedValue(job({ scope: { positionType: "gino" }, params: { from: "2026-01-01" } }) as never);
    db.staff.findUnique.mockResolvedValue(creator({ position_type_access: "gino" }) as never);

    await runJobStep(JOB_ID, 0);

    expect(rows).toHaveBeenCalledWith({ positionType: "gino" }, { from: "2026-01-01" });
  });

  it("種類が分からなければ failed（unknown_type）", async () => {
    vi.mocked(exportDefinitionForJobType).mockReturnValue(null);

    await runJobStep(JOB_ID, 0);

    expect(updateWith("failed")!.data.pause_reason).toBe("unknown_type");
  });
});

describe("runJobStep の作成中の応募者の削除", () => {
  it("削除がなければ 1 回だけ作る。作り始めの時刻より時計のずれの分だけ前から数える", async () => {
    await runJobStep(JOB_ID, 0);

    expect(writeExportCsv).toHaveBeenCalledTimes(1);
    const roundStart = roundUpdates()[0].data.started_at as Date;
    const since = { action: "delete_applicant", created_at: { gte: new Date(roundStart.getTime() - DELETION_CLOCK_MARGIN_MS) } };
    expect(db.auditLog.findMany.mock.calls[0][0]).toMatchObject({ where: since, take: 1000 });
    // 作り終わりは件数を読まず、作り始めに見えていなかった削除が 1 件でもあるかだけを見る
    expect(db.auditLog.findFirst.mock.calls[0][0]!.where).toEqual({ ...since, id: { notIn: [] } });
  });

  it("作り始めに見えていた削除だけなら、作り直さない", async () => {
    deletionsPerRound([["d0"], ["d0"]]);

    await expect(runJobStep(JOB_ID, 0)).resolves.toBe("done");
    expect(writeExportCsv).toHaveBeenCalledTimes(1);
  });

  it.each([
    [1, [[[], ["d1"]], [["d1"], ["d1"]]]],
    [2, [[[], ["d1"]], [["d1"], ["d1", "d2"]], [["d1", "d2"], ["d1", "d2"]]]],
  ] as [number, [string[], string[]][]][])("削除が %i 回続いても、作り直して完了する。作り直すたびにパスを書き直す", async (n, rounds) => {
    deletionsPerRound(...rounds);

    await expect(runJobStep(JOB_ID, 0)).resolves.toBe("done");

    expect(writeExportCsv).toHaveBeenCalledTimes(n + 1);
    expect(roundUpdates()).toHaveLength(n + 1);
    expect(updates().filter((u) => u.data.status === "completed")).toHaveLength(1);
  });

  it("3 回とも削除があれば、ファイルを消して failed（applicant_deleted_during_export）", async () => {
    deletionsPerRound([[], ["d1"]], [["d1"], ["d1", "d2"]], [["d1", "d2"], ["d1", "d2", "d3"]]);

    await expect(runJobStep(JOB_ID, 0)).resolves.toBe("skipped");

    expect(writeExportCsv).toHaveBeenCalledTimes(3);
    expect(deleteExportCsv).toHaveBeenCalledWith(PATH);
    expect(updateWith("completed")).toBeUndefined();
    expect(updateWith("failed")!.data).toMatchObject({ pause_reason: "applicant_deleted_during_export" });
    expect(events()).toContainEqual(expect.objectContaining({ event: "job.failed", severity: "WARNING", reason: "applicant_deleted_during_export" }));
  });
});

describe("runJobStep の失敗の回数", () => {
  it("例外は回数を 1 増やして占有を外し、retry。例外の文はログに出さない", async () => {
    vi.mocked(writeExportCsv).mockRejectedValue(new Error("secret@example.com"));
    // 回数は占有を条件に DB から読み直す
    db.backgroundJob.findFirst.mockResolvedValue({ attempts: 0 } as never);

    await expect(runJobStep(JOB_ID, 0)).resolves.toBe("retry");

    expect(db.backgroundJob.findFirst).toHaveBeenCalledWith({ where: { id: JOB_ID, lease_token: token() }, select: { attempts: true } });

    expect(updates().at(-1)).toEqual({
      where: { id: JOB_ID, lease_token: token() },
      data: { attempts: 1, lease_token: null, lease_until: null },
    });
    expect(logSecurityEvent).not.toHaveBeenCalled();
  });

  it(`${MAX_ATTEMPTS - 1} 回目の失敗はまだ retry`, async () => {
    db.backgroundJob.findFirst.mockResolvedValue({ attempts: MAX_ATTEMPTS - 2 } as never);
    vi.mocked(writeExportCsv).mockRejectedValue(new Error("x"));

    await expect(runJobStep(JOB_ID, 0)).resolves.toBe("retry");
  });

  it(`${MAX_ATTEMPTS} 回目の失敗で failed（too_many_attempts）`, async () => {
    db.backgroundJob.findFirst.mockResolvedValue({ attempts: MAX_ATTEMPTS - 1 } as never);
    vi.mocked(writeExportCsv).mockRejectedValue(new Error("secret@example.com"));

    await expect(runJobStep(JOB_ID, 0)).resolves.toBe("skipped");

    expect(updateWith("failed")!.data.pause_reason).toBe("too_many_attempts");
    // 何度も失敗したのは通知が要る失敗
    expect(events()).toContainEqual(expect.objectContaining({ event: "job.failed", severity: "ERROR", reason: "too_many_attempts" }));
    expect(JSON.stringify(events())).not.toContain("secret");
  });

  it("失敗で終えるときにファイルを消せなければ、パスを残して（掃除役が消し直す）ERROR を出す", async () => {
    db.staff.findUnique.mockResolvedValue(null);
    vi.mocked(deleteExportCsv).mockRejectedValue(new Error("x"));

    await runJobStep(JOB_ID, 0);

    expect(updates().filter((u) => u.data.file_path === null)).toHaveLength(0);
    expect(events()).toContainEqual(expect.objectContaining({ reason: "export_file_cleanup_failed", severity: "ERROR" }));
  });

  it("保存先の設定がなければ、再試行せず failed（not_configured）。ファイルは書けていないのでパスを残さず、消しにも行かない", async () => {
    vi.mocked(writeExportCsv).mockRejectedValue(new ExportStorageNotConfigured());
    vi.mocked(deleteExportCsv).mockRejectedValue(new ExportStorageNotConfigured());

    await expect(runJobStep(JOB_ID, 0)).resolves.toBe("skipped");

    expect(updateWith("failed")!.data).toMatchObject({ pause_reason: "not_configured", file_path: null });
    expect(deleteExportCsv).not.toHaveBeenCalled();
    expect(events()).not.toContainEqual(expect.objectContaining({ reason: "export_file_cleanup_failed" }));
  });
});
