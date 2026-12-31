import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyLineSignature } from "@/lib/line/client";
import { recordInboundNow } from "@/lib/line/inbound";
import { storeInboundEvents } from "@/lib/line/inbox";
import { getMaintenanceSnapshot } from "@/lib/maintenance/state";
import type { MaintenanceState } from "@/lib/maintenance/state-schema";
import { POST } from "./route";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/line/client", () => ({ verifyLineSignature: vi.fn() }));
vi.mock("@/lib/line/inbound", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/line/inbound")>();
  return { ...actual, recordInboundNow: vi.fn().mockResolvedValue({}) };
});
vi.mock("@/lib/line/inbox", () => ({ storeInboundEvents: vi.fn().mockResolvedValue({}) }));
vi.mock("@/lib/maintenance/state", () => ({ getMaintenanceSnapshot: vi.fn() }));
vi.mock("@/lib/security-log", () => ({ logAuthFailed: vi.fn(), logSecurityEvent: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/firebase/storage", () => ({}));

const EVENT_ID = "01HZY8Q6X3K4M5N6P7R8S9T0VW";
const OFF = {
  status: "ok" as const,
  state: { version: 1, enabled: false, windows: [], bypass: [] } as MaintenanceState,
};
const ON = { status: "ok" as const, state: { ...OFF.state, enabled: true } };

function textEvent(overrides: Record<string, unknown> = {}) {
  return {
    type: "message",
    webhookEventId: EVENT_ID,
    timestamp: 1767225600000,
    source: { type: "user", userId: "Uabc" },
    message: { type: "text", id: "1001", text: "よろしくお願いします" },
    ...overrides,
  };
}

function makeRequest(body: unknown, signature: string | null = "valid-sig") {
  const headers = new Headers();
  if (signature) headers.set("x-line-signature", signature);
  return new Request("http://localhost/api/webhooks/line", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

afterEach(() => vi.clearAllMocks());

describe("POST /api/webhooks/line", () => {
  it("署名が不正なら 401 を返し、状態も読まず何も書かない", async () => {
    vi.mocked(verifyLineSignature).mockReturnValue(false);
    const res = await POST(makeRequest({ destination: "U1", events: [textEvent()] }));
    expect(res.status).toBe(401);
    expect(getMaintenanceSnapshot).not.toHaveBeenCalled();
    expect(recordInboundNow).not.toHaveBeenCalled();
    expect(storeInboundEvents).not.toHaveBeenCalled();
  });

  it("切ならすぐ記録する（対象のイベントだけを渡す）", async () => {
    vi.mocked(verifyLineSignature).mockReturnValue(true);
    vi.mocked(getMaintenanceSnapshot).mockResolvedValue(OFF);
    const res = await POST(
      makeRequest({ destination: "Ubot", events: [textEvent(), { type: "follow", source: { type: "user", userId: "Uabc" } }] })
    );
    expect(res.status).toBe(200);
    expect(recordInboundNow).toHaveBeenCalledWith([
      { webhookEventId: EVENT_ID, timestamp: 1767225600000, userId: "Uabc", kind: "text", messageId: "1001", text: "よろしくお願いします" },
    ]);
    expect(storeInboundEvents).not.toHaveBeenCalled();
  });

  it("機能が無効（設定なし）でもすぐ記録する", async () => {
    vi.mocked(verifyLineSignature).mockReturnValue(true);
    vi.mocked(getMaintenanceSnapshot).mockResolvedValue({ status: "disabled" });
    expect((await POST(makeRequest({ events: [textEvent()] }))).status).toBe(200);
    expect(recordInboundNow).toHaveBeenCalled();
  });

  it("入ならバケットにためて 200（DB に記録しない）", async () => {
    vi.mocked(verifyLineSignature).mockReturnValue(true);
    vi.mocked(getMaintenanceSnapshot).mockResolvedValue(ON);
    const res = await POST(makeRequest({ events: [textEvent()] }));
    expect(res.status).toBe(200);
    expect(storeInboundEvents).toHaveBeenCalledTimes(1);
    expect(recordInboundNow).not.toHaveBeenCalled();
  });

  it("状態を読めなければ 503（記録もためもしない）", async () => {
    vi.mocked(verifyLineSignature).mockReturnValue(true);
    vi.mocked(getMaintenanceSnapshot).mockResolvedValue({ status: "failed", lastKnown: OFF.state });
    const res = await POST(makeRequest({ events: [textEvent()] }));
    expect(res.status).toBe(503);
    expect(recordInboundNow).not.toHaveBeenCalled();
    expect(storeInboundEvents).not.toHaveBeenCalled();
  });

  it("ためられなければ 500（LINE の再送に任せる）", async () => {
    vi.mocked(verifyLineSignature).mockReturnValue(true);
    vi.mocked(getMaintenanceSnapshot).mockResolvedValue(ON);
    vi.mocked(storeInboundEvents).mockRejectedValueOnce(new Error("storage down"));
    expect((await POST(makeRequest({ events: [textEvent()] }))).status).toBe(500);
  });

  it("記録できなければ 500", async () => {
    vi.mocked(verifyLineSignature).mockReturnValue(true);
    vi.mocked(getMaintenanceSnapshot).mockResolvedValue(OFF);
    vi.mocked(recordInboundNow).mockRejectedValueOnce(new Error("db down"));
    expect((await POST(makeRequest({ events: [textEvent()] }))).status).toBe(500);
  });

  it.each([
    ["イベント ID が ULID でない", { webhookEventId: "../../etc" }],
    ["時刻が整数でない", { timestamp: "1767225600000" }],
    ["メッセージ ID が数字でない", { message: { type: "text", id: "a/b", text: "x" } }],
  ])("%s なら 500 にして、状態を読まない", async (_name, overrides) => {
    vi.mocked(verifyLineSignature).mockReturnValue(true);
    const res = await POST(makeRequest({ events: [textEvent(overrides)] }));
    expect(res.status).toBe(500);
    expect(getMaintenanceSnapshot).not.toHaveBeenCalled();
  });

  it("JSON でなければ 500", async () => {
    vi.mocked(verifyLineSignature).mockReturnValue(true);
    expect((await POST(makeRequest("not json"))).status).toBe(500);
  });

  it("対象外のイベント（グループ・スタンプ）は形を問わず無視する", async () => {
    vi.mocked(verifyLineSignature).mockReturnValue(true);
    vi.mocked(getMaintenanceSnapshot).mockResolvedValue(OFF);
    const res = await POST(
      makeRequest({
        events: [
          textEvent({ source: { type: "group", groupId: "G1" }, webhookEventId: "bad" }),
          textEvent({ message: { type: "sticker", id: "x" }, webhookEventId: "bad" }),
        ],
      })
    );
    expect(res.status).toBe(200);
    expect(recordInboundNow).toHaveBeenCalledWith([]);
  });
});
