import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { logPermissionDenied } from "@/lib/security-log";
import { APPLICANT_ACCESS_DENIED } from "@/lib/applicant-access";
import { sendTextMessage, sendImageMessage } from "@/lib/line/client";
import { uploadOutboundLineImage } from "@/lib/firebase/storage";
import { sendApplicantLineMessage } from "./line-actions";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/auth", () => ({
  getCurrentStaff: vi.fn(),
}));
vi.mock("@/lib/line/client", () => ({
  sendTextMessage: vi.fn(),
  sendImageMessage: vi.fn(),
  describeLineSendError: vi.fn((e: unknown) => (e instanceof Error ? e.message : "LINE送信に失敗しました")),
}));
vi.mock("@/lib/firebase/storage", () => ({
  uploadOutboundLineImage: vi.fn(),
}));
vi.mock("@/lib/public-origin", () => ({
  publicAppOrigin: vi.fn(async () => "https://ats.example.com"),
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

function textForm(text: string) {
  const form = new FormData();
  form.set("text", text);
  return form;
}

function imageForm(file: File) {
  const form = new FormData();
  form.set("file", file);
  return form;
}

function jpgFile(size = 100) {
  return new File([new Uint8Array(size)], "photo.jpg", { type: "image/jpeg" });
}

beforeEach(() => {
  vi.resetAllMocks();
  mockReset(prismaMock);
  // 既定は「見てよい応募者」。拒否のテストでは 0 にする
  prismaMock.applicant.count.mockResolvedValue(1);
});

describe("sendApplicantLineMessage", () => {
  it("未ログインなら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    await expect(sendApplicantLineMessage(APPLICANT_ID, textForm("hi"))).rejects.toThrow(
      "ログインが必要です"
    );
  });

  it("閲覧のみロールでは権限エラーになる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID_2, role: "viewer" } as never);
    await expect(sendApplicantLineMessage(APPLICANT_ID, textForm("hi"))).rejects.toThrow(
      "この操作を行う権限がありません"
    );
  });

  it("応募者が存在しなければ例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.applicant.findUnique.mockResolvedValue(null);
    await expect(sendApplicantLineMessage(APPLICANT_ID, textForm("hi"))).rejects.toThrow(
      "応募者が見つかりません"
    );
  });

  it("中途応募者なら失敗結果を返す", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.applicant.findUnique.mockResolvedValue({
      line_user_id: "U1",
      hire_type: "mid_career",
    } as never);
    await expect(sendApplicantLineMessage(APPLICANT_ID, textForm("hi"))).resolves.toEqual({
      ok: false,
      error: "中途応募者はLINE機能の対象外です",
    });
  });

  it("LINE未連携なら失敗結果を返す", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.applicant.findUnique.mockResolvedValue({
      line_user_id: null,
      hire_type: "new_grad",
    } as never);
    await expect(sendApplicantLineMessage(APPLICANT_ID, textForm("hi"))).resolves.toEqual({
      ok: false,
      error: "LINE未連携の応募者です",
    });
  });

  it("テキストも画像も無ければ失敗結果を返す", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.applicant.findUnique.mockResolvedValue({
      line_user_id: "U1",
      hire_type: "new_grad",
    } as never);
    await expect(sendApplicantLineMessage(APPLICANT_ID, textForm(""))).resolves.toEqual({
      ok: false,
      error: "メッセージを入力するか、画像を選択してください",
    });
  });

  it("テキスト送信に成功すればoutboundのLineMessageを記録する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.applicant.findUnique.mockResolvedValue({
      line_user_id: "U1",
      hire_type: "new_grad",
    } as never);

    const result = await sendApplicantLineMessage(APPLICANT_ID, textForm("こんにちは"));

    expect(result).toEqual({ ok: true });
    expect(sendTextMessage).toHaveBeenCalledWith("U1", "こんにちは");
    expect(prismaMock.lineMessage.create).toHaveBeenCalledWith({
      data: {
        applicant_id: APPLICANT_ID,
        direction: "outbound",
        message_type: "text",
        content: "こんにちは",
      },
    });
  });

  it("テキスト送信がLINE側のエラーで失敗したら、安全なメッセージに変換した失敗結果を返す", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.applicant.findUnique.mockResolvedValue({
      line_user_id: "U1",
      hire_type: "new_grad",
    } as never);
    vi.mocked(sendTextMessage).mockRejectedValue(new Error("400 - Bad Request"));

    await expect(sendApplicantLineMessage(APPLICANT_ID, textForm("こんにちは"))).resolves.toEqual({
      ok: false,
      error: "400 - Bad Request",
    });
    expect(prismaMock.lineMessage.create).not.toHaveBeenCalled();
  });

  it("10MBを超える画像は失敗結果を返す", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.applicant.findUnique.mockResolvedValue({
      line_user_id: "U1",
      hire_type: "new_grad",
    } as never);

    await expect(
      sendApplicantLineMessage(APPLICANT_ID, imageForm(jpgFile(10 * 1024 * 1024 + 1)))
    ).resolves.toEqual({ ok: false, error: "画像サイズは10MB以下にしてください" });
  });

  it("JPG以外の画像は失敗結果を返す", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.applicant.findUnique.mockResolvedValue({
      line_user_id: "U1",
      hire_type: "new_grad",
    } as never);
    const pngFile = new File([new Uint8Array(10)], "photo.png", { type: "image/png" });

    await expect(sendApplicantLineMessage(APPLICANT_ID, imageForm(pngFile))).resolves.toEqual({
      ok: false,
      error: "JPG画像を選択してください",
    });
  });

  it("画像送信に成功すればアップロードしoutboundのLineMessageを記録する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.applicant.findUnique.mockResolvedValue({
      line_user_id: "U1",
      hire_type: "new_grad",
    } as never);
    vi.mocked(uploadOutboundLineImage).mockResolvedValue("a.jpg");

    const result = await sendApplicantLineMessage(APPLICANT_ID, imageForm(jpgFile()));

    expect(result).toEqual({ ok: true });
    expect(uploadOutboundLineImage).toHaveBeenCalledWith(
      expect.any(Buffer),
      "image/jpeg"
    );
    expect(sendImageMessage).toHaveBeenCalledWith("U1", "https://ats.example.com/api/line-images/a.jpg");
    expect(prismaMock.lineMessage.create).toHaveBeenCalledWith({
      data: {
        applicant_id: APPLICANT_ID,
        direction: "outbound",
        message_type: "image",
        file_url: "https://ats.example.com/api/line-images/a.jpg",
      },
    });
  });
});

