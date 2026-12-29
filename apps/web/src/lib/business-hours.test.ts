import { describe, expect, it, vi } from "vitest";
import { mockDeep, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { DEFAULT_BUSINESS_HOURS, getBusinessHours, isOutsideBusinessHoursNow } from "./business-hours";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;

describe("getBusinessHours", () => {
  it("保存されていなければ既定（平日 9〜19 時）を返し、行は作らない", async () => {
    prismaMock.businessHours.findUnique.mockResolvedValue(null);

    await expect(getBusinessHours()).resolves.toEqual(DEFAULT_BUSINESS_HOURS);

    expect(prismaMock.businessHours.findUnique).toHaveBeenCalledWith({ where: { id: 1 } });
    expect(prismaMock.businessHours.create).not.toHaveBeenCalled();
    expect(prismaMock.businessHours.upsert).not.toHaveBeenCalled();
  });

  it("保存されていればその値を返す", async () => {
    prismaMock.businessHours.findUnique.mockResolvedValue({
      id: 1,
      weekdays: [0, 6],
      start_minute: 600,
      end_minute: 720,
      updated_by: null,
      updated_at: new Date(),
    });

    await expect(getBusinessHours()).resolves.toEqual({ weekdays: [0, 6], startMinute: 600, endMinute: 720 });
  });

  it("DB の読み出しに失敗したら例外にする（既定値でごまかさない）", async () => {
    prismaMock.businessHours.findUnique.mockRejectedValue(new Error("db failed"));

    await expect(getBusinessHours()).rejects.toThrow("db failed");
  });
});

describe("isOutsideBusinessHoursNow", () => {
  it.each([
    ["2026-12-28T08:59:59+09:00", true],
    ["2026-12-28T09:00:00+09:00", false],
    ["2026-12-28T18:59:59+09:00", false],
    ["2026-12-28T19:00:00+09:00", true],
    ["2027-01-02T12:00:00+09:00", true],
  ])("行が無ければ既定で判定する（%s は %s）", async (iso, outside) => {
    prismaMock.businessHours.findUnique.mockResolvedValue(null);

    await expect(isOutsideBusinessHoursNow(new Date(iso))).resolves.toBe(outside);
  });

  it("保存した設定で判定する", async () => {
    prismaMock.businessHours.findUnique.mockResolvedValue({ weekdays: [6], start_minute: 600, end_minute: 780 } as never);

    await expect(isOutsideBusinessHoursNow(new Date("2027-01-02T12:00:00+09:00"))).resolves.toBe(false);
    await expect(isOutsideBusinessHoursNow(new Date("2026-12-28T12:00:00+09:00"))).resolves.toBe(true);
  });

  it("設定を読めなければ、業務時間内の時刻でも true（例外にしない）", async () => {
    prismaMock.businessHours.findUnique.mockRejectedValue(new Error("db failed"));

    await expect(isOutsideBusinessHoursNow(new Date("2026-12-28T12:00:00+09:00"))).resolves.toBe(true);
  });
});
