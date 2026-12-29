import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { recordAuditLog } from "@/lib/audit-log";
import { GET } from "./route";

const existsMock = vi.fn();
const downloadMock = vi.fn();
const getMetadataMock = vi.fn();
const fileMock = vi.fn((path: string) => {
  void path;
  return { exists: existsMock, download: downloadMock, getMetadata: getMetadataMock };
});

vi.mock("@/lib/prisma", () => ({ prisma: mockDeep<PrismaClient>() }));
vi.mock("@/lib/audit-log", () => ({ recordAuditLog: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getCurrentStaff: vi.fn() }));
vi.mock("@/lib/firebase/admin", () => ({ adminApp: {} }));
vi.mock("firebase-admin/storage", () => ({
  getStorage: () => ({ bucket: () => ({ name: "test-bucket", file: fileMock }) }),
}));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;

const ID = "11111111-1111-4111-8111-111111111111";
const RECRUITER = { id: "staff-1", role: "recruiter", position_type_access: "both" };

function get(kind: string, id = ID) {
  return GET(new Request(`http://localhost/api/files/applicants/${id}/${kind}`), {
    params: Promise.resolve({ id, kind }),
  });
}

function loginAs(staff: object | null) {
  vi.mocked(getCurrentStaff).mockResolvedValue(staff as never);
}

function stored(urls: { resume_url: string | null; photo_url: string | null } | null) {
  prismaMock.applicant.findFirst.mockResolvedValue(urls as never);
}

describe("GET /api/files/applicants/[id]/[kind]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loginAs(RECRUITER);
    stored({
      resume_url: `applicants/${ID}/resume-1.pdf`,
      photo_url: `applicants/${ID}/photo-1.jpg`,
    });
    existsMock.mockResolvedValue([true]);
    downloadMock.mockResolvedValue([Buffer.from("%PDF-1.4")]);
    getMetadataMock.mockResolvedValue([{ contentType: "application/pdf" }]);
  });

  it("未ログインは 401 で、DB もファイルも読まない", async () => {
    loginAs(null);
    const res = await get("resume");
    expect(res.status).toBe(401);
    expect(prismaMock.applicant.findFirst).not.toHaveBeenCalled();
    expect(fileMock).not.toHaveBeenCalled();
  });

  it.each(["other", "Resume", "resume_url", ""])("kind が %j なら 404", async (kind) => {
    const res = await get(kind);
    expect(res.status).toBe(404);
    expect(prismaMock.applicant.findFirst).not.toHaveBeenCalled();
    expect(fileMock).not.toHaveBeenCalled();
  });

  it.each([
    ["resume", `applicants/${ID}/resume-1.pdf`],
    ["photo", `applicants/${ID}/photo-1.jpg`],
  ])("%s は対応する列のファイルを返す", async (kind, path) => {
    const res = await get(kind);
    expect(res.status).toBe(200);
    expect(fileMock).toHaveBeenCalledWith(path);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toBe("inline");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).not.toContain("sandbox");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(await res.text()).toBe("%PDF-1.4");
  });

  it("以前の公開 URL が入っていても読める", async () => {
    stored({
      resume_url: `https://storage.googleapis.com/test-bucket/applicants/${ID}/resume-0.pdf`,
      photo_url: null,
    });
    const res = await get("resume");
    expect(res.status).toBe(200);
    expect(fileMock).toHaveBeenCalledWith(`applicants/${ID}/resume-0.pdf`);
  });

  it("HTML として保存されたファイルは、ダウンロードにする", async () => {
    getMetadataMock.mockResolvedValue([{ contentType: "text/html" }]);
    const res = await get("resume");
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toBe("attachment");
  });

  it("面接官・職種区分ありは、その条件と id を AND にして引く", async () => {
    loginAs({ id: "staff-9", role: "interviewer", position_type_access: "gino" });
    await get("resume");
    expect(prismaMock.applicant.findFirst).toHaveBeenCalledWith({
      where: {
        AND: [
          { id: ID },
          {
            AND: [
              { selection: { assigned_to: "staff-9" } },
              { OR: [{ position_type: "gino" }, { position_type: null }] },
            ],
          },
        ],
      },
      select: { resume_url: true, photo_url: true },
    });
  });

  it("見てよくない・存在しない応募者は 404 で、ファイルを読まない", async () => {
    stored(null);
    const res = await get("resume");
    expect(res.status).toBe(404);
    expect(fileMock).not.toHaveBeenCalled();
  });

  it("未提出なら 404", async () => {
    stored({ resume_url: null, photo_url: `applicants/${ID}/photo-1.jpg` });
    const res = await get("resume");
    expect(res.status).toBe(404);
    expect(fileMock).not.toHaveBeenCalled();
  });

  it.each([
    "https://example.com/a.pdf",
    "https://storage.googleapis.com/other-bucket/a.pdf",
    "applicants/../secret",
  ])("パスが取れない値 %s は 404 で、ファイルを読まない", async (value) => {
    stored({ resume_url: value, photo_url: null });
    const res = await get("resume");
    expect(res.status).toBe(404);
    expect(fileMock).not.toHaveBeenCalled();
  });

  it("ストレージにファイルが無ければ 404", async () => {
    existsMock.mockResolvedValue([false]);
    const res = await get("resume");
    expect(res.status).toBe(404);
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it("ストレージの読み取りが失敗したら、成功の応答を返さない", async () => {
    downloadMock.mockRejectedValue(new Error("storage down"));
    await expect(get("resume")).rejects.toThrow("storage down");
  });

  it.each(["applicant-1", "1", `${ID}x`, "../etc", ""])("id が %j なら 404 で、DB を引かない", async (id) => {
    const res = await get("resume", id);
    expect(res.status).toBe(404);
    expect(prismaMock.applicant.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    "applicants/22222222-2222-4222-8222-222222222222/resume-1.pdf",
    `line-messages/${ID}/in-1.jpg`,
    `applicants/${ID}/`,
    "https://storage.googleapis.com/test-bucket/rich-menus/x/1.png",
  ])("この応募者の場所でないパス %s は 404 で、読まず、記録もしない", async (value) => {
    stored({ resume_url: value, photo_url: null });
    const res = await get("resume");
    expect(res.status).toBe(404);
    expect(fileMock).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
  });

  it.each(["resume", "photo"])("%s を渡すときは document_export を記録する", async (kind) => {
    await get(kind);
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: "staff-1",
      action: "document_export",
      targetType: "Applicant",
      targetId: ID,
      afterValue: { kind },
    });
  });

  it("渡せなかったとき（未ログイン・ファイルが無い）は記録しない", async () => {
    existsMock.mockResolvedValue([false]);
    await get("resume");
    loginAs(null);
    await get("resume");
    expect(recordAuditLog).not.toHaveBeenCalled();
  });

  it("記録に失敗したら、ファイルを渡さない", async () => {
    vi.mocked(recordAuditLog).mockRejectedValueOnce(new Error("audit failed"));
    await expect(get("resume")).rejects.toThrow("audit failed");
  });
});
