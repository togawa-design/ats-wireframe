import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { deleteStoredFile, saveInboundLineImage } from "@/lib/firebase/storage";
import {
  fetchInboundImage,
  IMAGE_MISSING_TEXT,
  INBOUND_IMAGE_MAX_BYTES,
  inboundEventsFrom,
  InboundPartialFailure,
  InvalidInboundEvent,
  recordInboundEvent,
  recordInboundNow,
  type InboundEvent,
} from "./inbound";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: mockDeep<PrismaClient>() }));
vi.mock("@/lib/firebase/storage", () => ({
  saveInboundLineImage: vi.fn(async (a: string, e: string) => `line-messages/${a}/in-${e}.jpg`),
  deleteStoredFile: vi.fn().mockResolvedValue(undefined),
}));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;
const E1 = "01HZY8Q6X3K4M5N6P7R8S9T0VW";
const E2 = "01HZY8Q6X3K4M5N6P7R8S9T0VX";

const text = (id = E1, userId = "Uabc"): InboundEvent => ({
  webhookEventId: id,
  timestamp: 1767225600000,
  userId,
  kind: "text",
  messageId: "1",
  text: "こんにちは",
});
const image = (id = E2): InboundEvent => ({ webhookEventId: id, timestamp: 1767225601000, userId: "Uabc", kind: "image", messageId: "2" });

function knownError(code: string) {
  return new Prisma.PrismaClientKnownRequestError("x", { code, clientVersion: "test" });
}

beforeEach(() => {
  mockReset(prismaMock);
  vi.stubEnv("LINE_CHANNEL_ACCESS_TOKEN", "fake-token");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("inboundEventsFrom", () => {
  it("events が配列でなければ形の誤り", () => {
    expect(() => inboundEventsFrom({})).toThrow(InvalidInboundEvent);
    expect(() => inboundEventsFrom(null)).toThrow(InvalidInboundEvent);
  });

  it("画像は本文を持たない", () => {
    const [e] = inboundEventsFrom({
      events: [{ type: "message", webhookEventId: E2, timestamp: 5, source: { type: "user", userId: "Uabc" }, message: { type: "image", id: "9" } }],
    });
    expect(e).toEqual({ webhookEventId: E2, timestamp: 5, userId: "Uabc", kind: "image", messageId: "9" });
  });

  it.each([
    ["小文字の ID", { webhookEventId: E1.toLowerCase() }],
    ["0 以下の時刻", { timestamp: 0 }],
    ["小数の時刻", { timestamp: 1.5 }],
    ["長すぎる利用者 ID", { source: { type: "user", userId: "U".repeat(65) } }],
    ["本文のないテキスト", { message: { type: "text", id: "1" } }],
  ])("%s は形の誤り", (_n, o) => {
    const base = { type: "message", webhookEventId: E1, timestamp: 1, source: { type: "user", userId: "Uabc" }, message: { type: "text", id: "1", text: "x" } };
    expect(() => inboundEventsFrom({ events: [{ ...base, ...o }] })).toThrow(InvalidInboundEvent);
  });
});

describe("fetchInboundImage", () => {
  function stubFetch(res: Response) {
    const f = vi.fn().mockResolvedValue(res);
    vi.stubGlobal("fetch", f);
    return f;
  }

  it("取れたら中身と種類を返す（本番の LINE に向ける）", async () => {
    const f = stubFetch(new Response(new Uint8Array([1, 2]), { headers: { "content-type": "image/png" } }));
    const r = await fetchInboundImage("123");
    expect(r).toEqual({ status: "ok", buffer: Buffer.from([1, 2]), contentType: "image/png" });
    expect(f.mock.calls[0][0]).toBe("https://api-data.line.me/v2/bot/message/123/content");
  });

  it.each([404, 410])("%s は消えている（gone）", async (status) => {
    stubFetch(new Response(null, { status }));
    expect(await fetchInboundImage("1")).toEqual({ status: "gone" });
  });

  it("ほかの失敗は例外（再送に任せる）", async () => {
    stubFetch(new Response(null, { status: 500 }));
    await expect(fetchInboundImage("1")).rejects.toThrow();
  });

  it("宣言された大きさが上限を超えたら読まずに too_large", async () => {
    stubFetch(new Response(new Uint8Array(1), { headers: { "content-length": String(INBOUND_IMAGE_MAX_BYTES + 1) } }));
    expect(await fetchInboundImage("1")).toEqual({ status: "too_large" });
  });

  it("宣言がなくても、読んだ量が上限を超えたら途中でやめる", async () => {
    const chunk = new Uint8Array(4 * 1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent > INBOUND_IMAGE_MAX_BYTES * 2) return c.close();
        sent += chunk.byteLength;
        c.enqueue(chunk);
      },
    });
    stubFetch(new Response(body));
    expect(await fetchInboundImage("1")).toEqual({ status: "too_large" });
    expect(sent).toBeLessThan(INBOUND_IMAGE_MAX_BYTES * 2);
  });

  it("トークンがなければ例外", async () => {
    vi.stubEnv("LINE_CHANNEL_ACCESS_TOKEN", "");
    await expect(fetchInboundImage("1")).rejects.toThrow();
  });
});

