import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { logPermissionDenied } from "@/lib/security-log";
import {
  accessibleApplicantWhere,
  APPLICANT_ACCESS_DENIED,
  assertApplicantAccessible,
  assertSelectionsAccessible,
  canAccessApplicant,
} from "./applicant-access";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/security-log", () => ({
  logPermissionDenied: vi.fn(),
}));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;

type Staff = Parameters<typeof accessibleApplicantWhere>[0];

const own = { selection: { assigned_to: "staff-1" } };
const position = (type: "sogo" | "gino") => ({ OR: [{ position_type: type }, { position_type: null }] });

describe("accessibleApplicantWhere", () => {
  const cases: [Staff["role"], Staff["position_type_access"], object[]][] = [
    ["admin", "both", []],
    ["admin", "sogo", [position("sogo")]],
    ["admin", "gino", [position("gino")]],
    ["recruiter", "both", []],
    ["recruiter", "sogo", [position("sogo")]],
    ["recruiter", "gino", [position("gino")]],
    ["viewer", "both", []],
    ["viewer", "sogo", [position("sogo")]],
    ["viewer", "gino", [position("gino")]],
    ["interviewer", "both", [own]],
    ["interviewer", "sogo", [own, position("sogo")]],
    ["interviewer", "gino", [own, position("gino")]],
  ];

  it.each(cases)("%s / %s の条件", (role, access, conditions) => {
    expect(accessibleApplicantWhere({ id: "staff-1", role, position_type_access: access })).toEqual({
      AND: conditions,
    });
  });
});

const ID = "11111111-1111-4111-8111-111111111111";
const ID_2 = "22222222-2222-4222-8222-222222222222";
const interviewer: Staff = { id: "staff-1", role: "interviewer", position_type_access: "sogo" };
const where = accessibleApplicantWhere(interviewer);

beforeEach(() => {
  vi.resetAllMocks();
  mockReset(prismaMock);
});

describe("canAccessApplicant", () => {
  it.each([
    [1, true],
    [0, false],
  ])("件数が %i なら %s（id と、見てよい条件の両方で数える）", async (count, expected) => {
    prismaMock.applicant.count.mockResolvedValue(count);
    expect(await canAccessApplicant(interviewer, ID)).toBe(expected);
    expect(prismaMock.applicant.count).toHaveBeenCalledWith({ where: { AND: [{ id: ID }, where] } });
  });

  it.each(["", "applicant-1", ` ${ID}`, `${ID}0`, ID.slice(1)])(
    "UUID の形でない %j は、DB に問い合わせず false",
    async (id) => {
      expect(await canAccessApplicant(interviewer, id)).toBe(false);
      expect(prismaMock.applicant.count).not.toHaveBeenCalled();
    }
  );

  it("文字列でない値も false", async () => {
    expect(await canAccessApplicant(interviewer, { not: ID } as never)).toBe(false);
    expect(prismaMock.applicant.count).not.toHaveBeenCalled();
  });
});

describe("assertApplicantAccessible", () => {
  it("扱ってよければ何も記録しない", async () => {
    prismaMock.applicant.count.mockResolvedValue(1);
    await expect(assertApplicantAccessible(interviewer, ID)).resolves.toBeUndefined();
    expect(logPermissionDenied).not.toHaveBeenCalled();
  });

  it("駄目なら permission.denied を記録して例外", async () => {
    prismaMock.applicant.count.mockResolvedValue(0);
    await expect(assertApplicantAccessible(interviewer, ID)).rejects.toThrow(APPLICANT_ACCESS_DENIED);
    expect(logPermissionDenied).toHaveBeenCalledWith({
      staffId: "staff-1",
      permission: "applicant_access",
      targetType: "Applicant",
      targetId: ID,
    });
  });
});

describe("assertSelectionsAccessible", () => {
  it("すべて扱ってよければ通る（重複は 1 件と数える）", async () => {
    prismaMock.selection.count.mockResolvedValue(2);
    await expect(assertSelectionsAccessible(interviewer, [ID, ID_2, ID])).resolves.toBeUndefined();
    expect(prismaMock.selection.count).toHaveBeenCalledWith({
      where: { id: { in: [ID, ID_2] }, applicant: where },
    });
    expect(logPermissionDenied).not.toHaveBeenCalled();
  });

  it("画面の一覧で選べる件数（500 件）でも、問い合わせは 1 回", async () => {
    const ids = Array.from({ length: 500 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    prismaMock.selection.count.mockResolvedValue(500);
    await assertSelectionsAccessible(interviewer, ids);
    expect(prismaMock.selection.count).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["1 件でも数が足りない", [ID, ID_2], 1],
    ["どれも数えられない", [ID], 0],
  ])("%s と拒否する", async (_name, ids, count) => {
    prismaMock.selection.count.mockResolvedValue(count);
    await expect(assertSelectionsAccessible(interviewer, ids)).rejects.toThrow(APPLICANT_ACCESS_DENIED);
    expect(logPermissionDenied).toHaveBeenCalledWith({
      staffId: "staff-1",
      permission: "applicant_access",
      targetType: "Selection",
      // 1 件のときだけ id を残す
      targetId: ids.length === 1 ? ids[0] : undefined,
    });
  });

  it.each([
    ["空の一覧", []],
    ["UUID でない id が混ざる", [ID, "x"]],
  ])("%s は、DB に問い合わせず拒否する", async (_name, ids) => {
    await expect(assertSelectionsAccessible(interviewer, ids)).rejects.toThrow(APPLICANT_ACCESS_DENIED);
    expect(prismaMock.selection.count).not.toHaveBeenCalled();
    expect(logPermissionDenied).toHaveBeenCalledTimes(1);
  });
});

describe("assertSelectionsAccessible の記録の targetId", () => {
  it.each([
    ["1 件", [ID], ID],
    ["同じ id が 2 つ", [ID, ID], ID],
    ["2 件", [ID, ID_2], undefined],
    ["UUID でない 1 件", ["x"], undefined],
    ["空", [], undefined],
  ])("%s なら targetId は %s", async (_name, ids, targetId) => {
    prismaMock.selection.count.mockResolvedValue(0);
    await expect(assertSelectionsAccessible(interviewer, ids)).rejects.toThrow(APPLICANT_ACCESS_DENIED);
    expect(vi.mocked(logPermissionDenied).mock.calls[0][0].targetId).toBe(targetId);
  });
});
