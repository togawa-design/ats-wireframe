import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { logPermissionDenied } from "@/lib/security-log";
import { APPLICANT_ACCESS_DENIED } from "@/lib/applicant-access";
import { syncApplicantRichMenu } from "@/lib/line/rich-menu-sync";
import { updateApplicantTags } from "./tag-actions";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/auth", () => ({
  getCurrentStaff: vi.fn(),
}));
vi.mock("@/lib/line/rich-menu-sync", () => ({
  syncApplicantRichMenu: vi.fn(),
}));
vi.mock("@/lib/security-log", () => ({
  logPermissionDenied: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;
const APPLICANT_ID = "11111111-1111-4111-8111-111111111111";
const STAFF_ID = "44444444-4444-4444-8444-444444444441";
const STAFF_ID_2 = "44444444-4444-4444-8444-444444444442";
const mockStaff = { id: STAFF_ID, role: "admin" } as never;

function tagsForm(tagIds: string[]) {
  const form = new FormData();
  for (const id of tagIds) form.append("tag_ids", id);
  return form;
}

beforeEach(() => {
  vi.resetAllMocks();
  mockReset(prismaMock);
  // 既定は「見てよい応募者」。拒否のテストでは 0 にする
  prismaMock.applicant.count.mockResolvedValue(1);
});

describe("updateApplicantTags", () => {
  it("未ログインなら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    await expect(updateApplicantTags(APPLICANT_ID, tagsForm([]))).rejects.toThrow(
      "ログインが必要です"
    );
  });

  it("閲覧のみロールでは権限エラーになる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID_2, role: "viewer" } as never);
    await expect(updateApplicantTags(APPLICANT_ID, tagsForm([]))).rejects.toThrow(
      "この操作を行う権限がありません"
    );
  });

  it("既存タグを削除してから新しいタグを一括登録する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);

    await updateApplicantTags(APPLICANT_ID, tagsForm(["tag-1", "tag-2"]));

    expect(prismaMock.applicantTag.deleteMany).toHaveBeenCalledWith({
      where: { applicant_id: APPLICANT_ID },
    });
    expect(prismaMock.applicantTag.createMany).toHaveBeenCalledWith({
      data: [
        { applicant_id: APPLICANT_ID, tag_id: "tag-1", tagged_by: STAFF_ID },
        { applicant_id: APPLICANT_ID, tag_id: "tag-2", tagged_by: STAFF_ID },
      ],
    });
    expect(syncApplicantRichMenu).toHaveBeenCalledWith(APPLICANT_ID);
  });

  it("タグを全て外す場合はcreateManyを呼ばない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    vi.mocked(prismaMock.applicantTag.createMany).mockClear();

    await updateApplicantTags(APPLICANT_ID, tagsForm([]));

    expect(prismaMock.applicantTag.deleteMany).toHaveBeenCalledWith({
      where: { applicant_id: APPLICANT_ID },
    });
    expect(prismaMock.applicantTag.createMany).not.toHaveBeenCalled();
    expect(syncApplicantRichMenu).toHaveBeenCalledWith(APPLICANT_ID);
  });
});

describe("見てよい応募者かの確認", () => {
  const restricted = { id: STAFF_ID, role: "recruiter", position_type_access: "gino" } as never;
  const operations: [string, (id: string) => Promise<unknown>][] = [
    ["updateApplicantTags", (id: string) => updateApplicantTags(id, tagsForm(["tag-1"]))],
  ];

  function expectNothingWritten() {
    expect(prismaMock.applicantTag.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.applicantTag.createMany).not.toHaveBeenCalled();
    expect(syncApplicantRichMenu).not.toHaveBeenCalled();
  }

  it.each(operations)("%s: 別の職種区分の応募者は拒否して記録し、何も書き込まない", async (_name, run) => {
    vi.mocked(getCurrentStaff).mockResolvedValue(restricted);
    prismaMock.applicant.count.mockResolvedValue(0);

    await expect(run(APPLICANT_ID)).rejects.toThrow(APPLICANT_ACCESS_DENIED);

    expect(prismaMock.applicant.count).toHaveBeenCalledWith({
      where: {
        AND: [
          { id: APPLICANT_ID },
          { AND: [{ OR: [{ position_type: "gino" }, { position_type: null }] }] },
        ],
      },
    });
    expect(logPermissionDenied).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      permission: "applicant_access",
      targetType: "Applicant",
      targetId: APPLICANT_ID,
    });
    expectNothingWritten();
  });

  it.each(operations)("%s: UUID でない id は拒否し、その値は記録に残さない", async (_name, run) => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);

    await expect(run("applicant-x")).rejects.toThrow(APPLICANT_ACCESS_DENIED);

    expect(prismaMock.applicant.count).not.toHaveBeenCalled();
    expect(logPermissionDenied).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      permission: "applicant_access",
      targetType: "Applicant",
      targetId: undefined,
    });
    expectNothingWritten();
  });
});
