import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const existsMock = vi.fn();
const fileMock = vi.fn((path: string) => {
  void path;
  return {
    exists: existsMock,
    download: vi.fn().mockResolvedValue([Buffer.from([1, 2])]),
    // 保存時の種類が何であっても、拡張子で決めることを確かめる
    getMetadata: vi.fn().mockResolvedValue([{ contentType: "text/html" }]),
  };
});

vi.mock("@/lib/firebase/admin", () => ({ adminApp: {} }));
vi.mock("firebase-admin/storage", () => ({
  getStorage: () => ({ bucket: () => ({ name: "test-bucket", file: fileMock }) }),
}));

const UUID = "11111111-1111-4111-8111-111111111111";

function get(name: string) {
  return GET(new Request(`http://localhost/api/line-images/${name}`), {
    params: Promise.resolve({ name }),
  });
}

describe("GET /api/line-images/[name]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    existsMock.mockResolvedValue([true]);
  });

  it.each([
    ["jpg", "image/jpeg"],
    ["png", "image/png"],
  ])("認証なしで line-outbound/ の %s を %s として返す", async (ext, type) => {
    const res = await get(`${UUID}.${ext}`);
    expect(res.status).toBe(200);
    expect(fileMock).toHaveBeenCalledWith(`line-outbound/${UUID}.${ext}`);
    expect(res.headers.get("content-type")).toBe(type);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from([1, 2]));
  });

  it.each([
    "a.jpg",
    UUID,
    `${UUID}.pdf`,
    `${UUID}.html`,
    `${UUID}.jpg.html`,
    `x${UUID}.jpg`,
    `${UUID}.JPG`,
    `../applicants/a/resume-1.pdf`,
    `${UUID}.jpg/..`,
    "",
  ])("名前が %j なら 404 で、ストレージを読まない", async (name) => {
    expect((await get(name)).status).toBe(404);
    expect(fileMock).not.toHaveBeenCalled();
  });

  it("ファイルが無ければ 404", async () => {
    existsMock.mockResolvedValue([false]);
    expect((await get(`${UUID}.jpg`)).status).toBe(404);
  });
});
