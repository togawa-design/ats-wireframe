import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { logPermissionDenied } from "@/lib/security-log";
import { APPLICANT_ACCESS_DENIED } from "@/lib/applicant-access";
import { createInterview, deleteInterview } from "./actions";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/auth", () => ({
  getCurrentStaff: vi.fn(),
}));
vi.mock("@/lib/security-log", () => ({
  logPermissionDenied: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;
const SELECTION_ID = "22222222-2222-4222-8222-222222222221";
const INTERVIEW_ID = "33333333-3333-4333-8333-333333333333";
const STAFF_ID = "44444444-4444-4444-8444-444444444441";
const STAFF_ID_2 = "44444444-4444-4444-8444-444444444442";
const mockStaff = { id: STAFF_ID, name: "テスト太郎", role: "admin" } as never;

function buildForm(fields: Record<string, string>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return form;
}

beforeEach(() => {
  vi.resetAllMocks();
  mockReset(prismaMock);
  // 既定は「見てよい応募者の選考」「有効な面接官」「ある面接記録」
  prismaMock.selection.count.mockResolvedValue(1);
  prismaMock.staff.findFirst.mockResolvedValue({ id: STAFF_ID_2 } as never);
  prismaMock.interview.findUnique.mockResolvedValue({ selection_id: SELECTION_ID } as never);
});

describe("createInterview", () => {
  it("未ログインなら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    const form = buildForm({
      selection_id: SELECTION_ID,
      interviewer_id: STAFF_ID_2,
      scheduled_at: "2027-01-01T10:00",
    });

    await expect(createInterview(form)).rejects.toThrow("ログインが必要です");
  });

  it("必須項目が空なら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    const form = buildForm({ selection_id: "", interviewer_id: "", scheduled_at: "" });

    await expect(createInterview(form)).rejects.toThrow("応募者(選考)を選択してください");
  });

  it("閲覧のみロールでは権限エラーになる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID_2, role: "viewer" } as never);
    const form = buildForm({
      selection_id: SELECTION_ID,
      interviewer_id: STAFF_ID_2,
      scheduled_at: "2027-01-01T10:00",
    });

    await expect(createInterview(form)).rejects.toThrow("この操作を行う権限がありません");
  });

  it("面接官ロールは面接記録を作成できる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID_2, role: "interviewer" } as never);
    prismaMock.selection.findUniqueOrThrow.mockResolvedValue({
      current_stage_id: "stage-1",
    } as never);
    const form = buildForm({
      selection_id: SELECTION_ID,
      interviewer_id: STAFF_ID_2,
      scheduled_at: "2027-01-01T10:00",
    });

    await createInterview(form);
    expect(prismaMock.interview.create).toHaveBeenCalled();
  });

  it("有効な入力で面接記録を作成する(現在のステージを自動セット)", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.selection.findUniqueOrThrow.mockResolvedValue({
      current_stage_id: "stage-1",
    } as never);
    const form = buildForm({
      selection_id: SELECTION_ID,
      interviewer_id: STAFF_ID_2,
      scheduled_at: "2027-01-01T10:00",
      score: "4",
      notes: "良い印象",
    });

    await createInterview(form);

    expect(prismaMock.interview.create).toHaveBeenCalledWith({
      data: {
        selection_id: SELECTION_ID,
        stage_id: "stage-1",
        interviewer_id: STAFF_ID_2,
        scheduled_at: new Date("2027-01-01T10:00"),
        score: 4,
        notes: "良い印象",
      },
    });
  });
});

describe("deleteInterview", () => {
  it("未ログインなら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    await expect(deleteInterview(INTERVIEW_ID)).rejects.toThrow("ログインが必要です");
  });

  it("ログイン済みなら指定IDの面接記録を削除する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    await deleteInterview(INTERVIEW_ID);
    expect(prismaMock.interview.delete).toHaveBeenCalledWith({ where: { id: INTERVIEW_ID } });
  });

  it("面接官ロールは削除できない(評価入力のみ)", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID_2, role: "interviewer" } as never);
    await expect(deleteInterview(INTERVIEW_ID)).rejects.toThrow(
      "この操作を行う権限がありません"
    );
    expect(prismaMock.interview.delete).not.toHaveBeenCalled();
  });
});

