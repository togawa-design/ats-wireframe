import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { logPermissionDenied } from "@/lib/security-log";
import { auditLogData, logAuditEvent } from "@/lib/audit-log";
import { revalidatePath } from "next/cache";
import { updateBusinessHours } from "./actions";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/auth", () => ({
  getCurrentStaff: vi.fn(),
}));
vi.mock("@/lib/security-log", () => ({
  logPermissionDenied: vi.fn(),
}));
vi.mock("@/lib/audit-log", () => ({
  auditLogData: vi.fn(),
  logAuditEvent: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;
const STAFF_ID = "44444444-4444-4444-8444-444444444441";

function form(weekdays: string[], start?: string, end?: string) {
  const data = new FormData();
  for (const day of weekdays) data.append("weekdays", day);
  if (start !== undefined) data.set("start", start);
  if (end !== undefined) data.set("end", end);
  return data;
}

beforeEach(() => {
  vi.resetAllMocks();
  mockReset(prismaMock);
  vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID, role: "admin" } as never);
});

function expectNotSaved() {
  expect(prismaMock.$transaction).not.toHaveBeenCalled();
  expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
  expect(prismaMock.businessHours.upsert).not.toHaveBeenCalled();
  expect(logAuditEvent).not.toHaveBeenCalled();
  expect(revalidatePath).not.toHaveBeenCalled();
}

describe("updateBusinessHours の権限", () => {
  it("未ログインは保存しない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);

    await expect(updateBusinessHours(form(["1"], "09:00", "19:00"))).resolves.toEqual({
      ok: false,
      error: "ログインが必要です",
    });
    expectNotSaved();
  });

  it.each(["recruiter", "interviewer", "viewer"])("%s は拒否して permission.denied を残す", async (role) => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID, role } as never);

    await expect(updateBusinessHours(form(["1"], "09:00", "19:00"))).resolves.toEqual({
      ok: false,
      error: "この操作を行う権限がありません",
    });
    expect(logPermissionDenied).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      permission: "admin",
      targetType: "BusinessHours",
    });
    expectNotSaved();
  });
});

describe("updateBusinessHours の入力の確認", () => {
  it("業務日が空なら保存しない", async () => {
    await expect(updateBusinessHours(form([], "09:00", "19:00"))).resolves.toEqual({
      ok: false,
      error: "業務日を 1 つ以上選んでください",
      field: "weekdays",
    });
    expectNotSaved();
  });

  it.each([
    ["範囲外", ["7"]],
    ["負の数", ["-1"]],
    ["小数", ["1.5"]],
    ["文字", ["mon"]],
    // Number() にすると 0（日曜）や 1 になる値
    ["空文字", [""]],
    ["空白", [" "]],
    ["指数表記", ["1e0"]],
    ["ゼロ詰め", ["01"]],
    ["範囲外が混ざる", ["1", "7"]],
    ["重複", ["1", "1"]],
  ])("曜日の値が%s（%j）なら保存しない", async (_name, days) => {
    await expect(updateBusinessHours(form(days, "09:00", "19:00"))).resolves.toEqual({
      ok: false,
      error: "業務日の指定が正しくありません",
      field: "weekdays",
    });
    expectNotSaved();
  });

  it.each([
    [undefined, "19:00"],
    ["09:00", undefined],
    ["", "19:00"],
    ["9:00", "19:00"],
    ["09:00", "19:60"],
    ["09:00", "24:00"],
  ])("時刻の形が違う（開始 %j・終了 %j）なら保存しない", async (start, end) => {
    await expect(updateBusinessHours(form(["1"], start, end))).resolves.toEqual({
      ok: false,
      error: "開始と終了の時刻を正しく入力してください",
      field: "time",
    });
    expectNotSaved();
  });

  it.each([
    ["06:59", "19:00"],
    ["00:00", "19:00"],
    ["09:00", "22:01"],
    ["09:00", "23:59"],
  ])("7:00〜22:00 の外（%s〜%s）は保存しない", async (start, end) => {
    await expect(updateBusinessHours(form(["1"], start, end))).resolves.toEqual({
      ok: false,
      error: "時刻は 7:00〜22:00 の範囲で入力してください",
      field: "time",
    });
    expectNotSaved();
  });

  it.each([
    ["09:00", "09:00"],
    ["19:00", "09:00"],
  ])("開始が終了以後（%s〜%s）なら保存しない", async (start, end) => {
    await expect(updateBusinessHours(form(["1"], start, end))).resolves.toEqual({
      ok: false,
      error: "終了は開始より後の時刻にしてください",
      field: "time",
    });
    expectNotSaved();
  });
});

describe("updateBusinessHours の保存", () => {
  const AUDIT_ROW = { staff_id: STAFF_ID, action: "business_hours_change" };

  beforeEach(() => {
    vi.mocked(auditLogData).mockResolvedValue(AUDIT_ROW as never);
    prismaMock.$transaction.mockResolvedValue([] as never);
  });

  it("設定と監査ログ（変更前後の値）を同じトランザクションで書き、その後にログを出す", async () => {
    prismaMock.businessHours.findUnique.mockResolvedValue({
      weekdays: [1],
      start_minute: 600,
      end_minute: 660,
    } as never);

    await expect(updateBusinessHours(form(["6", "0", "3"], "08:30", "17:45"))).resolves.toEqual({ ok: true });

    const data = { weekdays: [0, 3, 6], start_minute: 510, end_minute: 1065, updated_by: STAFF_ID };
    const audit = {
      staffId: STAFF_ID,
      action: "business_hours_change",
      targetType: "BusinessHours",
      beforeValue: { weekdays: [1], startMinute: 600, endMinute: 660 },
      afterValue: { weekdays: [0, 3, 6], startMinute: 510, endMinute: 1065 },
    };
    expect(prismaMock.businessHours.upsert).toHaveBeenCalledWith({
      where: { id: 1 },
      create: { id: 1, ...data },
      update: data,
    });
    expect(auditLogData).toHaveBeenCalledWith(audit);
    expect(prismaMock.auditLog.create).toHaveBeenCalledWith({ data: AUDIT_ROW });
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(vi.mocked(prismaMock.$transaction).mock.calls[0][0]).toHaveLength(2);
    expect(logAuditEvent).toHaveBeenCalledWith(audit);
    expect(prismaMock.$transaction.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(logAuditEvent).mock.invocationCallOrder[0]
    );
    expect(revalidatePath).toHaveBeenCalledWith("/masters/business-hours");
  });

  it("初めての保存では、変更前の値は既定（平日 9〜19 時）", async () => {
    await updateBusinessHours(form(["1"], "09:00", "18:00"));

    expect(auditLogData).toHaveBeenCalledWith(
      expect.objectContaining({ beforeValue: { weekdays: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1140 } })
    );
  });

  it.each([
    ["07:00", "22:00"],
    ["09:00", "09:01"],
  ])("境目の値（%s〜%s）は保存できる", async (start, end) => {
    await expect(updateBusinessHours(form(["0", "1", "2", "3", "4", "5", "6"], start, end))).resolves.toEqual({
      ok: true,
    });
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
  });

  it("DB の保存に失敗したら例外にして、ログは出さない", async () => {
    prismaMock.$transaction.mockRejectedValue(new Error("db failed"));

    await expect(updateBusinessHours(form(["1"], "09:00", "19:00"))).rejects.toThrow("db failed");

    expect(logAuditEvent).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});
