import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { logPermissionDenied, logSecurityEvent } from "@/lib/security-log";
import { deleteApplicantFiles } from "@/lib/firebase/storage";
import { purgeExportFiles } from "@/lib/jobs/sweeper";
import { auditLogData, logAuditEvent } from "@/lib/audit-log";
import { revalidatePath } from "next/cache";
import { APPLICANT_ACCESS_DENIED } from "@/lib/applicant-access";
import { createApplicant, deleteApplicant, issueLineRegistrationToken } from "./actions";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/auth", () => ({
  getCurrentStaff: vi.fn(),
}));
vi.mock("@/lib/security-log", () => ({
  logPermissionDenied: vi.fn(),
  logSecurityEvent: vi.fn(),
}));
vi.mock("@/lib/firebase/storage", () => ({
  deleteApplicantFiles: vi.fn(),
}));
vi.mock("@/lib/jobs/sweeper", () => ({ purgeExportFiles: vi.fn() }));
vi.mock("@/lib/audit-log", () => ({
  auditLogData: vi.fn(),
  logAuditEvent: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;
const APPLICANT_ID = "11111111-1111-4111-8111-111111111111";
const STAFF_ID = "44444444-4444-4444-8444-444444444441";
const STAFF_ID_2 = "44444444-4444-4444-8444-444444444442";
const mockStaff = { id: STAFF_ID, name: "テスト太郎", role: "admin" } as never;

function buildForm(fields: Record<string, string | string[]>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (Array.isArray(value)) {
      value.forEach((v) => form.append(key, v));
    } else {
      form.set(key, value);
    }
  }
  return form;
}

beforeEach(() => {
  vi.resetAllMocks();
  mockReset(prismaMock);
  // 既定は「見てよい応募者」。拒否のテストでは 0 にする
  prismaMock.applicant.count.mockResolvedValue(1);
});

describe("createApplicant", () => {
  it("未ログインなら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    const form = buildForm({ last_name: "山田", first_name: "太郎", email: "a@example.com" });

    await expect(createApplicant(form)).rejects.toThrow("ログインが必要です");
    expect(prismaMock.applicant.create).not.toHaveBeenCalled();
  });

  it("閲覧のみロールでは権限エラーになる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID_2, role: "viewer" } as never);
    const form = buildForm({ last_name: "山田", first_name: "太郎", email: "a@example.com" });

    await expect(createApplicant(form)).rejects.toThrow("この操作を行う権限がありません");
    expect(prismaMock.applicant.create).not.toHaveBeenCalled();
  });

  it("氏名が空なら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    const form = buildForm({ last_name: "", first_name: "", email: "a@example.com" });

    await expect(createApplicant(form)).rejects.toThrow("氏名を入力してください");
  });

  it("メールアドレスが空なら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    const form = buildForm({ last_name: "山田", first_name: "太郎", email: "" });

    await expect(createApplicant(form)).rejects.toThrow("メールアドレスを入力してください");
  });

  it("有効な入力で応募者を作成し、タグも紐付ける", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.applicant.create.mockResolvedValue({ id: APPLICANT_ID } as never);
    const form = buildForm({
      last_name: "山田",
      first_name: "太郎",
      email: "a@example.com",
      school_id: "school-1",
      graduation_year: "2027",
      applicant_type: "new_grad",
      hire_type: "new_grad",
      position_type: "sogo",
      tag_ids: ["tag-1", "tag-2"],
    });

    await createApplicant(form);

    expect(prismaMock.applicant.create).toHaveBeenCalledWith({
      data: {
        last_name: "山田",
        first_name: "太郎",
        email: "a@example.com",
        school_id: "school-1",
        graduation_year: 2027,
        applicant_type: "new_grad",
        hire_type: "new_grad",
        position_type: "sogo",
      },
    });
    expect(prismaMock.applicantTag.createMany).toHaveBeenCalledWith({
      data: [
        { applicant_id: APPLICANT_ID, tag_id: "tag-1", tagged_by: STAFF_ID },
        { applicant_id: APPLICANT_ID, tag_id: "tag-2", tagged_by: STAFF_ID },
      ],
    });
  });
});

