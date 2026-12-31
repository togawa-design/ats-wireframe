/**
 * scripts/maintenance.ts を子プロセスで実行し、手元の偽の Cloud Storage（このテストが立てる HTTP サーバー）で確かめる。
 * 本物の GCS には出ない（FIREBASE_STORAGE_EMULATOR_HOST を 127.0.0.1 に固定する）。
 * Firebase の Storage エミュレーターは世代の条件を見ないことがあるため、条件が実際に送られることはここで確かめる。
 */
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashBypassValue, isBypassValueShape } from "./bypass";
import { parseMaintenanceState } from "./state-schema";

const cwd = path.join(__dirname, "../../..");
const TSX = path.join(cwd, "node_modules/.bin/tsx");

type Stored = { body: Buffer; generation: number };
let stored: Stored | null = null;
let nextGeneration = 100;
/** 書き込みのたびに届いた ifGenerationMatch */
let preconditions: (string | null)[] = [];
let beforeUpload: (() => Promise<void>) | null = null;
let server: Server;
let host: string;

function crc32c(buf: Buffer): string {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
  }
  const out = Buffer.alloc(4);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return out.toString("base64");
}

const metadata = (s: Stored) => ({
  name: "state.json",
  bucket: "test-bucket",
  generation: String(s.generation),
  size: String(s.body.length),
  crc32c: crc32c(s.body),
});

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url!, "http://x");
  if (req.method === "POST" && url.pathname.includes("/upload/")) {
    const raw = await readBody(req);
    const boundary = /boundary=(.+)$/.exec(req.headers["content-type"] ?? "")?.[1] ?? "";
    // multipart/related の 2 つ目の部分が中身
    const part = raw.toString("utf8").split(`--${boundary}`)[2];
    const content = part.slice(part.indexOf("\r\n\r\n") + 4).replace(/\r\n$/, "");
    const match = url.searchParams.get("ifGenerationMatch");
    preconditions.push(match);
    await beforeUpload?.();
    if (match !== null && Number(match) !== (stored?.generation ?? 0)) {
      return send(res, 412, { error: { code: 412, message: "conditionNotMet" } });
    }
    stored = { body: Buffer.from(content), generation: ++nextGeneration };
    return send(res, 200, metadata(stored));
  }
  if (req.method === "GET" && url.pathname.endsWith("/o/state.json")) {
    if (!stored) return send(res, 404, { error: { code: 404, message: "Not Found" } });
    if (url.searchParams.get("alt") === "media") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(stored.body.length),
        "x-goog-hash": `crc32c=${crc32c(stored.body)}`,
      });
      return res.end(stored.body);
    }
    return send(res, 200, metadata(stored));
  }
  send(res, 404, { error: { code: 404, message: "unknown" } });
}

beforeAll(async () => {
  server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  stored = null;
  preconditions = [];
  beforeUpload = null;
});

function cli(args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(
      TSX,
      ["scripts/maintenance.ts", ...args],
      {
        cwd,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          NODE_ENV: "test",
          FIREBASE_STORAGE_EMULATOR_HOST: host,
          MAINTENANCE_STATE_BUCKET: "test-bucket",
          ...env,
        },
        timeout: 20_000,
      },
      (err, stdout, stderr) => resolve({ code: err ? Number(err.code ?? 1) : 0, stdout, stderr })
    );
  });
}

const state = () => parseMaintenanceState(stored!.body.toString("utf8"));
const future = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