describe("recordInboundEvent", () => {
  it("テキストはイベントの時刻と ID で記録する", async () => {
    prismaMock.lineMessage.create.mockResolvedValue({} as never);
    expect(await recordInboundEvent("a1", text(), null)).toBe("recorded");
    expect(prismaMock.lineMessage.create).toHaveBeenCalledWith({
      data: {
        applicant_id: "a1",
        direction: "inbound",
        message_type: "text",
        content: "こんにちは",
        file_url: null,
        sent_at: new Date(1767225600000),
        webhook_event_id: E1,
      },
    });
  });

  it("画像は保存してから記録する", async () => {
    prismaMock.lineMessage.create.mockResolvedValue({} as never);
    await recordInboundEvent("a1", image(), { status: "ok", buffer: Buffer.from([1]), contentType: "image/jpeg" });
    expect(saveInboundLineImage).toHaveBeenCalledWith("a1", E2, Buffer.from([1]), "image/jpeg");
    expect(prismaMock.lineMessage.create.mock.calls[0][0].data).toMatchObject({ file_url: `line-messages/a1/in-${E2}.jpg`, content: null });
  });

  it("画像が取れなかったら、画像なしの文で記録する", async () => {
    prismaMock.lineMessage.create.mockResolvedValue({} as never);
    await recordInboundEvent("a1", image(), { status: "too_large" });
    expect(saveInboundLineImage).not.toHaveBeenCalled();
    expect(prismaMock.lineMessage.create.mock.calls[0][0].data).toMatchObject({ file_url: null, content: IMAGE_MISSING_TEXT });
  });

  it("一意の違反は重複として成功にし、画像は消さない（記録済みの行が同じ場所を指す）", async () => {
    prismaMock.lineMessage.create.mockRejectedValue(knownError("P2002"));
    const r = await recordInboundEvent("a1", image(), { status: "ok", buffer: Buffer.from([1]), contentType: "image/jpeg" });
    expect(r).toBe("duplicate");
    expect(deleteStoredFile).not.toHaveBeenCalled();
  });

  it("応募者が途中で削除された（外部キーの違反）なら、画像を消して no_applicant", async () => {
    prismaMock.lineMessage.create.mockRejectedValue(knownError("P2003"));
    const r = await recordInboundEvent("a1", image(), { status: "ok", buffer: Buffer.from([1]), contentType: "image/jpeg" });
    expect(r).toBe("no_applicant");
    expect(deleteStoredFile).toHaveBeenCalledWith(`line-messages/a1/in-${E2}.jpg`);
  });

  it("ほかの失敗は、同じイベントの行がないと確かめてから画像を消して例外", async () => {
    prismaMock.lineMessage.create.mockRejectedValue(new Error("db down"));
    prismaMock.lineMessage.findUnique.mockResolvedValue(null);
    await expect(
      recordInboundEvent("a1", image(), { status: "ok", buffer: Buffer.from([1]), contentType: "image/jpeg" })
    ).rejects.toThrow("db down");
    expect(prismaMock.lineMessage.findUnique).toHaveBeenCalledWith({ where: { webhook_event_id: E2 }, select: { id: true } });
    expect(deleteStoredFile).toHaveBeenCalled();
  });

  it("書き込みが確定していた・並行して記録された（行がある）なら、画像は消さない", async () => {
    prismaMock.lineMessage.create.mockRejectedValue(new Error("connection reset"));
    prismaMock.lineMessage.findUnique.mockResolvedValue({ id: "m1" } as never);
    await expect(
      recordInboundEvent("a1", image(), { status: "ok", buffer: Buffer.from([1]), contentType: "image/jpeg" })
    ).rejects.toThrow();
    expect(deleteStoredFile).not.toHaveBeenCalled();
  });

  it("行があるかを確かめられなければ、画像は消さない", async () => {
    prismaMock.lineMessage.create.mockRejectedValue(new Error("db down"));
    prismaMock.lineMessage.findUnique.mockRejectedValue(new Error("db down"));
    await expect(
      recordInboundEvent("a1", image(), { status: "ok", buffer: Buffer.from([1]), contentType: "image/jpeg" })
    ).rejects.toThrow("db down");
    expect(deleteStoredFile).not.toHaveBeenCalled();
  });
});

