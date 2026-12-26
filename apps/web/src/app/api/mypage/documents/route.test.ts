import { describe, expect, it, vi } from "vitest";
import { mockDeep, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { verifyLiffIdToken } from "@/lib/line/verify-id-token";
import { uploadApplicantFile } from "@/lib/firebase/storage";
import { POST } from "./route";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/line/verify-id-token", () => ({
  verifyLiffIdToken: vi.fn(),
}));
vi.mock("@/lib/firebase/storage", () => ({
  uploadApplicantFile: vi.fn(),
}));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;

function makeRequest(formData: FormData, authHeader?: string) {
  return new Request("http://localhost/api/mypage/documents", {
    method: "POST",
    headers: authHeader ? { Authorization: authHeader } : {},
    body: formData,
  });
}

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

describe("POST /api/mypage/documents", () => {
  it("Authorizationヘッダーが無ければ401", async () => {
    const form = new FormData();
    form.set("kind", "resume");
    form.set("file", pdfFile());

    const res = await POST(makeRequest(form));

    expect(res.status).toBe(401);
    expect(uploadApplicantFile).not.toHaveBeenCalled();
  });

  it("kindが不正なら400", async () => {
    vi.mocked(verifyLiffIdToken).mockResolvedValue("U123");
    prismaMock.applicant.findUnique.mockResolvedValue({ id: "applicant-1" } as never);
    const form = new FormData();
    form.set("kind", "invalid");
    form.set("file", pdfFile());

    const res = await POST(makeRequest(form, "Bearer token"));

    expect(res.status).toBe(400);
  });

  it("ファイルが無ければ400", async () => {
    vi.mocked(verifyLiffIdToken).mockResolvedValue("U123");
    prismaMock.applicant.findUnique.mockResolvedValue({ id: "applicant-1" } as never);
    const form = new FormData();
    form.set("kind", "resume");

    const res = await POST(makeRequest(form, "Bearer token"));

    expect(res.status).toBe(400);
  });

  it("5MBを超えるファイルは400", async () => {
    vi.mocked(verifyLiffIdToken).mockResolvedValue("U123");
    prismaMock.applicant.findUnique.mockResolvedValue({ id: "applicant-1" } as never);
    const form = new FormData();
    form.set("kind", "resume");
    form.set("file", pdfFile("big.pdf", 5 * 1024 * 1024 + 1));

    const res = await POST(makeRequest(form, "Bearer token"));

    expect(res.status).toBe(400);
  });

  it("resumeにPDF以外を渡すと400", async () => {
    vi.mocked(verifyLiffIdToken).mockResolvedValue("U123");
    prismaMock.applicant.findUnique.mockResolvedValue({ id: "applicant-1" } as never);
    const form = new FormData();
    form.set("kind", "resume");
    form.set("file", jpgFile());

    const res = await POST(makeRequest(form, "Bearer token"));

    expect(res.status).toBe(400);
  });

  it.each([
    ["resume", "application/pdf"],
    ["photo", "image/jpeg"],
  ])("%s: 申告は %s でも中身が違えば400で、保存しない", async (kind, type) => {
    vi.mocked(verifyLiffIdToken).mockResolvedValue("U123");
    prismaMock.applicant.findUnique.mockResolvedValue({ id: "applicant-1" } as never);
    vi.mocked(uploadApplicantFile).mockClear();
    const form = new FormData();
    form.set("kind", kind);
    form.set("file", new File(["<script></script>"], "x", { type }));

    const res = await POST(makeRequest(form, "Bearer token"));

    expect(res.status).toBe(400);
    expect(uploadApplicantFile).not.toHaveBeenCalled();
    expect(prismaMock.applicant.update).not.toHaveBeenCalled();
  });

  it("有効なPDFならアップロードしresume_urlを更新する", async () => {
    vi.mocked(verifyLiffIdToken).mockResolvedValue("U123");
    prismaMock.applicant.findUnique.mockResolvedValue({ id: "applicant-1" } as never);
    vi.mocked(uploadApplicantFile).mockResolvedValue("https://storage.example.com/es.pdf");
    const form = new FormData();
    form.set("kind", "resume");
    form.set("file", pdfFile());

    const res = await POST(makeRequest(form, "Bearer token"));
    const body = await res.json();

    expect(res.status).toBe(200);
    // 保存先（パス）は応募者に返さない
    expect(body).toEqual({ ok: true, submitted: true });
    expect(uploadApplicantFile).toHaveBeenCalledWith("applicant-1", "resume", expect.any(File));
    expect(prismaMock.applicant.update).toHaveBeenCalledWith({
      where: { id: "applicant-1" },
      data: { resume_url: "https://storage.example.com/es.pdf" },
    });
  });

  it("有効なJPGならphoto_urlを更新する", async () => {
    vi.mocked(verifyLiffIdToken).mockResolvedValue("U123");
    prismaMock.applicant.findUnique.mockResolvedValue({ id: "applicant-1" } as never);
    vi.mocked(uploadApplicantFile).mockResolvedValue("https://storage.example.com/photo.jpg");
    const form = new FormData();
    form.set("kind", "photo");
    form.set("file", jpgFile());

    const res = await POST(makeRequest(form, "Bearer token"));

    expect(res.status).toBe(200);
    expect(prismaMock.applicant.update).toHaveBeenCalledWith({
      where: { id: "applicant-1" },
      data: { photo_url: "https://storage.example.com/photo.jpg" },
    });
  });
});