describe("見てよい応募者かの確認", () => {
  const restricted = { id: STAFF_ID, role: "recruiter", position_type_access: "gino" } as never;

  it.each([
    ["別の職種区分の応募者", APPLICANT_ID],
    ["UUID でない id", "applicant-x"],
  ])("%s には送らず、失敗結果を返して記録する", async (_name, id) => {
    vi.mocked(getCurrentStaff).mockResolvedValue(restricted);
    prismaMock.applicant.count.mockResolvedValue(0);

    await expect(sendApplicantLineMessage(id, textForm("こんにちは"))).resolves.toEqual({
      ok: false,
      error: APPLICANT_ACCESS_DENIED,
    });

    expect(logPermissionDenied).toHaveBeenCalledTimes(1);
    expect(logPermissionDenied).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      permission: "applicant_access",
      targetType: "Applicant",
      targetId: id === APPLICANT_ID ? APPLICANT_ID : undefined,
    });
    expect(prismaMock.applicant.findUnique).not.toHaveBeenCalled();
    expect(sendTextMessage).not.toHaveBeenCalled();
    expect(sendImageMessage).not.toHaveBeenCalled();
    expect(uploadOutboundLineImage).not.toHaveBeenCalled();
    expect(prismaMock.lineMessage.create).not.toHaveBeenCalled();
  });
});
