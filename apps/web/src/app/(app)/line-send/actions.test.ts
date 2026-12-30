import { describe, expect, it, vi } from "vitest";
import { mockDeep, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { sendTextMessage } from "@/lib/line/client";
import { recordAuditLog } from "@/lib/audit-log";
import { sendBulkLineMessage } from "./actions";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/auth", () => ({
  getCurrentStaff: vi.fn(),
}));
vi.mock("@/lib/line/client", () => ({
  sendTextMessage: vi.fn(),
}));
vi.mock("@/lib/audit-log", () => ({
  recordAuditLog: vi.fn(),
}));
vi.mock("@/lib/rate-limit", async () => (await import("@/lib/rate-limit.mock")).rateLimitMock());
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;
const mockStaff = { id: "staff-1", name: "テスト太郎", role: "admin" } as never;

function buildForm(fields: Record<string, string>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return form;
}

describe("sendBulkLineMessage", () => {
  it("未ログインなら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    await expect(sendBulkLineMessage(buildForm({ text: "hi" }))).rejects.toThrow(
      "ログインが必要です"
    );
  });

  it("面接官ロールでは権限エラーになる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-2", role: "interviewer" } as never);
    await expect(sendBulkLineMessage(buildForm({ text: "hi" }))).rejects.toThrow(
      "この操作を行う権限がありません"
    );
  });

  it("本文が空なら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    await expect(sendBulkLineMessage(buildForm({ text: "  " }))).rejects.toThrow(
      "メッセージ本文を入力してください"
    );
  });

  it("差し込み変数を展開して新卒・LINE連携済みの応募者にのみ送信する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.applicant.findMany.mockResolvedValue([
      { id: "a1", last_name: "山田", first_name: "太郎", line_user_id: "U1" },
      { id: "a2", last_name: "鈴木", first_name: "花子", line_user_id: "U2" },
    ] as never);
    prismaMock.lineBroadcast.create.mockResolvedValue({ id: "broadcast-1" } as never);
    vi.mocked(sendTextMessage).mockResolvedValue(undefined);

    const result = await sendBulkLineMessage(
      buildForm({ text: "{{last_name}} {{first_name}} さん、こんにちは" })
    );

    expect(prismaMock.applicant.findMany).toHaveBeenCalledWith({
      where: { hire_type: "new_grad", line_user_id: { not: null }, AND: [{ AND: [] }] },
      select: { id: true, last_name: true, first_name: true, line_user_id: true },
    });
    expect(prismaMock.lineBroadcast.create).toHaveBeenCalledWith({
      data: {
        template_text: "{{last_name}} {{first_name}} さん、こんにちは",
        tag_id: null,
        recipient_count: 2,
        sent_count: 0,
        sent_by: "staff-1",
      },
    });
    expect(sendTextMessage).toHaveBeenNthCalledWith(1, "U1", "山田 太郎 さん、こんにちは");
    expect(sendTextMessage).toHaveBeenNthCalledWith(2, "U2", "鈴木 花子 さん、こんにちは");
    expect(prismaMock.lineMessage.create).toHaveBeenCalledTimes(2);
    expect(prismaMock.lineMessage.create).toHaveBeenNthCalledWith(1, {
      data: {
        applicant_id: "a1",
        broadcast_id: "broadcast-1",
        direction: "outbound",
        message_type: "text",
        content: "山田 太郎 さん、こんにちは",
      },
    });
    expect(prismaMock.lineBroadcast.update).toHaveBeenCalledWith({
      where: { id: "broadcast-1" },
      data: { sent_count: 2 },
    });
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: "staff-1",
      action: "line_send",
      targetType: "LineBroadcast",
      targetId: "broadcast-1",
      afterValue: { recipient_count: 2 },
    });
    expect(result).toEqual({ ok: true, successCount: 2, failureCount: 0, total: 2 });
  });

  it("タグ指定時はApplicantTagでの絞り込み条件を付与し、broadcastにもtag_idを記録する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.applicant.findMany.mockResolvedValue([]);
    prismaMock.lineBroadcast.create.mockResolvedValue({ id: "broadcast-1" } as never);

    await sendBulkLineMessage(buildForm({ text: "hi", tag_id: "tag-1" }));

    expect(prismaMock.applicant.findMany).toHaveBeenCalledWith({
      where: {
        hire_type: "new_grad",
        line_user_id: { not: null },
        tags: { some: { tag_id: "tag-1" } },
        AND: [{ AND: [] }],
      },
      select: { id: true, last_name: true, first_name: true, line_user_id: true },
    });
    expect(prismaMock.lineBroadcast.create).toHaveBeenCalledWith({
      data: {
        template_text: "hi",
        tag_id: "tag-1",
        recipient_count: 0,
        sent_count: 0,
        sent_by: "staff-1",
      },
    });
  });

  it("送信に失敗した応募者はfailureCountに数え、broadcastは記録に残す", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.applicant.findMany.mockResolvedValue([
      { id: "a1", last_name: "山田", first_name: "太郎", line_user_id: "U1" },
    ] as never);
    prismaMock.lineBroadcast.create.mockResolvedValue({ id: "broadcast-1" } as never);
    vi.mocked(sendTextMessage).mockRejectedValue(new Error("LINE API error"));

    const result = await sendBulkLineMessage(buildForm({ text: "hi" }));

    expect(result).toEqual({ ok: true, successCount: 0, failureCount: 1, total: 1 });
    expect(prismaMock.lineMessage.create).not.toHaveBeenCalled();
    expect(prismaMock.lineBroadcast.update).toHaveBeenCalledWith({
      where: { id: "broadcast-1" },
      data: { sent_count: 0 },
    });
  });
});

