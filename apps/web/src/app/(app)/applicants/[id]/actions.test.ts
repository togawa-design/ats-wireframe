import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { logPermissionDenied } from "@/lib/security-log";
import { APPLICANT_ACCESS_DENIED } from "@/lib/applicant-access";
import { uploadApplicantFile } from "@/lib/firebase/storage";
import { recordAuditLog } from "@/lib/audit-log";
import { uploadApplicantDocument } from "./actions";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/auth", () => ({
  getCurrentStaff: vi.fn(),
}));
vi.mock("@/lib/audit-log", () => ({
  recordAuditLog: vi.fn(),
}));
vi.mock("@/lib/firebase/storage", () => ({
  uploadApplicantFile: vi.fn(),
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

// 先頭のバイトも確かめるので、中身は種類どおりの署名で始める
function fileWith(signature: number[], name: string, type: string, size: number) {
  const bytes = new Uint8Array(size);
  bytes.set(signature.slice(0, size));
  return new File([bytes], name, { type });
}
function pdfFile(name = "es.pdf", size = 100) {
  return fileWith([0x25, 0x50, 0x44, 0x46, 0x2d], name, "application/pdf", size);
}
function jpgFile(name = "photo.jpg", size = 100) {
  return fileWith([0xff, 0xd8, 0xff], name, "image/jpeg", size);
}

function buildForm(kind: string, file?: File) {
  const form = new FormData();
  form.set("kind", kind);
  if (file) form.set("file", file);
  return form;
}

beforeEach(() => {
  vi.resetAllMocks();
  mockReset(prismaMock);
  // 既定は「見てよい応募者」。拒否のテストでは 0 にする
  prismaMock.applicant.count.mockResolvedValue(1);
});

describe("uploadApplicantDocument", () => {
  it("未ログインなら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    await expect(
      uploadApplicantDocument(APPLICANT_ID, buildForm("resume", pdfFile()))
    ).rejects.toThrow("ログインが必要です");
    expect(uploadApplicantFile).not.toHaveBeenCalled();
  });

  it("閲覧のみロールでは権限エラーになる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID_2, role: "viewer" } as never);
    await expect(
      uploadApplicantDocument(APPLICANT_ID, buildForm("resume", pdfFile()))
    ).rejects.toThrow("この操作を行う権限がありません");
  });

  it("kindが不正なら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    await expect(
      uploadApplicantDocument(APPLICANT_ID, buildForm("invalid", pdfFile()))
    ).rejects.toThrow("kindが不正です");
  });

  it("ファイルが無ければ例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    await expect(uploadApplicantDocument(APPLICANT_ID, buildForm("resume"))).rejects.toThrow(
      "ファイルを選択してください"
    );
  });

  it("5MBを超えるファイルは例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    await expect(
      uploadApplicantDocument(
        APPLICANT_ID,
        buildForm("resume", pdfFile("big.pdf", 5 * 1024 * 1024 + 1))
      )
    ).rejects.toThrow("ファイルサイズは5MB以下にしてください");
  });

  it("resumeにPDF以外を渡すと例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    await expect(
      uploadApplicantDocument(APPLICANT_ID, buildForm("resume", jpgFile()))
    ).rejects.toThrow("PDFファイルを選択してください");
  });

  it.each([
    ["resume", "application/pdf", "PDFファイルを選択してください"],
    ["photo", "image/jpeg", "JPG画像を選択してください"],
  ])("%s: 申告は %s でも中身が違えば、保存も更新もしない", async (kind, type, message) => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    vi.mocked(uploadApplicantFile).mockClear();
    const file = new File(["<script></script>"], "x", { type });

    await expect(uploadApplicantDocument(APPLICANT_ID, buildForm(kind, file))).rejects.toThrow(message);
    expect(uploadApplicantFile).not.toHaveBeenCalled();
    expect(prismaMock.applicant.update).not.toHaveBeenCalled();
  });

  it("有効なPDFならアップロードしresume_urlを更新する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    vi.mocked(uploadApplicantFile).mockResolvedValue("https://storage.example.com/es.pdf");

    await uploadApplicantDocument(APPLICANT_ID, buildForm("resume", pdfFile()));

    expect(uploadApplicantFile).toHaveBeenCalledWith(APPLICANT_ID, "resume", expect.any(File));
    expect(prismaMock.applicant.update).toHaveBeenCalledWith({
      where: { id: APPLICANT_ID },
      data: { resume_url: "https://storage.example.com/es.pdf" },
    });
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      action: "edit_applicant",
      targetType: "Applicant",
      targetId: APPLICANT_ID,
      afterValue: { kind: "resume", url: "https://storage.example.com/es.pdf" },
    });
  });

  it("有効なJPGならphoto_urlを更新する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    vi.mocked(uploadApplicantFile).mockResolvedValue("https://storage.example.com/photo.jpg");

    await uploadApplicantDocument(APPLICANT_ID, buildForm("photo", jpgFile()));

    expect(prismaMock.applicant.update).toHaveBeenCalledWith({
      where: { id: APPLICANT_ID },
      data: { photo_url: "https://storage.example.com/photo.jpg" },
    });
  });
});

describe("見てよい応募者かの確認", () => {
  const restricted = { id: STAFF_ID, role: "recruiter", position_type_access: "gino" } as never;
  const operations: [string, (id: string) => Promise<unknown>][] = [
    ["uploadApplicantDocument", (id: string) => uploadApplicantDocument(id, buildForm("resume", pdfFile()))],
  ];

  function expectNothingWritten() {
    expect(uploadApplicantFile).not.toHaveBeenCalled();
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
