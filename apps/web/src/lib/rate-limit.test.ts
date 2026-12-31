import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { auditLogData, logAuditEvent } from "@/lib/audit-log";
import { logSecurityEvent } from "@/lib/security-log";
import { RATE_RULES, withRateLimit } from "./rate-limit";

// 実際の DB での直列化・ロールバック・時間の窓は e2e/send-safety.db.ts で確かめる
vi.mock("@/lib/prisma", () => ({ prisma: mockDeep<PrismaClient>() }));
vi.mock("@/lib/audit-log", () => ({ auditLogData: vi.fn(), logAuditEvent: vi.fn() }));
vi.mock("@/lib/security-log", () => ({ logSecurityEvent: vi.fn() }));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;
const admin = { id: "staff-1", role: "admin" };
const recruiter = { id: "staff-1", role: "recruiter" };

describe("withRateLimit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation((async (fn: (tx: unknown) => unknown) => fn(prismaMock)) as never);
    vi.mocked(auditLogData).mockImplementation(async (p) => p as never);
  });

  it.each([
    ["LINE・採用担当", RATE_RULES.lineBroadcast, recruiter, 1],
    ["LINE・管理者", RATE_RULES.lineBroadcast, admin, 3],
    ["1 対 1・採用担当", RATE_RULES.lineDirect, recruiter, 30],
    ["1 対 1・管理者", RATE_RULES.lineDirect, admin, 30],
    ["書き出し・採用担当", RATE_RULES.export, recruiter, 10],
    ["書き出し・管理者", RATE_RULES.export, admin, 10],
  ])("%s: 上限の手前は通り、ちょうど・超えは断る", async (_, rule, staff, limit) => {
    for (const [used, ok] of [[limit - 1, true], [limit, false], [limit + 1, false]] as const) {
      prismaMock.auditLog.count.mockResolvedValue(used);
      const run = vi.fn(async () => "v");
      const result = await withRateLimit(staff, rule, run, () => ({ targetType: "x" }));
      expect(result.ok, `used=${used}`).toBe(ok);
      expect(run).toHaveBeenCalledTimes(ok ? 1 : 0);
    }
  });

  it("ロック → 数える → run → 監査ログ → 構造化ログの順", async () => {
    const calls: string[] = [];
    prismaMock.$executeRaw.mockImplementation((async () => (calls.push("lock"), 1)) as never);
    prismaMock.auditLog.count.mockImplementation((async () => (calls.push("count"), 0)) as never);
    prismaMock.auditLog.create.mockImplementation((async () => (calls.push("audit"), {})) as never);
    vi.mocked(logAuditEvent).mockImplementation(async () => void calls.push("log"));

    const result = await withRateLimit(
      admin,
      RATE_RULES.export,
      async () => (calls.push("run"), 42),
      (value) => ({ targetType: "offers", afterValue: { value } })
    );

    expect(result).toEqual({ ok: true, value: 42 });
    expect(calls).toEqual(["lock", "count", "run", "audit", "log"]);
    expect(prismaMock.auditLog.create).toHaveBeenCalledWith({
      data: { targetType: "offers", afterValue: { value: 42 }, staffId: "staff-1", action: "export" },
    });
    expect(prismaMock.auditLog.count).toHaveBeenCalledWith({
      where: {
        staff_id: "staff-1",
        action: "export",
        created_at: { gte: expect.any(Date) },
      },
    });
  });

  it.each([
    ["一斉送信", RATE_RULES.lineBroadcast, "line_send", ["LineBroadcast", "Survey"]],
    ["1 対 1", RATE_RULES.lineDirect, "line_send", ["Applicant"]],
  ])("%s は、決まった target_type だけを数える", async (_, rule, action, targetTypes) => {
    prismaMock.auditLog.count.mockResolvedValue(0);

    await withRateLimit(admin, rule, async () => null, () => ({}));

    expect(prismaMock.auditLog.count.mock.calls[0]?.[0]?.where).toMatchObject({ action, target_type: { in: targetTypes } });
  });

  it("断ったら何も書かず、rate.limited を出す", async () => {
    prismaMock.auditLog.count.mockResolvedValue(1);

    const result = await withRateLimit(recruiter, RATE_RULES.lineBroadcast, async () => null, () => ({}));

    expect(result).toEqual({ ok: false });
    expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
    expect(logSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: "rate.limited", result: "failure", reason: "line_broadcast", staffId: "staff-1" })
    );
  });

  it("audit が null なら、監査ログを書かず（回数を使わず）値だけ返す", async () => {
    prismaMock.auditLog.count.mockResolvedValue(0);

    const result = await withRateLimit(admin, RATE_RULES.lineBroadcast, async () => [], () => null);

    expect(result).toEqual({ ok: true, value: [] });
    expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
    expect(logSecurityEvent).not.toHaveBeenCalled();
  });

  it("run が失敗したら、監査ログも構造化ログも出さずに例外を返す", async () => {
    prismaMock.auditLog.count.mockResolvedValue(0);

    await expect(
      withRateLimit(admin, RATE_RULES.export, async () => Promise.reject(new Error("boom")), () => ({}))
    ).rejects.toThrow("boom");

    expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });
});

describe("withRateLimit の precheck（数える前の確認）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation((async (fn: (tx: unknown) => unknown) => fn(prismaMock)) as never);
    vi.mocked(auditLogData).mockImplementation(async (p) => p as never);
    prismaMock.auditLog.create.mockClear();
    prismaMock.auditLog.count.mockClear();
  });

  it("値を返したら、数えず・実行せず・記録せずに返す（上限に達していても）", async () => {
    prismaMock.auditLog.count.mockResolvedValue(99);
    const run = vi.fn(async () => "run");

    const result = await withRateLimit(recruiter, RATE_RULES.lineBroadcast, run, () => ({}), async () => "early");

    expect(result).toEqual({ ok: true, value: "early" });
    expect(run).not.toHaveBeenCalled();
    expect(prismaMock.auditLog.count).not.toHaveBeenCalled();
    expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
    expect(logSecurityEvent).not.toHaveBeenCalled();
  });

  it("null なら、いつもどおり数える", async () => {
    prismaMock.auditLog.count.mockResolvedValue(1);
    const result = await withRateLimit(recruiter, RATE_RULES.lineBroadcast, async () => "run", () => ({}), async () => null);
    expect(result).toEqual({ ok: false });
  });
});