describe("createApplicant (Selection自動作成)", () => {
  it("デフォルト選考フローがあれば、その最初のステージでSelectionを作成する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.applicant.create.mockResolvedValue({ id: APPLICANT_ID } as never);
    prismaMock.selectionFlow.findFirst.mockResolvedValue({
      id: "flow-1",
      stages: [{ id: "stage-1" }],
    } as never);
    const form = buildForm({ last_name: "山田", first_name: "太郎", email: "a@example.com" });

    await createApplicant(form);

    expect(prismaMock.selection.create).toHaveBeenCalledWith({
      data: { applicant_id: APPLICANT_ID, flow_id: "flow-1", current_stage_id: "stage-1" },
    });
  });

  it("デフォルト選考フローがなければSelectionを作成しない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.applicant.create.mockResolvedValue({ id: APPLICANT_ID } as never);
    prismaMock.selectionFlow.findFirst.mockResolvedValue(null);
    const form = buildForm({ last_name: "山田", first_name: "太郎", email: "a@example.com" });

    await createApplicant(form);

    expect(prismaMock.selection.create).not.toHaveBeenCalled();
  });
});

describe("deleteApplicant", () => {
  const audit = {
    staffId: STAFF_ID,
    action: "delete_applicant",
    targetType: "Applicant",
    targetId: APPLICANT_ID,
  };
  const AUDIT_ROW = { staff_id: STAFF_ID, action: "delete_applicant", ip_address: "unknown" };
  const order = (fn: unknown) => vi.mocked(fn as () => void).mock.invocationCallOrder[0];

  beforeEach(() => {
    vi.mocked(auditLogData).mockResolvedValue(AUDIT_ROW as never);
    prismaMock.$transaction.mockResolvedValue([] as never);
  });

  function expectNotDeleted() {
    expect(deleteApplicantFiles).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
    expect(logSecurityEvent).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  }

  it("未ログインなら例外を投げ、DB もファイルも消さない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    await expect(deleteApplicant(APPLICANT_ID)).rejects.toThrow("ログインが必要です");
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expectNotDeleted();
  });

  it.each(["viewer", "interviewer"])("%s は削除できず、ファイルも消さない", async (role) => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID_2, role } as never);
    await expect(deleteApplicant(APPLICANT_ID)).rejects.toThrow("この操作を行う権限がありません");
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expectNotDeleted();
  });

  it.each(["admin", "recruiter"])(
    "%s は削除と監査ログを同じトランザクションで書き、その後にファイルを消す",
    async (role) => {
      vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID, role } as never);

      await deleteApplicant(APPLICANT_ID);

      expect(prismaMock.applicant.delete).toHaveBeenCalledWith({ where: { id: APPLICANT_ID } });
      expect(auditLogData).toHaveBeenCalledWith(audit);
      // 監査ログには氏名などを入れない（id だけ）
      expect(prismaMock.auditLog.create).toHaveBeenCalledWith({ data: AUDIT_ROW });
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(vi.mocked(prismaMock.$transaction).mock.calls[0][0]).toHaveLength(2);
      expect(logAuditEvent).toHaveBeenCalledWith(audit);
      expect(deleteApplicantFiles).toHaveBeenCalledTimes(1);
      expect(deleteApplicantFiles).toHaveBeenCalledWith(APPLICANT_ID);
      expect(logSecurityEvent).not.toHaveBeenCalled();
      expect(order(prismaMock.$transaction)).toBeLessThan(order(logAuditEvent));
      expect(order(prismaMock.$transaction)).toBeLessThan(order(deleteApplicantFiles));
      expect(revalidatePath).toHaveBeenCalledWith("/applicants");
    }
  );

  it("DB の削除（トランザクション）が失敗したら例外にして、ファイルは消さず、ログも出さない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.$transaction.mockRejectedValue(new Error("db failed"));

    await expect(deleteApplicant(APPLICANT_ID)).rejects.toThrow("db failed");

    expectNotDeleted();
  });

  it.each([
    ["Error", new Error("applicants/secret-name.pdf を消せない")],
    // force: true の deleteFiles は、失敗したファイルのエラーを配列にして返す
    ["エラーの配列", [new Error("a"), new Error("b")]],
  ])("ファイルの削除が失敗（%s）しても削除は成功とし、ERROR のログを残す", async (_name, error) => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    vi.mocked(deleteApplicantFiles).mockRejectedValue(error);

    await expect(deleteApplicant(APPLICANT_ID)).resolves.toBeUndefined();

    expect(logAuditEvent).toHaveBeenCalledWith(audit);
    expect(logSecurityEvent).toHaveBeenCalledTimes(1);
    expect(logSecurityEvent).toHaveBeenCalledWith({
      event: "applicant.deleted",
      result: "failure",
      severity: "ERROR",
      reason: "file_cleanup_failed",
      // 例外の中身（ファイル名など）はログに入れない
      message: "応募者は削除したが、書類のファイルを消せませんでした（手で消す必要あり）",
      staffId: STAFF_ID,
      targetType: "Applicant",
      targetId: APPLICANT_ID,
    });
    expect(revalidatePath).toHaveBeenCalledWith("/applicants");
  });
});

