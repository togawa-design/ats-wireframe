import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { logPermissionDenied } from "@/lib/security-log";
import { APPLICANT_ACCESS_DENIED } from "@/lib/applicant-access";
import { createInterview, deleteInterview, searchInterviewCandidates } from "./actions";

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
        scheduled_at: new Date("2027-01-01T10:00+09:00"),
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

describe("searchInterviewCandidates", () => {
  const staffOf = (role: string, access = "both") =>
    ({ id: STAFF_ID, role, position_type_access: access }) as never;
  const argsOf = () => prismaMock.selection.findMany.mock.calls[0][0]!;
  // 検索専用の列（小文字にそろえた値、ADR-0002）を、氏名・カナかメールで探す
  const termWhere = (q: string) => ({
    OR: [{ search_name: { contains: q } }, { search_email: { contains: q } }],
  });
  /** 見てよい応募者の条件 + 語ごとの条件（語どうしは AND） */
  const whereOf = (scope: object[], ...terms: string[]) => ({
    applicant: { AND: [{ AND: scope }, ...terms.map(termWhere)] },
  });

  beforeEach(() => {
    vi.mocked(getCurrentStaff).mockResolvedValue(staffOf("admin"));
    prismaMock.selection.findMany.mockResolvedValue([] as never);
  });

  it("候補は選考の id と「姓 名（メール）」で返す", async () => {
    prismaMock.selection.findMany.mockResolvedValue([
      { id: SELECTION_ID, applicant: { last_name: "架空", first_name: "花子", email: "hanako@example.com" } },
    ] as never);

    expect(await searchInterviewCandidates("架空")).toEqual({
      ok: true,
      candidates: [{ selectionId: SELECTION_ID, label: "架空 花子（hanako@example.com）" }],
    });
  });

  it("前後の空白を除き、氏名・カナ・メールの一部で、最大 20 件を新しい順に探す", async () => {
    expect(await searchInterviewCandidates("  abc  ")).toEqual({ ok: true, candidates: [] });

    expect(argsOf().where).toEqual(whereOf([], "abc"));
    expect(argsOf().take).toBe(20);
    expect(argsOf().orderBy).toEqual([{ applicant: { created_at: "desc" } }, { id: "desc" }]);
    expect(argsOf().select).toEqual({
      id: true,
      applicant: { select: { last_name: true, first_name: true, email: true } },
    });
  });

  it("半角・全角の空白で区切った語を、すべて含む応募者を探す", async () => {
    await searchInterviewCandidates("架空\u3000 花子");

    expect(argsOf().where).toEqual(whereOf([], "架空", "花子"));
  });

  it("語は 3 つまで", async () => {
    await searchInterviewCandidates("a b c d");

    expect(argsOf().where).toEqual(whereOf([], "a", "b", "c"));
  });

  it("50 文字を超える入力は 50 文字で切る", async () => {
    await searchInterviewCandidates(`${"あ".repeat(50)}いうえ`);

    expect(argsOf().where).toEqual(whereOf([], "あ".repeat(50)));
  });

  it("制御文字は除く", async () => {
    await searchInterviewCandidates("架\u0000空\u007f");

    expect(argsOf().where).toEqual(whereOf([], "架空"));
  });

  it("タブ・改行は空白とみなし、語の区切りにする（表計算からの貼り付け）", async () => {
    await searchInterviewCandidates("架空\t太郎\n");

    expect(argsOf().where).toEqual(whereOf([], "架空", "太郎"));
  });

  it.each(["", "   ", "\u3000", "\u0000", undefined, null, 1, ["架空"], { contains: "" }])(
    "空や文字列でない入力(%j)は、DB を引かずに空を返す",
    async (query) => {
      expect(await searchInterviewCandidates(query)).toEqual({ ok: true, candidates: [] });
      expect(prismaMock.selection.findMany).not.toHaveBeenCalled();
    }
  );

  it("未ログインならエラーを返し、DB を引かない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);

    expect(await searchInterviewCandidates("架空")).toEqual({ ok: false, error: "ログインし直してください" });
    expect(prismaMock.selection.findMany).not.toHaveBeenCalled();
  });

  it("閲覧のみ(面接を記録できない)ならエラーを返して記録し、DB を引かない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(staffOf("viewer"));

    expect(await searchInterviewCandidates("架空")).toEqual({
      ok: false,
      error: "面接を記録する権限がありません",
    });
    expect(logPermissionDenied).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      permission: "record_interview",
      targetType: "InterviewCandidates",
    });
    expect(prismaMock.selection.findMany).not.toHaveBeenCalled();
  });

  it("面接官は担当の応募者に限り、権限の拒否は記録しない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(staffOf("interviewer"));

    await searchInterviewCandidates("架空");

    expect(argsOf().where).toEqual(whereOf([{ selection: { assigned_to: STAFF_ID } }], "架空"));
    expect(logPermissionDenied).not.toHaveBeenCalled();
  });

  it("職種区分に制限のあるスタッフは、その区分と未設定の応募者に限る", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(staffOf("recruiter", "gino"));

    await searchInterviewCandidates("架空");

    expect(argsOf().where).toEqual(
      whereOf([{ OR: [{ position_type: "gino" }, { position_type: null }] }], "架空")
    );
  });
});

describe("createInterview の面接日時（サーバーの時間帯が UTC）", () => {
  // 本番（Cloud Run）と同じ UTC にして確かめる。手元の時間帯（日本）だと、時差なしの読み方でも通ってしまう
  beforeEach(() => {
    vi.stubEnv("TZ", "UTC");
    expect(new Date(2027, 0, 1).getTimezoneOffset()).toBe(0);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  beforeEach(() => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.selection.findUniqueOrThrow.mockResolvedValue({ current_stage_id: "stage-1" } as never);
  });

  const form = (scheduled_at: string) =>
    buildForm({ selection_id: SELECTION_ID, interviewer_id: STAFF_ID_2, scheduled_at });

  it.each([
    ["昼", "2027-01-15T10:00", "2027-01-15T01:00:00.000Z"],
    ["日本時間の 0 時（UTC では前の年）", "2027-01-01T00:00", "2026-12-31T15:00:00.000Z"],
    ["8:59（UTC では前の日）", "2027-01-15T08:59", "2027-01-14T23:59:00.000Z"],
    ["9:00（UTC でも同じ日）", "2027-01-15T09:00", "2027-01-15T00:00:00.000Z"],
    ["23:59", "2027-01-15T23:59", "2027-01-15T14:59:00.000Z"],
  ])("日本時間として保存する: %s", async (_label, input, iso) => {
    await createInterview(form(input));

    expect(prismaMock.interview.create.mock.calls[0][0].data.scheduled_at).toEqual(new Date(iso));
  });

  it.each(["abc", "2027-01-15", "2027-02-30T10:00", "2027-01-15T24:00", "2027-01-15T10:00Z"])(
    "不正な日時（%s）は拒否して、何も書き込まない",
    async (input) => {
      await expect(createInterview(form(input))).rejects.toThrow("面接予定日時が不正です");
      expect(prismaMock.interview.create).not.toHaveBeenCalled();
    }
  );
});