describe("createInterview の面接官と応募者の確認", () => {
  const interviewer = { id: STAFF_ID, role: "interviewer", position_type_access: "both" } as never;
  const valid = {
    selection_id: SELECTION_ID,
    interviewer_id: STAFF_ID_2,
    scheduled_at: "2027-01-01T10:00",
  };

  beforeEach(() => {
    prismaMock.selection.findUniqueOrThrow.mockResolvedValue({ current_stage_id: "stage-1" } as never);
  });

  it("面接官ロールは、別の人を指定しても自分に固定する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(interviewer);

    await createInterview(buildForm(valid));

    expect(prismaMock.staff.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: STAFF_ID, is_active: true, role: { not: "viewer" } } })
    );
    expect(prismaMock.interview.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ interviewer_id: STAFF_ID }),
    });
  });

  it("面接官ロールは、面接官の指定が無くても自分で記録できる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(interviewer);

    await createInterview(buildForm({ ...valid, interviewer_id: "" }));

    expect(prismaMock.interview.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ interviewer_id: STAFF_ID }),
    });
  });

  it("面接官の担当外の応募者には記録できず、拒否を記録する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(interviewer);
    prismaMock.selection.count.mockResolvedValue(0);

    await expect(createInterview(buildForm(valid))).rejects.toThrow(APPLICANT_ACCESS_DENIED);

    expect(prismaMock.selection.count).toHaveBeenCalledWith({
      where: {
        id: { in: [SELECTION_ID] },
        applicant: { AND: [{ selection: { assigned_to: STAFF_ID } }] },
      },
    });
    expect(logPermissionDenied).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      permission: "applicant_access",
      targetType: "Selection",
      targetId: SELECTION_ID,
    });
    expect(prismaMock.interview.create).not.toHaveBeenCalled();
  });

  it("別の職種区分の応募者には記録できない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({
      id: STAFF_ID,
      role: "recruiter",
      position_type_access: "gino",
    } as never);
    prismaMock.selection.count.mockResolvedValue(0);

    await expect(createInterview(buildForm(valid))).rejects.toThrow(APPLICANT_ACCESS_DENIED);
    expect(prismaMock.interview.create).not.toHaveBeenCalled();
  });

  it("選考の id が UUID でなければ拒否する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);

    await expect(createInterview(buildForm({ ...valid, selection_id: "x" }))).rejects.toThrow(
      APPLICANT_ACCESS_DENIED
    );
    expect(prismaMock.selection.count).not.toHaveBeenCalled();
    expect(prismaMock.interview.create).not.toHaveBeenCalled();
  });

  it("面接官の id が UUID でなければ、DB に問い合わせずに拒否する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);

    await expect(createInterview(buildForm({ ...valid, interviewer_id: "x" }))).rejects.toThrow(
      "面接官が見つかりません"
    );
    expect(prismaMock.staff.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.interview.create).not.toHaveBeenCalled();
  });

  it("停止中・閲覧のみ・存在しないスタッフは面接官にできない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.staff.findFirst.mockResolvedValue(null);

    await expect(createInterview(buildForm(valid))).rejects.toThrow("面接官が見つかりません");
    expect(prismaMock.staff.findFirst).toHaveBeenCalledWith({
      where: { id: STAFF_ID_2, is_active: true, role: { not: "viewer" } },
      select: { id: true },
    });
    expect(prismaMock.interview.create).not.toHaveBeenCalled();
  });
});

describe("deleteInterview の確認", () => {
  it("UUID でない id は、DB に問い合わせず、権限が無いときと同じ文で拒否する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);

    await expect(deleteInterview("x")).rejects.toThrow(APPLICANT_ACCESS_DENIED);
    expect(prismaMock.interview.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.interview.delete).not.toHaveBeenCalled();
  });

  it("存在しない面接記録は、権限が無いときと同じ文で拒否する（存在を知らせない）", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.interview.findUnique.mockResolvedValue(null);

    await expect(deleteInterview(INTERVIEW_ID)).rejects.toThrow(APPLICANT_ACCESS_DENIED);
    expect(prismaMock.interview.delete).not.toHaveBeenCalled();
  });

  it("別の職種区分の応募者の面接記録は削除できず、拒否を記録する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({
      id: STAFF_ID,
      role: "recruiter",
      position_type_access: "sogo",
    } as never);
    prismaMock.selection.count.mockResolvedValue(0);

    await expect(deleteInterview(INTERVIEW_ID)).rejects.toThrow(APPLICANT_ACCESS_DENIED);
    expect(logPermissionDenied).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      permission: "applicant_access",
      targetType: "Selection",
      targetId: SELECTION_ID,
    });
    expect(prismaMock.interview.delete).not.toHaveBeenCalled();
  });
});
