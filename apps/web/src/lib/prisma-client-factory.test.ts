import { PrismaPg } from "@prisma/adapter-pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../generated/prisma/client";
import {
  CONNECTION_TIMEOUT_MS,
  createPrismaClient,
  DEFAULT_POOL_MAX,
  IDLE_TIMEOUT_MS,
  toPgConnectionOptions,
} from "./prisma-client-factory";

// 実際には接続しない。adapter と生成済みクライアントは、渡された設定を記録するだけのモックにする。
vi.mock("@prisma/adapter-pg", () => ({ PrismaPg: vi.fn(class {}) }));
vi.mock("../generated/prisma/client", () => ({ PrismaClient: vi.fn(class {}) }));

const BASE = "postgresql://app:pw@db.example.test:5432/ats";

describe("toPgConnectionOptions", () => {
  it("指定が無ければ、接続先はそのままで既定値を使い、schema は undefined", () => {
    expect(toPgConnectionOptions(BASE)).toEqual({
      connectionString: BASE,
      max: 10,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 10_000,
      schema: undefined,
    });
    expect([DEFAULT_POOL_MAX, CONNECTION_TIMEOUT_MS, IDLE_TIMEOUT_MS]).toEqual([10, 5_000, 10_000]);
  });

  it("schema は URL から外して schema に移す", () => {
    const options = toPgConnectionOptions(`${BASE}?schema=tenant_a`);
    expect(options.schema).toBe("tenant_a");
    expect(options.connectionString).toBe(BASE);
  });

  it("schema が空なら undefined", () => {
    const options = toPgConnectionOptions(`${BASE}?schema=`);
    expect(options.schema).toBeUndefined();
    expect(options.connectionString).toBe(BASE);
  });

  it("pgbouncer を外す", () => {
    expect(toPgConnectionOptions(`${BASE}?pgbouncer=true`).connectionString).toBe(BASE);
  });

  it.each([
    ["1", 1],
    ["3", 3],
    ["50", 50],
  ])("connection_limit=%s は max に使い、URL からは外す", (raw, max) => {
    const options = toPgConnectionOptions(`${BASE}?connection_limit=${raw}`);
    expect(options.max).toBe(max);
    expect(options.connectionString).toBe(BASE);
  });

  it.each(["0", "-1", "1.5", "abc", "", "Infinity"])(
    "connection_limit=%j は使わず既定の 10 にして、URL からは外す",
    (raw) => {
      const options = toPgConnectionOptions(`${BASE}?connection_limit=${raw}`);
      expect(options.max).toBe(10);
      expect(options.connectionString).toBe(BASE);
    },
  );

  it("外す指定だけを外し、sslmode などほかの指定は残す（TLS を緩める指定は足さない）", () => {
    const options = toPgConnectionOptions(
      `${BASE}?schema=public&sslmode=require&pgbouncer=true&application_name=ats&connection_limit=2`,
    );
    const params = new URL(options.connectionString).searchParams;
    expect(Object.fromEntries(params)).toEqual({ sslmode: "require", application_name: "ats" });
  });

  it("Unix ソケットの host の指定（Cloud SQL）は残る", () => {
    const options = toPgConnectionOptions(
      "postgresql://app:pw@localhost/ats?host=/cloudsql/proj:region:inst&schema=public",
    );
    const url = new URL(options.connectionString);
    expect(url.searchParams.get("host")).toBe("/cloudsql/proj:region:inst");
    expect(url.searchParams.has("schema")).toBe(false);
    expect(url.pathname).toBe("/ats");
  });

  it("URL エンコードした記号入りのパスワードは壊れない", () => {
    const password = "p@ss:w/rd?#&=% +";
    const options = toPgConnectionOptions(
      `postgresql://app:${encodeURIComponent(password)}@db.example.test:5432/ats?schema=public`,
    );
    const url = new URL(options.connectionString);
    expect(decodeURIComponent(url.password)).toBe(password);
    expect(url.host).toBe("db.example.test:5432");
    expect(url.pathname).toBe("/ats");
  });

  it("URL として読めない文字列は例外にする", () => {
    expect(() => toPgConnectionOptions("not a url")).toThrow("DATABASE_URL を URL として読めません");
  });

  it("読めないときのエラーにパスワードを含めない", () => {
    // ホストが空、ポートが数字でない、の 2 つの形
    for (const input of [
      "postgresql://user:secret-pass@/db?host=/cloudsql/x",
      "postgresql://user:secret-pass@localhost:notaport/db",
    ]) {
      let caught: unknown;
      try {
        toPgConnectionOptions(input);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(JSON.stringify({ ...(caught as object), message: (caught as Error).message })).not.toMatch(/secret-pass/);
      expect((caught as Error).cause).toBeUndefined();
    }
  });
});

describe("createPrismaClient", () => {
  beforeEach(() => {
    // 共通の setup が @/lib/prisma に触れたときの呼び出しを数えないようにする
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("直した接続設定と schema を adapter に渡し、その adapter でクライアントを作る", () => {
    const client = createPrismaClient(`${BASE}?schema=tenant_a&connection_limit=3`);

    expect(PrismaPg).toHaveBeenCalledExactlyOnceWith(
      { connectionString: BASE, max: 3, connectionTimeoutMillis: 5_000, idleTimeoutMillis: 10_000 },
      { schema: "tenant_a" },
    );
    const adapter = vi.mocked(PrismaPg).mock.instances[0];
    // 検索専用の列は結果に含めない（ADR-0002）
    expect(PrismaClient).toHaveBeenCalledExactlyOnceWith({
      adapter,
      omit: { applicant: { search_name: true, search_email: true } },
    });
    expect(client).toBe(vi.mocked(PrismaClient).mock.instances[0]);
  });

  it("schema が無ければ adapter の第 2 引数は undefined", () => {
    createPrismaClient(BASE);
    expect(vi.mocked(PrismaPg).mock.calls[0][1]).toBeUndefined();
  });

  it("引数が無ければ環境変数 DATABASE_URL を使う", () => {
    vi.stubEnv("DATABASE_URL", BASE);
    createPrismaClient();
    expect(vi.mocked(PrismaPg).mock.calls[0][0]).toMatchObject({ connectionString: BASE });
  });

  it.each([undefined, ""])("DATABASE_URL が %j なら日本語のエラーを投げ、何も作らない", (value) => {
    vi.stubEnv("DATABASE_URL", value);
    expect(() => createPrismaClient()).toThrow("環境変数 DATABASE_URL を設定してください");
    expect(PrismaPg).not.toHaveBeenCalled();
    expect(PrismaClient).not.toHaveBeenCalled();
  });
});

describe("Prisma 6 だけの指定", () => {
  it.each(["connect_timeout", "pool_timeout", "socket_timeout", "statement_cache_size", "sslaccept", "sslidentity"])(
    "%s があれば、名前だけを挙げて止める",
    (name) => {
      expect(() => toPgConnectionOptions(`${BASE}?${name}=secret-value`)).toThrow(name);
      expect(() => toPgConnectionOptions(`${BASE}?${name}=secret-value`)).not.toThrow("secret-value");
    }
  );
});

describe("本番での暗号化の確認", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("本番で TCP の接続先に sslmode が無ければ止める", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() => toPgConnectionOptions(BASE)).toThrow("sslmode");
  });

  it.each(["disable", "no-verify"])("本番で sslmode=%s は止める", (mode) => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() => toPgConnectionOptions(`${BASE}?sslmode=${mode}`)).toThrow("sslmode");
  });

  it("本番でも sslmode=verify-full なら通す", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(toPgConnectionOptions(`${BASE}?sslmode=verify-full`).connectionString).toContain("sslmode=verify-full");
  });

  it.each([
    "postgresql://app:pw@localhost/ats?host=/cloudsql/proj:region:inst",
    "postgresql://app:pw@localhost:5433/ats_e2e?schema=public",
    "postgresql://app:pw@127.0.0.1:5432/ats",
    "postgresql://app:pw@[::1]:5432/ats",
  ])("本番でもソケット・ループバックなら sslmode なしで通す: %s", (url) => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() => toPgConnectionOptions(url)).not.toThrow();
  });

  it("本番でなければ sslmode なしでも通す（開発用の DB）", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(() => toPgConnectionOptions(BASE)).not.toThrow();
  });
});

describe("本番での暗号化の確認（すり抜けの防止）", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("uselibpqcompat が付いていれば、sslmode=require でも止める", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() => toPgConnectionOptions(`${BASE}?sslmode=require&uselibpqcompat=true`)).toThrow("sslmode");
  });

  it("ホストが localhost でも、?host= で別の TCP ホストに向けていれば止める", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() => toPgConnectionOptions("postgresql://app:pw@localhost/ats?host=db.example.test")).toThrow("sslmode");
  });

  it("?host= がループバックなら sslmode なしで通す", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() => toPgConnectionOptions("postgresql://app:pw@localhost/ats?host=127.0.0.1")).not.toThrow();
  });
});
