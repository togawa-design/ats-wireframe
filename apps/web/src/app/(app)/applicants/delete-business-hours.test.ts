import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { deleteApplicantFiles } from "@/lib/firebase/storage";
import { deleteApplicant } from "./actions";

// deleteApplicant から構造化ログの 1 行までを、本物の audit-log・business-hours・security-log で通す
vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/auth", () => ({ getCurrentStaff: vi.fn() }));
vi.mock("@/lib/firebase/storage", () => ({ deleteApplicantFiles: vi.fn() }));
vi.mock("@/lib/jobs/sweeper", () => ({ purgeExportFiles: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Map()) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;
const APPLICANT_ID = "11111111-1111-4111-8111-111111111111";

const captured: string[] = [];
const deletedLines = () =>
  captured.map((line) => JSON.parse(line)).filter((l) => l.event === "applicant.deleted");

beforeEach(() => {
  mockReset(prismaMock);
  vi.mocked(deleteApplicantFiles).mockReset();
  vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin" } as never);
  prismaMock.applicant.count.mockResolvedValue(1);
  prismaMock.$transaction.mockResolvedValue([] as never);
  prismaMock.businessHours.findUnique.mockResolvedValue(null);
  captured.length = 0;
  vi.spyOn(console, "log").mockImplementation((line) => void captured.push(String(line)));
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("deleteApplicant の構造化ログの outsideBusinessHours", () => {
  it.each([
    ["月曜 8:59", "2026-12-28T08:59:59+09:00", true],
    ["月曜 9:00 ちょうど", "2026-12-28T09:00:00+09:00", false],
    ["月曜 18:59", "2026-12-28T18:59:59+09:00", false],
    ["月曜 19:00 ちょうど", "2026-12-28T19:00:00+09:00", true],
    ["土曜の正午", "2027-01-02T12:00:00+09:00", true],
  ])("%s の削除", async (_name, now, outside) => {
    vi.setSystemTime(new Date(now));

    await deleteApplicant(APPLICANT_ID);

    expect(deletedLines()).toHaveLength(1);
    expect(deletedLines()[0].outsideBusinessHours).toBe(outside);
  });

  it("業務時間の設定が読めなくても成功とし、true でログを出してファイルを消す", async () => {
    vi.setSystemTime(new Date("2026-12-28T12:00:00+09:00"));
    prismaMock.businessHours.findUnique.mockRejectedValue(new Error("db failed"));

    await expect(deleteApplicant(APPLICANT_ID)).resolves.toBeUndefined();

    expect(deletedLines()[0]).toMatchObject({ result: "success", outsideBusinessHours: true });
    expect(deleteApplicantFiles).toHaveBeenCalledWith(APPLICANT_ID);
  });
});
