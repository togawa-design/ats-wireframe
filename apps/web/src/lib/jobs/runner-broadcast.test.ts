import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { logSecurityEvent } from "@/lib/security-log";
import { MAX_ATTEMPTS } from "./config";
import { runBroadcastStep, stopRecipients, type BroadcastControls } from "./broadcast-job";
import { deleteExportCsv, writeExportCsv } from "./export-storage";
import { runJobStep } from "./runner";

vi.mock("@/lib/prisma", () => ({ prisma: mockDeep<PrismaClient>() }));
vi.mock("@/lib/security-log", () => ({ logSecurityEvent: vi.fn() }));
vi.mock("./broadcast-job", () => ({ runBroadcastStep: vi.fn(), stopRecipients: vi.fn() }));
vi.mock("./export-storage", () => ({
  ExportStorageNotConfigured: class extends Error {},
  exportObjectPath: (id: string) => `exports/${id}.csv`,
  writeExportCsv: vi.fn(),
  deleteExportCsv: vi.fn(),
}));

const db = prisma as unknown as DeepMockProxy<PrismaClient>;
const job = { id: "job-1", type: "line_broadcast", status: "queued", created_by: "staff-1", next_seq: 0, attempts: 0, started_at: null };
const failedUpdate = () => db.backgroundJob.updateMany.mock.calls.map(([a]) => a.data).find((d) => d.status === "failed");
let act: (c: BroadcastControls) => ReturnType<BroadcastControls["fail"]>;

beforeEach(() => {
  vi.clearAllMocks();
  mockReset(db);
  db.backgroundJob.findUnique.mockResolvedValue(job as never);
  db.backgroundJob.updateMany.mockResolvedValue({ count: 1 });
  db.backgroundJob.findFirst.mockResolvedValue({ attempts: 0 } as never);
  vi.mocked(runBroadcastStep).mockImplementation((_job, _token, controls) => act(controls));
  act = async () => "done";
});

describe("runJobStep の一斉送信", () => {
  it("占有を取ってから送信の本体に渡す。書き出しは動かさない", async () => {
    await expect(runJobStep("job-1", 0)).resolves.toBe("done");
    const token = db.backgroundJob.updateMany.mock.calls[0][0].data.lease_token;
    expect(runBroadcastStep).toHaveBeenCalledWith(job, token, expect.anything());
    expect(writeExportCsv).not.toHaveBeenCalled();
  });

  it("占有が取れなければ busy で、送らない", async () => {
    db.backgroundJob.updateMany.mockResolvedValue({ count: 0 });
    await expect(runJobStep("job-1", 0)).resolves.toBe("busy");
    expect(runBroadcastStep).not.toHaveBeenCalled();
  });

  it.each([
    ["creator_not_allowed", "WARNING"],
    ["scope_changed", "WARNING"],
  ] as const)("fail(%s) は相手を止め、ファイルは触らない", async (reason, severity) => {
    act = (c) => c.fail(reason);
    await expect(runJobStep("job-1", 0)).resolves.toBe("skipped");
    expect(failedUpdate()).toMatchObject({ pause_reason: reason, file_path: null, lease_token: null });
    expect(stopRecipients).toHaveBeenCalledWith("job-1", "stopped");
    expect(deleteExportCsv).not.toHaveBeenCalled();
    expect(logSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "job.failed", severity, reason }));
  });

  it.each([
    ["retry()", async (c: BroadcastControls) => c.retry()],
    [
      "例外",
      async () => {
        throw new Error("本文を含むかもしれない例外");
      },
    ],
  ])("%s は回数を数えて再試行。上限で失敗にして相手を止める", async (_, behavior) => {
    act = behavior;
    await expect(runJobStep("job-1", 0)).resolves.toBe("retry");
    expect(stopRecipients).not.toHaveBeenCalled();

    db.backgroundJob.findFirst.mockResolvedValue({ attempts: MAX_ATTEMPTS - 1 } as never);
    await expect(runJobStep("job-1", 0)).resolves.toBe("skipped");
    expect(failedUpdate()).toMatchObject({ pause_reason: "too_many_attempts", file_path: null });
    expect(stopRecipients).toHaveBeenCalledWith("job-1", "stopped");
    expect(JSON.stringify(vi.mocked(logSecurityEvent).mock.calls)).not.toContain("本文");
  });

  it("占有を失った後の失敗は、何も書かない", async () => {
    act = (c) => c.retry();
    db.backgroundJob.findFirst.mockResolvedValue(null);
    await expect(runJobStep("job-1", 0)).resolves.toBe("skipped");
    expect(db.backgroundJob.updateMany).toHaveBeenCalledTimes(1);
    expect(stopRecipients).not.toHaveBeenCalled();
  });
});
