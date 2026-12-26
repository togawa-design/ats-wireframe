import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { GET } from "./route";

const existsMock = vi.fn();
const downloadMock = vi.fn();
const getMetadataMock = vi.fn();
const fileMock = vi.fn((path: string) => {
  void path;
  return { exists: existsMock, download: downloadMock, getMetadata: getMetadataMock };
});

vi.mock("@/lib/prisma", () => ({ prisma: mockDeep<PrismaClient>() }));
vi.mock("@/lib/auth", () => ({ getCurrentStaff: vi.fn() }));
vi.mock("@/lib/firebase/admin", () => ({ adminApp: {} }));
vi.mock("firebase-admin/storage", () => ({
  getStorage: () => ({ bucket: () => ({ name: "test-bucket", file: fileMock }) }),
}));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;

const ID = "11111111-1111-4111-8111-111111111111";
const APPLICANT = "applicant-1";

function get(id = ID) {
  return GET(new Request(`http://localhost/api/files/line-messages/${id}`), {
    params: Promise.resolve({ id }),
  });
}

function loginAs(staff: object | null) {
  vi.mocked(getCurrentStaff).mockResolvedValue(staff as never);
}

function stored(message: { file_url: string | null } | null) {
  prismaMock.lineMessage.findFirst.mockResolvedValue(
    (message && { ...message, applicant_id: APPLICANT }) as never
  );
}

describe("GET /api/files/line-messages/[id]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loginAs({ id: "staff-1", role: "recruiter", position_type_access: "both" });
    stored({ file_url: "line-messages/applicant-1/in-1.jpg" });
    existsMock.mockResolvedValue([true]);
    downloadMock.mockResolvedValue([Buffer.from([1, 2, 3])]);
    getMetadataMock.mockResolvedValue([{ contentType: "image/jpeg" }]);
  });

  it("未ログインは 401 で、DB もファイルも読まない", async () => {
    loginAs(null);
    const res = await get();
    expect(res.status).toBe(401);
    expect(prismaMock.lineMessage.findFirst).not.toHaveBeenCalled();
    expect(fileMock).not.toHaveBeenCalled();
  });

  it("届いた画像を、非公開向けのヘッダーで返す", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(fileMock).toHaveBeenCalledWith("line-messages/applicant-1/in-1.jpg");
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("content-disposition")).toBe("inline");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from([1, 2, 3]));
  });

  it.each([
    ["送った画像", "https://ats.example.com/api/line-images/abc.png", "line-outbound/abc.png"],
    [
      "以前の公開 URL（この応募者の場所）",
      "https://storage.googleapis.com/test-bucket/line-messages/applicant-1/1.jpg",
      "line-messages/applicant-1/1.jpg",
    ],
  ])("%s も同じ経路で返せる", async (_label, fileUrl, path) => {
    stored({ file_url: fileUrl });
    const res = await get();
    expect(res.status).toBe(200);
    expect(fileMock).toHaveBeenCalledWith(path);
  });

  it.each([
    "line-messages/applicant-2/in-1.jpg",
    "applicants/applicant-1/resume-1.pdf",
    "https://storage.googleapis.com/test-bucket/line-outbound/abc.png",
    "https://ats.example.com/api/line-images/a/b.png",
    "https://ats.example.com/api/line-images/a.png?x=1",
  ])("決まった場所でない値 %s は 404 で、ファイルを読まない", async (value) => {
    stored({ file_url: value });
    const res = await get();
    expect(res.status).toBe(404);
    expect(fileMock).not.toHaveBeenCalled();
  });

  it.each(["message-1", "../x", ""])("id が %j なら 404 で、DB を引かない", async (id) => {
    const res = await get(id);
    expect(res.status).toBe(404);
    expect(prismaMock.lineMessage.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    ["admin", "both", []],
    ["viewer", "sogo", [{ OR: [{ position_type: "sogo" }, { position_type: null }] }]],
    ["interviewer", "both", [{ selection: { assigned_to: "staff-1" } }]],
  ])("%s / %s の条件を応募者にかけ、画像のメッセージだけを引く", async (role, access, conditions) => {
    loginAs({ id: "staff-1", role, position_type_access: access });
    await get();
    expect(prismaMock.lineMessage.findFirst).toHaveBeenCalledWith({
      where: { id: ID, message_type: "image", applicant: { AND: conditions } },
      select: { file_url: true, applicant_id: true },
    });
  });

  it.each([
    ["見てよくない・存在しない・画像でない", null],
    ["file_url が無い", { file_url: null }],
    ["ほかの場所の URL", { file_url: "https://example.com/a.jpg" }],
    ["親ディレクトリへの移動", { file_url: "line-messages/../secret" }],
  ])("%s なら 404 で、ファイルを読まない", async (_label, message) => {
    stored(message);
    const res = await get();
    expect(res.status).toBe(404);
    expect(fileMock).not.toHaveBeenCalled();
  });

  it("ストレージにファイルが無ければ 404", async () => {
    existsMock.mockResolvedValue([false]);
    const res = await get();
    expect(res.status).toBe(404);
  });
});
