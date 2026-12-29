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

/**
 * Prisma 6 のエンジンだけが解釈し、pg では効かない（または意味が変わる）指定。
 * 黙って無視されると、設定したつもりの制限や TLS の指定が無効になるので、あれば止める。
 */
export const UNSUPPORTED_PRISMA6_PARAMS = [
  "connect_timeout",
  "pool_timeout",
  "socket_timeout",
  "statement_cache_size",
  "sslaccept",
  "sslidentity",
] as const;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * 本番で、ソケットでもループバックでもない相手に TCP でつなぐときは、暗号化を必須にする。
 * pg は sslmode が無いと平文でつなぐ（Prisma 6 の既定は prefer だった）。
 * disable・no-verify（暗号化しない／証明書を検証しない）も本番では受け付けない。
 */
function assertEncryptedInProduction(url: URL): void {
  if (process.env.NODE_ENV !== "production") return;
  // ?host= があれば、実際の接続先はそちら（/ で始まれば Unix ソケット、そうでなければ TCP のホスト）
  const hostParam = url.searchParams.get("host");
  if (hostParam?.startsWith("/")) return;
  const effectiveHost = hostParam ?? url.hostname;
  if (LOOPBACK_HOSTS.has(effectiveHost) || (hostParam && LOOPBACK_HOSTS.has(`[${hostParam}]`))) return;
  const sslmode = url.searchParams.get("sslmode");
  // uselibpqcompat は sslmode=require などを libpq と同じ「証明書を検証しない」意味に変える
  if (!sslmode || sslmode === "disable" || sslmode === "no-verify" || url.searchParams.has("uselibpqcompat")) {
    throw new Error(
      "本番で DB に TCP でつなぐときは、DATABASE_URL に証明書を検証する sslmode（verify-full など）を指定してください。" +
        "Cloud SQL では Unix ソケット（?host=/cloudsql/...）か Auth Proxy を使います"
    );
  }
}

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
 * - Prisma 6 だけの指定（UNSUPPORTED_PRISMA6_PARAMS）があれば止める
 * - 本番で TCP（ソケット・ループバック以外）なら、証明書を検証する sslmode を必須にする
 * それ以外（sslmode・host など）はそのまま pg に渡す。TLS の検証を緩める指定は足さない。
 * 注意: sslcert は、Prisma 6 ではサーバーの CA、pg ではクライアント証明書を指す。CA は sslrootcert に書く。
 */
export function toPgConnectionOptions(databaseUrl: string): PgConnectionOptions {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    // URL の TypeError は入力（パスワードを含む）をそのまま持つので、元のエラーを投げない
    throw new Error(
      "DATABASE_URL を URL として読めません（パスワードの記号は URL エンコードする。ホストは空にせず、Unix ソケットは ?host= で指定する）"
    );
  }
  const unsupported = UNSUPPORTED_PRISMA6_PARAMS.filter((name) => url.searchParams.has(name));
  if (unsupported.length > 0) {
    // 値（パスワードなどが紛れうる）は出さず、指定の名前だけを挙げる
    throw new Error(`DATABASE_URL の次の指定は Prisma 7（pg）では効きません: ${unsupported.join(", ")}`);
  }
  assertEncryptedInProduction(url);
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

/** 検索専用の列（ADR-0002）は、明示して選ばない限り結果に含めない（画面・API に流れないように）。 */
const OMIT = { applicant: { search_name: true, search_email: true } } as const;

export type AppPrismaClient = PrismaClient<never, typeof OMIT>;

export function createPrismaClient(databaseUrl: string | undefined = process.env.DATABASE_URL): AppPrismaClient {
  if (!databaseUrl) {
    throw new Error("環境変数 DATABASE_URL を設定してください");
  }
  const { schema, ...poolConfig } = toPgConnectionOptions(databaseUrl);
  const adapter = new PrismaPg(poolConfig, schema ? { schema } : undefined);
  return new PrismaClient({ adapter, omit: OMIT });
}
