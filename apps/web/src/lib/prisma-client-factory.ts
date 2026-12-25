// PrismaClient の作り方を 1 か所にまとめる（Prisma 7 から DB ごとの driver adapter が必須）。
// アプリ（src/lib/prisma.ts）と 2 つの seed（prisma/seed.ts・e2e/seed.ts）から使う。
// seed は tsx でパスの別名（@/）なしに動くので、ここでは相対パスで読み込む。
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";

/** 接続数の上限の既定値。URL に connection_limit があればそちらを使う（Prisma 6 の書き方を引き継ぐ） */
export const DEFAULT_POOL_MAX = 10;
/** 空きの接続を待つ時間の上限（ミリ秒）。pg の既定は無制限なので、詰まったときに待ち続けないよう決める */
export const CONNECTION_TIMEOUT_MS = 5_000;
/** 使っていない接続を閉じるまでの時間（ミリ秒） */
export const IDLE_TIMEOUT_MS = 10_000;

export type PgConnectionOptions = {
  connectionString: string;
  max: number;
  connectionTimeoutMillis: number;
  idleTimeoutMillis: number;
  schema?: string;
};

/**
 * DATABASE_URL を pg（node-postgres）に渡せる形に直す。
 * - `schema`: pg は解釈しないので外し、adapter の schema の指定に移す
 * - `pgbouncer`: Prisma 6 のエンジン向けの指定。pg には意味がないので外す
 * - `connection_limit`: 接続数の上限として使い、URL からは外す
 * それ以外（sslmode・host など）はそのまま pg に渡す。TLS の検証を緩める指定は足さない。
 */
export function toPgConnectionOptions(databaseUrl: string): PgConnectionOptions {
  const url = new URL(databaseUrl);
  const schema = url.searchParams.get("schema") || undefined;
  const limit = Number(url.searchParams.get("connection_limit"));
  url.searchParams.delete("schema");
  url.searchParams.delete("pgbouncer");
  url.searchParams.delete("connection_limit");
  return {
    connectionString: url.toString(),
    max: Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_POOL_MAX,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: IDLE_TIMEOUT_MS,
    schema,
  };
}

export function createPrismaClient(databaseUrl: string | undefined = process.env.DATABASE_URL): PrismaClient {
  if (!databaseUrl) {
    throw new Error("環境変数 DATABASE_URL を設定してください");
  }
  const { schema, ...poolConfig } = toPgConnectionOptions(databaseUrl);
  const adapter = new PrismaPg(poolConfig, schema ? { schema } : undefined);
  return new PrismaClient({ adapter });
}
