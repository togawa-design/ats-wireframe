import type { PrismaClient } from "@/generated/prisma/client";
import { createPrismaClient } from "@/lib/prisma-client-factory";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

// クライアントは最初に使うときに作る。読み込んだだけでは DATABASE_URL を要求しない
// （Prisma 6 と同じく、接続先の不足は最初のクエリで分かる。DB に触れないテストやビルドを止めない）。
function getClient(): PrismaClient {
  if (!globalForPrisma.prisma) {
    globalForPrisma.prisma = createPrismaClient();
  }
  return globalForPrisma.prisma;
}

export const prisma = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    const client = getClient();
    const value = Reflect.get(client, prop, client);
    return typeof value === "function" ? value.bind(client) : value;
  },
});
