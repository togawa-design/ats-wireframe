// Storage エミュレーターは ifGenerationMatch を無視するので、本物のライブラリを手元の偽の GCS に向けて、
// 「まだない場合だけ作る」の条件が送られ、412 が成功として扱われることを確かめる（ADR-0004 の 4 節）。
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CRC32C } from "@google-cloud/storage";
import { storeInboundEvents } from "./inbox";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/security-log", () => ({ logSecurityEvent: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/firebase/storage", () => ({}));
vi.mock("@/lib/firebase/admin", async () => {
  const { initializeApp } = await import("firebase-admin/app");
  return { adminApp: initializeApp({ projectId: "fake-project" }, "inbox-gcs-test") };
});

const uploads: URL[] = [];
let status = 200;
const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    // ライブラリは応答のハッシュで中身を照合するので、受け取った中身（multipart の 2 つ目）のハッシュを返す
    const body = Buffer.concat(chunks).toString();
    const boundary = /boundary=([^;]+)/.exec(req.headers["content-type"] ?? "")?.[1];
    const content = body.split(`--${boundary}`)[2]?.split("\r\n\r\n").slice(1).join("\r\n\r\n").replace(/\r\n$/, "") ?? "";
    const crc = new CRC32C();
    crc.update(Buffer.from(content));
    uploads.push(new URL(req.url!, "http://localhost"));
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(status === 200 ? { name: "x", crc32c: crc.toString(), md5Hash: createHash("md5").update(content).digest("base64") } : { error: { code: status, message: "x" } }));
  });
});

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  vi.stubEnv("FIREBASE_STORAGE_EMULATOR_HOST", `127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.stubEnv("STORAGE_EMULATOR_HOST", "");
  vi.stubEnv("LINE_INBOX_BUCKET", "fake-inbox");
});
afterAll(() => {
  server.close();
  server.closeAllConnections();
  vi.unstubAllEnvs();
});
beforeEach(() => {
  uploads.length = 0;
});

const event = {
  webhookEventId: "01HZY8Q6X3K4M5N6P7R8S9T0VW",
  timestamp: 1767225600000,
  userId: "Uabc",
  kind: "text" as const,
  messageId: "1",
  text: "架空",
};

describe("ためるときの条件付きの書き込み（本物のライブラリ）", () => {
  it.each([200, 412])("ifGenerationMatch=0 を付けて送り、%s は成功", async (code) => {
    status = code;
    await expect(storeInboundEvents([event])).resolves.toEqual({ stored: 1, imageMissing: 0 });
    expect(uploads).toHaveLength(1);
    expect(uploads[0].searchParams.get("ifGenerationMatch")).toBe("0");
    expect(uploads[0].searchParams.get("name")).toBe(`pending/1767225600000-${event.webhookEventId}.json`);
  });

  it("403 は成功にしない（LINE の再送に任せる）", async () => {
    status = 403;
    await expect(storeInboundEvents([event])).rejects.toThrow();
  });
});
