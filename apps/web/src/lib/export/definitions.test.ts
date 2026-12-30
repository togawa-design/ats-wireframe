import { afterEach, describe, expect, it, vi } from "vitest";
import { mockDeep, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { exportDefinitionForJobType, exportJobThreshold, exportParamsFrom, EXPORT_DEFINITIONS } from "./definitions";

vi.mock("@/lib/prisma", () => ({ prisma: mockDeep<PrismaClient>() }));

const db = prisma as unknown as DeepMockProxy<PrismaClient>;
afterEach(() => vi.unstubAllEnvs());

describe("exportJobThreshold", () => {
  it.each([
    [undefined, 50_000],
    ["", 50_000],
    ["0", 50_000],
    ["-1", 50_000],
    ["1.5", 50_000],
    ["abc", 50_000],
    ["1", 1],
    ["40000", 40_000],
  ])("EXPORT_JOB_THRESHOLD=%j は %i", (value, expected) => {
    vi.stubEnv("EXPORT_JOB_THRESHOLD", value as string);
    expect(exportJobThreshold()).toBe(expected);
  });
});

describe("exportParamsFrom", () => {
  it("YYYY-MM-DD の日付だけを残す", () => {
    expect(exportParamsFrom({ from: "2026-01-01", to: "2026-12-31" })).toEqual({ from: "2026-01-01", to: "2026-12-31" });
    expect(exportParamsFrom({ from: "", to: null })).toEqual({});
    expect(exportParamsFrom({ from: "2026-1-1", to: "2026-13-01" })).toEqual({});
    expect(exportParamsFrom({ from: "山田太郎", to: "2026-01-01T00:00" })).toEqual({});
  });
});

describe("件数の数え方", () => {
  it("take を渡したら、そこで数えるのをやめる。渡さなければ全件", async () => {
    db.applicant.count.mockResolvedValue(3);
    db.selection.count.mockResolvedValue(2);

    await EXPORT_DEFINITIONS.applicants.count({ positionType: null }, {}, 11);
    await EXPORT_DEFINITIONS.offers.count({ positionType: null }, {}, 11);
    await EXPORT_DEFINITIONS.applicants.count({ positionType: null }, {});

    expect(db.applicant.count.mock.calls[0][0]).toMatchObject({ take: 11 });
    expect(db.selection.count.mock.calls[0][0]).toMatchObject({ take: 11 });
    expect(db.applicant.count.mock.calls[1][0]).not.toHaveProperty("take");
  });

  it("職種区分が限られていれば、その区分と未設定だけを数える", async () => {
    db.applicant.count.mockResolvedValue(0);
    await EXPORT_DEFINITIONS.applicants.count({ positionType: "gino" }, {}, 2);
    expect(db.applicant.count.mock.calls[0][0]!.where).toMatchObject({ OR: [{ position_type: "gino" }, { position_type: null }] });
  });
});

describe("exportDefinitionForJobType", () => {
  it("種類に対応する定義を返し、分からなければ null", () => {
    expect(exportDefinitionForJobType("export_applicants")?.kind).toBe("applicants");
    expect(exportDefinitionForJobType("export_offers")?.kind).toBe("offers");
    expect(exportDefinitionForJobType("line_send")).toBeNull();
  });
});
