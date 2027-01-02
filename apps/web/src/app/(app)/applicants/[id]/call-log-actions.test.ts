import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { logPermissionDenied } from "@/lib/security-log";
import { APPLICANT_ACCESS_DENIED } from "@/lib/applicant-access";
import { recordAuditLog } from "@/lib/audit-log";
import { createCallLog, updateApplicantCallStatus } from "./call-log-actions";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/auth", () => ({
  getCurrentStaff: vi.fn(),
}));
vi.mock("@/lib/audit-log", () => ({
  recordAuditLog: vi.fn(),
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

function buildForm(fields: Record<string, string>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return form;
}

beforeEach(() => {
  vi.resetAllMocks();
  mockReset(prismaMock);
  // 既定は「見てよい応募者」。拒否のテストでは 0 にする
  prismaMock.applicant.count.mockResolvedValue(1);
});

describe("createCallLog", () => {
  it("未ログインなら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    await expect(
      createCallLog(APPLICANT_ID, buildForm({ called_at: "2026-10-15T10:00", result: "不在" }))
    ).rejects.toThrow("ログインが必要です");
    expect(prismaMock.callLog.create).not.toHaveBeenCalled();
  });

  it("閲覧のみロールでは権限エラーになる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID_2, role: "viewer" } as never);
    await expect(
      createCallLog(APPLICANT_ID, buildForm({ called_at: "2026-10-15T10:00", result: "不在" }))
    ).rejects.toThrow("この操作を行う権限がありません");
  });

  it("架電日時が無ければ例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    await expect(createCallLog(APPLICANT_ID, buildForm({ result: "不在" }))).rejects.toThrow(
      "架電日時を入力してください"
    );
  });

  it("架電結果が無ければ例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    await expect(
      createCallLog(APPLICANT_ID, buildForm({ called_at: "2026-10-15T10:00" }))
    ).rejects.toThrow("架電結果を選択してください");
  });

  it("有効な入力ならCallLogを作成し監査ログを記録する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);

    await createCallLog(
      APPLICANT_ID,
      buildForm({ called_at: "2026-10-15T10:00", result: "つながった", note: "来週再架電予定" })
    );

    expect(prismaMock.callLog.create).toHaveBeenCalledWith({
      data: {
        applicant_id: APPLICANT_ID,
        staff_id: STAFF_ID,
        called_at: new Date("2026-10-15T10:00+09:00"),
        result: "つながった",
        note: "来週再架電予定",
      },
    });
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      action: "edit_applicant",
      targetType: "Applicant",
      targetId: APPLICANT_ID,
      afterValue: { call_log: { called_at: "2026-10-15T10:00", result: "つながった" } },
    });
  });

  it("内容が空ならnoteはnullで保存する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);

    await createCallLog(APPLICANT_ID, buildForm({ called_at: "2026-10-15T10:00", result: "不在" }));

    expect(prismaMock.callLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ note: null }),
    });
  });
});

describe("updateApplicantCallStatus", () => {
  it("未ログインなら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    await expect(updateApplicantCallStatus(APPLICANT_ID, "callback_needed")).rejects.toThrow(
      "ログインが必要です"
    );
    expect(prismaMock.applicant.update).not.toHaveBeenCalled();
  });

  it("閲覧のみロールでは権限エラーになる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID_2, role: "viewer" } as never);
    await expect(updateApplicantCallStatus(APPLICANT_ID, "callback_needed")).rejects.toThrow(
      "この操作を行う権限がありません"
    );
  });

  it("call_statusを更新し監査ログを記録する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);

    await updateApplicantCallStatus(APPLICANT_ID, "no_answer");

    expect(prismaMock.applicant.update).toHaveBeenCalledWith({
      where: { id: APPLICANT_ID },
      data: { call_status: "no_answer" },
    });
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      action: "edit_applicant",
      targetType: "Applicant",
      targetId: APPLICANT_ID,
      afterValue: { call_status: "no_answer" },
    });
  });
});

describe("見てよい応募者かの確認", () => {
  const restricted = { id: STAFF_ID, role: "recruiter", position_type_access: "gino" } as never;
  const operations: [string, (id: string) => Promise<unknown>][] = [
    ["createCallLog", (id: string) => createCallLog(id, buildForm({ called_at: "2026-10-15T10:00", result: "不在" }))],
    ["updateApplicantCallStatus", (id: string) => updateApplicantCallStatus(id, "no_answer")],
  ];

  function expectNothingWritten() {
    expect(prismaMock.callLog.create).not.toHaveBeenCalled();
    expect(prismaMock.applicant.update).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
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

describe("createCallLog の架電日時（サーバーの時間帯が UTC）", () => {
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
  });

  const run = (called_at: string) => createCallLog(APPLICANT_ID, buildForm({ called_at, result: "不在" }));

  it.each([
    ["昼", "2026-10-15T10:00", "2026-10-15T01:00:00.000Z"],
    ["日本時間の 0 時（UTC では前の日）", "2026-10-15T00:00", "2026-10-14T15:00:00.000Z"],
    ["8:59（UTC では前の日）", "2026-10-15T08:59", "2026-10-14T23:59:00.000Z"],
    ["9:00（UTC でも同じ日）", "2026-10-15T09:00", "2026-10-15T00:00:00.000Z"],
  ])("日本時間として保存する: %s", async (_label, input, iso) => {
    await run(input);

    expect(prismaMock.callLog.create.mock.calls[0][0].data.called_at).toEqual(new Date(iso));
  });

  it.each(["abc", "2026-10-15", "2026-02-29T10:00", "2026-10-15T10:60", "2026-10-15T10:00+09:00"])(
    "不正な日時（%s）は拒否して、何も書き込まない",
    async (input) => {
      await expect(run(input)).rejects.toThrow("架電日時が不正です");
      expect(prismaMock.callLog.create).not.toHaveBeenCalled();
      expect(recordAuditLog).not.toHaveBeenCalled();
    }
  );
});
