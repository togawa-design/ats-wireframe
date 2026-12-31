import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { exportInvalidatedByDeletion } from "./export-validity";

vi.mock("@/lib/prisma", () => ({ prisma: mockDeep<PrismaClient>() }));
const db = prisma as unknown as DeepMockProxy<PrismaClient>;

beforeEach(() => mockReset(db));

describe("exportInvalidatedByDeletion", () => {
  const startedAt = new Date("2026-12-30T00:00:00Z");

  it("作り始めの時刻がなければ、渡さない側に倒す", async () => {
    await expect(exportInvalidatedByDeletion(null)).resolves.toBe(true);
    expect(db.auditLog.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    [{ id: "d" }, true],
    [null, false],
  ])("作り始め以後の削除が %j なら %s", async (found, expected) => {
    db.auditLog.findFirst.mockResolvedValue(found as never);

    await expect(exportInvalidatedByDeletion(startedAt)).resolves.toBe(expected);
    expect(db.auditLog.findFirst.mock.calls[0][0]!.where).toEqual({ action: "delete_applicant", created_at: { gte: startedAt } });
  });
});