describe("issueLineRegistrationToken", () => {
  it("未ログインなら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    await expect(issueLineRegistrationToken(APPLICANT_ID)).rejects.toThrow(
      "ログインが必要です"
    );
    expect(prismaMock.lineRegistrationToken.create).not.toHaveBeenCalled();
  });

  it("ログイン済みなら64文字のトークンと24時間後の有効期限で作成する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    const before = Date.now();

    await issueLineRegistrationToken(APPLICANT_ID);

    expect(prismaMock.lineRegistrationToken.create).toHaveBeenCalledTimes(1);
    const callArg = prismaMock.lineRegistrationToken.create.mock.calls[0][0].data;
    expect(callArg.applicant_id).toBe(APPLICANT_ID);
    expect(callArg.token).toMatch(/^[0-9a-f]{64}$/);
    expect((callArg.expires_at as Date).getTime()).toBeGreaterThan(
      before + 23 * 60 * 60 * 1000
    );
  });

  it("発行し直すと、同じ応募者の前の未使用トークンを同じトランザクションで失効させる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);

    await issueLineRegistrationToken(APPLICANT_ID);

    expect(prismaMock.lineRegistrationToken.updateMany).toHaveBeenCalledWith({
      where: { applicant_id: APPLICANT_ID, used_at: null },
      data: { used_at: expect.any(Date) },
    });
    // 失効を先に実行する（後だと、いま作ったトークンまで失効する）
    expect(prismaMock.lineRegistrationToken.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      prismaMock.lineRegistrationToken.create.mock.invocationCallOrder[0]
    );
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
  });

  it("閲覧のみロールでは失効も発行もしない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID_2, role: "viewer" } as never);
    await expect(issueLineRegistrationToken(APPLICANT_ID)).rejects.toThrow(
      "この操作を行う権限がありません"
    );
    expect(prismaMock.lineRegistrationToken.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.lineRegistrationToken.create).not.toHaveBeenCalled();
  });
});

