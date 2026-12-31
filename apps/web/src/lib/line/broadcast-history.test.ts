import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getBroadcastHistory } from "./broadcast-history";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;
const admin = { id: "staff-1", role: "admin", position_type_access: "both" } as const;

const broadcast = (id: string, sentAt: Date) => ({
  id,
  sent_at: sentAt,
  template_text: "こんにちは",
  recipient_count: 40_000,
  sent_count: 39_998,
  tag: { name: "理系" },
  sender: { name: "採用太郎" },
  job: id === "b1" ? { id: "job-1", status: "running" } : null,
});

describe("getBroadcastHistory", () => {
  beforeEach(() => mockReset(prismaMock));

  it("開封数は DB で一斉送信ごとに数えた値を使う（数えられなかった配信は 0）", async () => {
    const sentAt = new Date("2026-10-01T00:00:00Z");
    prismaMock.lineBroadcast.findMany.mockResolvedValue([broadcast("b1", sentAt), broadcast("b2", sentAt)] as never);
    prismaMock.$queryRaw.mockResolvedValue([{ broadcast_id: "b1", n: 12 }] as never);

    const result = await getBroadcastHistory(admin);

    expect(result).toEqual([
      {
        id: "b1",
        sentAt,
        templateText: "こんにちは",
        tagName: "理系",
        senderName: "採用太郎",
        recipientCount: 40_000,
        sentCount: 39_998,
        openedCount: 12,
        jobId: "job-1",
        jobStatus: "running",
      },
      expect.objectContaining({ id: "b2", openedCount: 0, jobId: null }),
    ]);
    // 送信先の明細は読まない
    expect(prismaMock.lineBroadcast.findMany.mock.calls[0][0]).not.toHaveProperty("include.messages");
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("履歴がなければ、開封数を数えに行かない", async () => {
    prismaMock.lineBroadcast.findMany.mockResolvedValue([]);

    expect(await getBroadcastHistory(admin)).toEqual([]);
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });

  it.each([
    ["制限のない人", admin, {}],
    ["職種区分が限られた人", { ...admin, position_type_access: "sogo" as const }, { sent_by: "staff-1" }],
    ["面接官", { ...admin, role: "interviewer" as const }, { sent_by: "staff-1" }],
  ])("%s の見られる範囲", async (_, staff, where) => {
    prismaMock.lineBroadcast.findMany.mockResolvedValue([]);

    await getBroadcastHistory(staff);

    expect(prismaMock.lineBroadcast.findMany.mock.calls[0][0]).toMatchObject({ where, take: 50 });
  });
});
