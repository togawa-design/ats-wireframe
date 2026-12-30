import "server-only";
import { prisma } from "@/lib/prisma";
import { isRestrictedToOwnApplicants, restrictedPositionType } from "@/lib/permissions";

export type BroadcastHistoryItem = {
  id: string;
  sentAt: Date;
  templateText: string;
  tagName: string | null;
  senderName: string;
  recipientCount: number;
  sentCount: number;
  openedCount: number;
  /** 裏で送ったジョブ（ADR-0003）。昔の同期の送信は null */
  jobId: string | null;
  jobStatus: string | null;
};

type Staff = Parameters<typeof restrictedPositionType>[0] & { id: string };

/**
 * FR033: LINE一斉送信の送信履歴・開封集計(直近50件)。
 * 個人単位の既読取得はLINE API仕様上できないため(U-01)、「マイページアクセス日時が
 * 送信日時より後か」を開封の代替指標として集計する。
 * 開封数は DB で一斉送信ごとに数える（送信先の明細を全件読まない）。
 * 職種区分・担当で見られる応募者が限られている人は、自分が送った分だけを見る（ほかの人の本文と件数を見せない）。
 */
export async function getBroadcastHistory(staff: Staff): Promise<BroadcastHistoryItem[]> {
  const restricted = isRestrictedToOwnApplicants(staff) || restrictedPositionType(staff) !== null;
  const broadcasts = await prisma.lineBroadcast.findMany({
    where: restricted ? { sent_by: staff.id } : {},
    orderBy: { sent_at: "desc" },
    take: 50,
    include: {
      tag: true,
      sender: { select: { name: true } },
      job: { select: { id: true, status: true } },
    },
  });
  const ids = broadcasts.map((b) => b.id);
  const opened = ids.length
    ? await prisma.$queryRaw<{ broadcast_id: string; n: number }[]>`
        SELECT m.broadcast_id, count(*)::int AS n
        FROM "LineMessage" m
        JOIN "LineBroadcast" b ON b.id = m.broadcast_id
        JOIN "Applicant" a ON a.id = m.applicant_id
        WHERE m.broadcast_id = ANY(${ids}::uuid[])
          AND a.mypage_last_accessed_at > b.sent_at
        GROUP BY m.broadcast_id`
    : [];
  const openedOf = new Map(opened.map((row) => [row.broadcast_id, row.n]));

  return broadcasts.map((broadcast) => ({
    id: broadcast.id,
    sentAt: broadcast.sent_at,
    templateText: broadcast.template_text,
    tagName: broadcast.tag?.name ?? null,
    senderName: broadcast.sender.name,
    recipientCount: broadcast.recipient_count,
    sentCount: broadcast.sent_count,
    openedCount: openedOf.get(broadcast.id) ?? 0,
    jobId: broadcast.job?.id ?? null,
    jobStatus: broadcast.job?.status ?? null,
  }));
}