describe("recordInboundNow", () => {
  it("応募者と記録済みを 1 回ずつ引き、未登録・記録済みは記録しない（画像も取りに行かない）", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    prismaMock.applicant.findMany.mockResolvedValue([{ id: "a1", line_user_id: "Uabc" }] as never);
    prismaMock.lineMessage.findMany.mockResolvedValue([{ webhook_event_id: E2 }] as never);
    prismaMock.lineMessage.create.mockResolvedValue({} as never);

    const r = await recordInboundNow([text(E1), image(E2), text("01HZY8Q6X3K4M5N6P7R8S9T0VY", "Unobody")]);

    expect(r).toEqual({ recorded: 1, duplicate: 1, skipped: 1, imageMissing: 0 });
    expect(prismaMock.applicant.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.lineMessage.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.lineMessage.create).toHaveBeenCalledTimes(1);
    expect(f).not.toHaveBeenCalled();
  });

  it("同じリクエストに同じイベントが 2 つあっても 1 回だけ記録する", async () => {
    prismaMock.applicant.findMany.mockResolvedValue([{ id: "a1", line_user_id: "Uabc" }] as never);
    prismaMock.lineMessage.findMany.mockResolvedValue([]);
    prismaMock.lineMessage.create.mockResolvedValue({} as never);
    const r = await recordInboundNow([text(E1), text(E1)]);
    expect(r.recorded).toBe(1);
    expect(r.duplicate).toBe(1);
    expect(prismaMock.lineMessage.create).toHaveBeenCalledTimes(1);
  });

  it("1 件の失敗で後ろを止めず、残りを記録してから InboundPartialFailure を投げる", async () => {
    prismaMock.applicant.findMany.mockResolvedValue([{ id: "a1", line_user_id: "Uabc" }] as never);
    prismaMock.lineMessage.findMany.mockResolvedValue([]);
    prismaMock.lineMessage.create.mockRejectedValueOnce(new Error("bad text")).mockResolvedValue({} as never);
    await expect(recordInboundNow([text(E1), text(E2)])).rejects.toThrow(InboundPartialFailure);
    expect(prismaMock.lineMessage.create).toHaveBeenCalledTimes(2);
  });

  it("対象がなければ DB を引かない", async () => {
    expect(await recordInboundNow([])).toEqual({ recorded: 0, duplicate: 0, skipped: 0, imageMissing: 0 });
    expect(prismaMock.applicant.findMany).not.toHaveBeenCalled();
  });
});
