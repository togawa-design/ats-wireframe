import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { logSecurityEvent } from "@/lib/security-log";
import { isOutsideBusinessHoursNow } from "@/lib/business-hours";
import { auditLogData, logAuditEvent, recordAuditLog } from "./audit-log";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/security-log", () => ({
  logSecurityEvent: vi.fn(),
}));
vi.mock("@/lib/business-hours", () => ({
  isOutsideBusinessHoursNow: vi.fn(),
}));
vi.mock("next/headers", () => ({
  headers: vi.fn(),
}));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;

async function mockHeaders(value: string | null) {
  const { headers } = await import("next/headers");
  vi.mocked(headers).mockResolvedValue(
    new Map(value ? [["x-forwarded-for", value]] : []) as never
  );
}

beforeEach(() => {
  vi.mocked(isOutsideBusinessHoursNow).mockReset().mockResolvedValue(false);
});

describe("recordAuditLog", () => {
  it("x-forwarded-forの先頭IPを記録する", async () => {
    await mockHeaders("203.0.113.1, 10.0.0.1");

    await recordAuditLog({ staffId: "staff-1", action: "login" });

    expect(prismaMock.auditLog.create).toHaveBeenCalledWith({
      data: {
        staff_id: "staff-1",
        action: "login",
        target_type: undefined,
        target_id: undefined,
        before_value: undefined,
        after_value: undefined,
        ip_address: "203.0.113.1",
      },
    });
  });

  it("x-forwarded-forが無ければunknownを記録する", async () => {
    await mockHeaders(null);

    await recordAuditLog({ staffId: "staff-1", action: "logout" });

    expect(prismaMock.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ ip_address: "unknown" }),
    });
  });

  it("target/before/afterを指定すればそのまま記録する", async () => {
    await mockHeaders("203.0.113.1");

    await recordAuditLog({
      staffId: "staff-1",
      action: "status_change",
      targetType: "Selection",
      targetId: "selection-1",
      beforeValue: { stage: "entry" },
      afterValue: { stage: "screening" },
    });

    expect(prismaMock.auditLog.create).toHaveBeenCalledWith({
      data: {
        staff_id: "staff-1",
        action: "status_change",
        target_type: "Selection",
        target_id: "selection-1",
        before_value: { stage: "entry" },
        after_value: { stage: "screening" },
        ip_address: "203.0.113.1",
      },
    });
  });

  it("同じ事象を、監視ルールの event 名で構造化ログにも出す（before/after は出さない）", async () => {
    await mockHeaders("203.0.113.1");
    vi.mocked(logSecurityEvent).mockClear();

    await recordAuditLog({
      staffId: "staff-1",
      action: "export",
      targetType: "Applicant",
      beforeValue: { secret: "x" },
    });

    expect(logSecurityEvent).toHaveBeenCalledWith({
      event: "data.exported",
      result: "success",
      message: "監査ログ: export",
      staffId: "staff-1",
      targetType: "Applicant",
      targetId: undefined,
      severity: undefined,
      outsideBusinessHours: false,
    });
  });
});

describe("auditLogData / logAuditEvent（ほかの更新と同じトランザクションで書くとき）", () => {
  it("auditLogData は DB に書かずに 1 行分の中身を返す", async () => {
    await mockHeaders("203.0.113.9");
    prismaMock.auditLog.create.mockClear();

    const data = await auditLogData({
      staffId: "staff-1",
      action: "delete_applicant",
      targetType: "Applicant",
      targetId: "applicant-1",
    });

    expect(data).toEqual({
      staff_id: "staff-1",
      action: "delete_applicant",
      target_type: "Applicant",
      target_id: "applicant-1",
      before_value: undefined,
      after_value: undefined,
      ip_address: "203.0.113.9",
    });
    expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
  });

  it("delete_applicant は構造化ログの applicant.deleted になる", async () => {
    vi.mocked(logSecurityEvent).mockClear();

    await logAuditEvent({ staffId: "staff-1", action: "delete_applicant", targetType: "Applicant", targetId: "applicant-1" });

    expect(logSecurityEvent).toHaveBeenCalledWith({
      event: "applicant.deleted",
      result: "success",
      message: "監査ログ: delete_applicant",
      staffId: "staff-1",
      targetType: "Applicant",
      targetId: "applicant-1",
      severity: undefined,
      outsideBusinessHours: false,
    });
  });
});

describe("logAuditEvent の outsideBusinessHours と severity", () => {
  const logged = () => vi.mocked(logSecurityEvent).mock.lastCall![0];

  it.each(["export", "delete_applicant"] as const)("%s は判定の結果（true / false）を付ける", async (action) => {
    for (const outside of [true, false]) {
      vi.mocked(isOutsideBusinessHoursNow).mockResolvedValue(outside);

      await logAuditEvent({ staffId: "staff-1", action });

      expect(logged().outsideBusinessHours).toBe(outside);
    }
  });

  it.each([
    "login",
    "logout",
    "document_export",
    "status_change",
    "offer",
    "acceptance",
    "line_send",
    "edit_applicant",
    "business_hours_change",
  ] as const)("%s は判定せず、値を付けない", async (action) => {
    await logAuditEvent({ staffId: "staff-1", action });

    expect(logged().outsideBusinessHours).toBeUndefined();
    expect(isOutsideBusinessHoursNow).not.toHaveBeenCalled();
  });

  it("業務時間の変更は settings.business_hours_changed を NOTICE で出し、変更前後の値は出さない", async () => {
    vi.mocked(logSecurityEvent).mockClear();

    await logAuditEvent({
      staffId: "staff-1",
      action: "business_hours_change",
      targetType: "BusinessHours",
      beforeValue: { startMinute: 540 },
      afterValue: { startMinute: 600 },
    });

    expect(logSecurityEvent).toHaveBeenCalledWith({
      event: "settings.business_hours_changed",
      severity: "NOTICE",
      result: "success",
      message: "監査ログ: business_hours_change",
      staffId: "staff-1",
      targetType: "BusinessHours",
      targetId: undefined,
      outsideBusinessHours: undefined,
    });
  });
});
