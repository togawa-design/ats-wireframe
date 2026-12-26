import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { GET } from "./route";

const existsMock = vi.fn();
const fileMock = vi.fn((path: string) => {
  void path;
  return {
    exists: existsMock,
    download: vi.fn().mockResolvedValue([Buffer.from([1, 2])]),
    getMetadata: vi.fn().mockResolvedValue([{ contentType: "image/png" }]),
  };
});

vi.mock("@/lib/prisma", () => ({ prisma: mockDeep<PrismaClient>() }));
vi.mock("@/lib/auth", () => ({ getCurrentStaff: vi.fn() }));
vi.mock("@/lib/firebase/admin", () => ({ adminApp: {} }));
vi.mock("firebase-admin/storage", () => ({
  getStorage: () => ({ bucket: () => ({ name: "test-bucket", file: fileMock }) }),
}));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;
const ID = "11111111-1111-4111-8111-111111111111";

function get(id = ID) {
  return GET(new Request(`http://localhost/api/files/rich-menus/${id}`), {
    params: Promise.resolve({ id }),
  });
}

function stored(menu: { image_url: string | null } | null) {
  prismaMock.richMenu.findUnique.mockResolvedValue(menu as never);
}

describe("GET /api/files/rich-menus/[id]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "s", role: "viewer" } as never);
    stored({ image_url: `rich-menus/${ID}/1.png` });
    existsMock.mockResolvedValue([true]);
  });

  it("ログインしたスタッフに画像を返す", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(fileMock).toHaveBeenCalledWith(`rich-menus/${ID}/1.png`);
  });

  it("以前の公開 URL が入っていても読める", async () => {
    stored({ image_url: `https://storage.googleapis.com/test-bucket/rich-menus/${ID}/0.png` });
    expect((await get()).status).toBe(200);
    expect(fileMock).toHaveBeenCalledWith(`rich-menus/${ID}/0.png`);
  });

  it("未ログインは 401 で、DB もファイルも読まない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    expect((await get()).status).toBe(401);
    expect(prismaMock.richMenu.findUnique).not.toHaveBeenCalled();
    expect(fileMock).not.toHaveBeenCalled();
  });

  it("id が UUID でなければ 404 で、DB を引かない", async () => {
    expect((await get("menu-1")).status).toBe(404);
    expect(prismaMock.richMenu.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ["メニューが無い", null],
    ["画像が未登録", { image_url: null }],
    ["ほかのメニューの場所", { image_url: "rich-menus/other/1.png" }],
    ["書類の場所", { image_url: "applicants/a/resume-1.pdf" }],
    ["ほかの URL", { image_url: "https://example.com/1.png" }],
  ])("%s なら 404 で、ファイルを読まない", async (_label, menu) => {
    stored(menu);
    expect((await get()).status).toBe(404);
    expect(fileMock).not.toHaveBeenCalled();
  });

  it("ストレージにファイルが無ければ 404", async () => {
    existsMock.mockResolvedValue([false]);
    expect((await get()).status).toBe(404);
  });
});