describe("sendBulkLineMessage の送信先の絞り込み", () => {
  it.each(["sogo", "gino"] as const)(
    "職種区分 %s の採用担当の送信先は、その区分と未設定の応募者だけ",
    async (access) => {
      vi.mocked(getCurrentStaff).mockResolvedValue({
        id: "staff-1",
        role: "recruiter",
        position_type_access: access,
      } as never);
      prismaMock.applicant.findMany.mockResolvedValue([]);
      prismaMock.lineBroadcast.create.mockResolvedValue({ id: "broadcast-1" } as never);

      await sendBulkLineMessage(buildForm({ text: "hi", tag_id: "tag-1" }));

      expect(prismaMock.applicant.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            tags: { some: { tag_id: "tag-1" } },
            AND: [{ AND: [{ OR: [{ position_type: access }, { position_type: null }] }] }],
          }),
        })
      );
    }
  );
});

describe("sendBulkLineMessage の回数の制限", () => {
  const recipients = [{ id: "a1", last_name: "架空", first_name: "一郎", line_user_id: "U1" }];

  it("制限にかかったら、例外にせず { ok:false } を返し、何も送らない・書かない", async () => {
    const { withRateLimit } = await import("@/lib/rate-limit");
    vi.clearAllMocks();
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    vi.mocked(withRateLimit).mockResolvedValueOnce({ ok: false });
    prismaMock.applicant.findMany.mockResolvedValue(recipients as never);

    const result = await sendBulkLineMessage(buildForm({ text: "hi" }));

    expect(result).toEqual({ ok: false, error: "短い間に続けて送信しています" });
    expect(sendTextMessage).not.toHaveBeenCalled();
    expect(prismaMock.lineMessage.create).not.toHaveBeenCalled();
    expect(prismaMock.lineBroadcast.update).not.toHaveBeenCalled();
  });

  it("監査ログは、最初の 1 通を送る前に書く", async () => {
    vi.clearAllMocks();
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.applicant.findMany.mockResolvedValue(recipients as never);
    prismaMock.lineBroadcast.create.mockResolvedValue({ id: "broadcast-1" } as never);
    vi.mocked(sendTextMessage).mockResolvedValue(undefined);

    await sendBulkLineMessage(buildForm({ text: "hi" }));

    expect(vi.mocked(recordAuditLog).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(sendTextMessage).mock.invocationCallOrder[0]
    );
  });
});