describe("見てよい応募者かの確認", () => {
  const restricted = { id: STAFF_ID, role: "recruiter", position_type_access: "gino" } as never;
  const operations: [string, (id: string) => Promise<unknown>][] = [
    ["deleteApplicant", (id: string) => deleteApplicant(id)],
    ["issueLineRegistrationToken", (id: string) => issueLineRegistrationToken(id)],
  ];

  function expectNothingWritten() {
    expect(prismaMock.applicant.delete).not.toHaveBeenCalled();
    expect(deleteApplicantFiles).not.toHaveBeenCalled();
    expect(prismaMock.lineRegistrationToken.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.lineRegistrationToken.create).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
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

describe("createApplicant の職種区分の確認（FR095）", () => {
  const staffWith = (position_type_access: "sogo" | "gino" | "both") =>
    ({ id: STAFF_ID, role: "recruiter", position_type_access }) as never;
  const form = (position_type: string) =>
    buildForm({ last_name: "山田", first_name: "太郎", email: "a@example.com", position_type });

  beforeEach(() => {
    prismaMock.applicant.create.mockResolvedValue({ id: APPLICANT_ID } as never);
  });

  it.each(["both_sides", "SOGO", " sogo", "null"])("職種区分 %j は不正として作らない", async (value) => {
    vi.mocked(getCurrentStaff).mockResolvedValue(staffWith("both"));
    await expect(createApplicant(form(value))).rejects.toThrow("職種区分が不正です");
    expect(prismaMock.applicant.create).not.toHaveBeenCalled();
  });

  it.each([
    ["sogo", "gino"],
    ["gino", "sogo"],
  ] as const)("%s だけのスタッフは %s の応募者を作れず、拒否を記録する", async (access, value) => {
    vi.mocked(getCurrentStaff).mockResolvedValue(staffWith(access));

    await expect(createApplicant(form(value))).rejects.toThrow("この職種区分の応募者は登録できません");

    expect(logPermissionDenied).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      permission: "applicant_access",
      targetType: "Applicant",
    });
    expect(prismaMock.applicant.create).not.toHaveBeenCalled();
    expect(prismaMock.applicantTag.createMany).not.toHaveBeenCalled();
    expect(prismaMock.selection.create).not.toHaveBeenCalled();
  });

  it.each([
    ["sogo", "sogo", "sogo"],
    ["sogo", "", null],
    ["gino", "gino", "gino"],
    ["gino", "", null],
    ["both", "sogo", "sogo"],
    ["both", "gino", "gino"],
  ] as const)("%s のスタッフは職種区分 %j で作れる", async (access, value, saved) => {
    vi.mocked(getCurrentStaff).mockResolvedValue(staffWith(access));

    await createApplicant(form(value));

    expect(prismaMock.applicant.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ position_type: saved }),
    });
    expect(logPermissionDenied).not.toHaveBeenCalled();
  });
});

describe("deleteApplicant の書き出しのファイルの後片付け", () => {
  beforeEach(() => vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff));

  it("DB の削除の後に、残っている書き出しのファイルを消す", async () => {
    await deleteApplicant(APPLICANT_ID);

    expect(purgeExportFiles).toHaveBeenCalledTimes(1);
    expect(vi.mocked(prismaMock.$transaction).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(purgeExportFiles).mock.invocationCallOrder[0]
    );
  });

  it("消せなくても削除は成功にし、ERROR（export_cleanup_failed）を残す", async () => {
    vi.mocked(purgeExportFiles).mockRejectedValue(new Error("storage down"));

    await expect(deleteApplicant(APPLICANT_ID)).resolves.toBeUndefined();

    expect(logSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: "applicant.deleted", severity: "ERROR", reason: "export_cleanup_failed", targetId: APPLICANT_ID })
    );
    expect(revalidatePath).toHaveBeenCalledWith("/applicants");
  });

  it("書類のファイルを消せなくても、書き出しのファイルは消しに行く", async () => {
    vi.mocked(deleteApplicantFiles).mockRejectedValue(new Error("storage down"));

    await deleteApplicant(APPLICANT_ID);

    expect(purgeExportFiles).toHaveBeenCalled();
  });

  it("DB の削除が失敗したら、消しに行かない", async () => {
    prismaMock.$transaction.mockRejectedValue(new Error("db down"));

    await expect(deleteApplicant(APPLICANT_ID)).rejects.toThrow("db down");

    expect(purgeExportFiles).not.toHaveBeenCalled();
  });
});
