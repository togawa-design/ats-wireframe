import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrismaClient } from "@/lib/prisma-client-factory";

vi.mock("@/lib/prisma-client-factory", () => ({ createPrismaClient: vi.fn() }));

const globalForPrisma = globalThis as unknown as { prisma: unknown };

// this を使うメソッドを持つ偽物。bind されていないと、取り出して呼んだときに壊れる。
class FakeClient {
  applicant = { findMany: vi.fn() };
  name = "fake";
  whoAmI() {
    return this.name;
  }
}

let factory: ReturnType<typeof vi.mocked<typeof createPrismaClient>>;

// Proxy そのものを async 関数から返すと、then の参照でクライアントが作られるので、モジュールを返す
async function loadModule() {
  const mod = await import("./prisma");
  return { prisma: mod.prisma as unknown as FakeClient };
}

beforeEach(async () => {
  // 共通の setup が先に @/lib/prisma に触れてクライアントを作るので、ここで作る前の状態に戻す
  delete globalForPrisma.prisma;
  vi.resetModules();
  factory = vi.mocked((await import("@/lib/prisma-client-factory")).createPrismaClient);
  factory.mockReset();
  factory.mockImplementation(() => new FakeClient() as never);
});

afterEach(() => {
  delete globalForPrisma.prisma;
});

describe("prisma（最初に使うときに作る Proxy）", () => {
  it("読み込んだだけではクライアントを作らない", async () => {
    await loadModule();
    expect(factory).not.toHaveBeenCalled();
  });

  it("最初のプロパティアクセスで 1 回だけ作り、以後は使い回す", async () => {
    const { prisma } = await loadModule();

    const first = prisma.applicant;
    expect(prisma.applicant).toBe(first);
    expect(prisma.name).toBe("fake");
    expect(factory).toHaveBeenCalledExactlyOnceWith();
  });

  it("モジュールを読み込み直しても、同じクライアントを使う", async () => {
    const first = (await loadModule()).prisma.applicant;
    vi.resetModules();
    const again = (await loadModule()).prisma.applicant;

    expect(again).toBe(first);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("メソッドは本物のクライアントに bind される", async () => {
    const { prisma } = await loadModule();
    const { whoAmI } = prisma;
    expect(whoAmI()).toBe("fake");
  });

  it("作れなければ最初のアクセスで例外になり、次のアクセスで作り直す", async () => {
    factory.mockImplementationOnce(() => {
      throw new Error("環境変数 DATABASE_URL を設定してください");
    });
    const { prisma } = await loadModule();

    expect(() => prisma.applicant).toThrow("環境変数 DATABASE_URL を設定してください");
    expect(prisma.name).toBe("fake");
    expect(factory).toHaveBeenCalledTimes(2);
  });
});