describe("切り替えのコマンド（偽の Cloud Storage）", { timeout: 60_000 }, () => {
  it.each([
    ["status", []],
    ["on", []],
    ["off", []],
    ["cancel", []],
    ["reset", []],
    ["schedule", ["--start", "2099-01-01T00:00Z", "--end", "2099-01-01T01:00Z"]],
    ["info", ["--service-name", "x"]],
  ])("状態のファイルがないバケットへの %s は失敗し、何も書かない", async (command, args) => {
    const r = await cli([command, ...args]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("状態のファイルがありません");
    expect(stored).toBeNull();
    expect(preconditions).toEqual([]);
  });

  it("init は「切」で作り（まだ無いときだけ）、すでにあれば失敗する。書き込み先は stderr に出す", async () => {
    const r = await cli(["init"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(`エミュレーター（${host}）`);
    expect(r.stderr).toContain("test-bucket");
    expect(state()).toMatchObject({ enabled: false, windows: [], bypass: [] });
    expect(preconditions).toEqual(["0"]);
    const again = await cli(["init"]);
    expect(again.code).toBe(1);
    expect(preconditions).toEqual(["0"]);
    const status = await cli(["status"]);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ enabled: false });
  });

  it("壊れた状態は理由を出して止まり、reset で「切」に作り直せる（読んだ世代を条件にする）", async () => {
    stored = { body: Buffer.from("{"), generation: 7 };
    for (const command of ["status", "on", "off", "init"]) {
      const r = await cli([command]);
      expect(r.code, command).toBe(1);
      expect(stored.body.toString()).toBe("{");
    }
    expect((await cli(["on"])).stderr).toContain("JSON ではありません");
    expect((await cli(["reset"])).code).toBe(0);
    expect(state().enabled).toBe(false);
    expect(preconditions).toEqual(["7"]);
  });

  it("壊れていないときの reset は失敗する", async () => {
    await cli(["init"]);
    await cli(["on"]);
    const r = await cli(["reset"]);
    expect(r.code).toBe(1);
    expect(state().enabled).toBe(true);
  });

  it("schedule → on → extend → off を通し、書き込みは読んだ世代を条件にする", async () => {
    await cli(["init"]);
    const gen0 = stored!.generation;
    expect((await cli(["schedule", "--start", future(1), "--end", future(2)])).code).toBe(0);
    expect(state().enabled).toBe(false);
    const gen1 = stored!.generation;

    expect((await cli(["on"])).code).toBe(0);
    expect(state().enabled).toBe(true);
    const gen2 = stored!.generation;

    const until = future(5);
    expect((await cli(["extend", "--until", until])).code).toBe(0);
    expect(state().endAt).toBe(until);
    const gen3 = stored!.generation;

    expect((await cli(["off"])).code).toBe(0);
    expect(state()).toMatchObject({ enabled: false, bypass: [] });
    expect(state().endAt).toBeUndefined();
    expect(state().windows[0].endedAt).toBeDefined();

    // init は「まだ無いときだけ作る」
    expect(preconditions).toEqual(["0", String(gen0), String(gen1), String(gen2), String(gen3)]);
  });

  it("cancel と info。--bucket でもバケットを渡せ、status は通しのハッシュを出さない", async () => {
    await cli(["init"]);
    await cli(["schedule", "--start", future(1), "--end", future(2)]);
    expect((await cli(["cancel"])).code).toBe(0);
    expect(state().startAt).toBeUndefined();
    expect((await cli(["info", "--service-name", "テスト ATS", "--contact-staff", "内線 000"])).code).toBe(0);
    expect((await cli(["info", "--contact-staff", ""])).code).toBe(0);
    expect(state().serviceName).toBe("テスト ATS");
    expect(state().contacts).toBeUndefined();

    stored!.body = Buffer.from(
      JSON.stringify({ ...state(), bypass: [{ id: "id1", hash: "a".repeat(64), expiresAt: future(1) }] })
    );
    const r = await cli(["status", "--bucket", "test-bucket"], { MAINTENANCE_STATE_BUCKET: "" });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("id1");
    expect(r.stdout).not.toContain("a".repeat(64));
  });

  it("読んだ後にほかの操作が書き換えていたら、上書きせずに失敗する", async () => {
    await cli(["init"]);
    await cli(["on"]);
    beforeUpload = async () => {
      stored = { body: stored!.body, generation: ++nextGeneration };
    };
    const before = stored!.body.toString();
    const r = await cli(["off"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("ほかの操作と重なりました");
    expect(stored!.body.toString()).toBe(before);
  });

  it("2 人が同時に作っても、片方だけが成功する", async () => {
    await cli(["init"]);
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((r) => (release = r));
    beforeUpload = async () => {
      if (++arrived === 2) release();
      await both;
    };
    const results = await Promise.all([cli(["on"]), cli(["info", "--service-name", "x"])]);
    expect(results.map((r) => r.code).sort()).toEqual([0, 1]);
  });

  it.each([
    ["操作なし", [], "操作を指定"],
    ["知らない操作", ["stop"], "操作を指定"],
    ["値のない引数", ["on", "--until"], "値がありません"],
    ["位置の引数", ["on", "2099-01-01T00:00Z"], "引数を読めません"],
    ["打ち間違いの引数", ["on", "--utnil", "2099-01-01T00:00Z"], "--utnil は使えません"],
    ["その操作に無い引数", ["off", "--until", "2099-01-01T00:00Z"], "--until は使えません"],
    ["時差のない日時", ["on", "--until", "2099-01-01T00:00"], "時差"],
    ["過ぎた終了予定", ["on", "--until", "2020-01-01T00:00Z"], "過ぎています"],
    ["開始のない予定", ["schedule", "--end", "2099-01-01T00:00Z"], "--start"],
    ["切なのに off", ["off"], "メンテナンス中ではありません"],
    ["切なのに extend", ["extend", "--until", "2099-01-01T00:00Z"], "メンテナンス中ではありません"],
    ["長すぎる値", ["info", "--service-name", "x".repeat(201)], "200 文字"],
  ])("%s は何も書かずに失敗する", async (_, args, message) => {
    stored = { body: Buffer.from(JSON.stringify({ version: 1, enabled: false, bypass: [], windows: [] })), generation: 5 };
    const r = await cli(args);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(message);
    expect(preconditions).toEqual([]);
  });

  it("バケット名がなければ失敗する", async () => {
    const r = await cli(["status"], { MAINTENANCE_STATE_BUCKET: "" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("バケット名");
  });

  const issuedFrom = (stdout: string) => ({
    id: /発行 ID: (\S+)/.exec(stdout)![1],
    value: /本人に渡す）: (\S+)/.exec(stdout)![1],
  });

  it("bypass issue は値を標準出力に 1 回だけ出し、状態にはハッシュと 4 時間の期限だけを書く", async () => {
    await cli(["init"]);
    await cli(["on"]);
    const gen = stored!.generation;
    preconditions = [];
    const before = Date.now();
    const r = await cli(["bypass", "issue"]);
    expect(r.code).toBe(0);
    const { id, value } = issuedFrom(r.stdout);
    expect(isBypassValueShape(value)).toBe(true);
    expect(r.stdout.split(value)).toHaveLength(2);
    expect(r.stderr).not.toContain(value);
    const raw = stored!.body.toString("utf8");
    expect(raw).not.toContain(value);
    expect(state().bypass).toEqual([{ id, hash: hashBypassValue(value), expiresAt: expect.any(String) }]);
    expect(r.stdout).not.toContain(state().bypass[0].hash);
    const ttl = Date.parse(state().bypass[0].expiresAt) - before;
    expect(ttl).toBeGreaterThanOrEqual(4 * 3_600_000);
    expect(ttl).toBeLessThan(4 * 3_600_000 + 60_000);
    expect(preconditions).toEqual([String(gen)]);
    const status = await cli(["status"]);
    expect(status.stdout).toContain(id);
    expect(status.stdout).not.toContain(value);
    expect(status.stdout).not.toContain(state().bypass[0].hash);
  });

  it("端末でない出力（パイプ）では bypass issue は失敗し、何も書かず値も出さない（エミュレーター以外）", async () => {
    stored = { body: Buffer.from(JSON.stringify({ version: 1, enabled: true, bypass: [], windows: [] })), generation: 5 };
    // エミュレーターの指定を外して偽の Cloud Storage に向ける。本物に出ないよう、手元以外への接続は子プロセスの中で断つ
    const guard = `import net from "node:net";
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  const h = typeof o === "object" ? (o.host ?? "localhost") : (args[1] ?? "localhost");
  if (!(typeof o === "object" && o.path) && !["127.0.0.1", "localhost", "::1"].includes(h)) throw new Error("blocked " + h);
  return connect.apply(this, args);
};`;
    const home = mkdtempSync(path.join(tmpdir(), "mt-cli-"));
    try {
      const env = {
        HOME: home,
        FIREBASE_STORAGE_EMULATOR_HOST: "",
        STORAGE_EMULATOR_HOST: `http://${host}`,
        METADATA_SERVER_DETECTION: "none",
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(guard)}`,
      };
      // 偽の Cloud Storage を読めていること
      expect((await cli(["status"], env)).code).toBe(0);
      const r = await cli(["bypass", "issue"], env);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("端末で直接実行");
      expect(r.stdout).toBe("");
      expect(preconditions).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("bypass revoke <発行 ID> はその 1 つだけ無効にする。off は全部消す", async () => {
    await cli(["init"]);
    await cli(["on"]);
    const a = issuedFrom((await cli(["bypass", "issue"])).stdout);
    const b = issuedFrom((await cli(["bypass", "issue"])).stdout);
    expect((await cli(["bypass", "revoke", a.id])).code).toBe(0);
    expect(state().bypass.map((x) => x.id)).toEqual([b.id]);
    expect((await cli(["off"])).code).toBe(0);
    expect(state().bypass).toEqual([]);
  });

  it("ほかの操作と重なった発行は失敗し、値を出さない", async () => {
    await cli(["init"]);
    beforeUpload = async () => {
      stored = { body: stored!.body, generation: ++nextGeneration };
    };
    const r = await cli(["bypass", "issue"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("ほかの操作と重なりました");
    expect(r.stdout).not.toContain("本人に渡す");
    expect(state().bypass).toEqual([]);
  });

  it.each([
    ["サブ操作なし", ["bypass"], "操作を指定"],
    ["知らないサブ操作", ["bypass", "list"], "操作を指定"],
    ["ID なしの revoke", ["bypass", "revoke"], "発行 ID を指定"],
    ["ID の位置に引数", ["bypass", "revoke", "--bucket", "test-bucket"], "発行 ID を指定"],
    ["無い ID の revoke", ["bypass", "revoke", "nothere"], "ありません"],
    ["知らない引数", ["bypass", "issue", "--name", "x"], "--name は使えません"],
    ["位置の引数", ["bypass", "issue", "someone"], "引数を読めません"],
  ])("bypass の%s は何も書かずに失敗する", async (_, args, message) => {
    stored = { body: Buffer.from(JSON.stringify({ version: 1, enabled: true, bypass: [], windows: [] })), generation: 5 };
    const r = await cli(args);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(message);
    expect(preconditions).toEqual([]);
  });
});
