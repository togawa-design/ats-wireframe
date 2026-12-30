"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { accessibleApplicantWhere } from "@/lib/applicant-access";
import { getCurrentStaff } from "@/lib/auth";
import { assertCanSendLine } from "@/lib/permissions";
import { sendTextMessage } from "@/lib/line/client";
import { RATE_LIMIT_MESSAGE, RATE_RULES, withRateLimit } from "@/lib/rate-limit";

function fillTemplate(template: string, applicant: { last_name: string; first_name: string }) {
  return template
    .replaceAll("{{last_name}}", applicant.last_name)
    .replaceAll("{{first_name}}", applicant.first_name);
}

/**
 * タグで絞り込んだ応募者にLINEメッセージを一斉送信する(FR031)。
 * LINE機能は新卒のみ対象(FR115: 中途は非表示)。
 */
export type BulkSendResult =
  | { ok: true; successCount: number; failureCount: number; total: number }
  | { ok: false; error: string };

export async function sendBulkLineMessage(formData: FormData): Promise<BulkSendResult> {
  const staff = await getCurrentStaff();
  if (!staff) throw new Error("ログインが必要です");
  assertCanSendLine(staff);

  const text = String(formData.get("text") ?? "").trim();
  if (!text) throw new Error("メッセージ本文を入力してください");

  const tag_id = String(formData.get("tag_id") ?? "") || undefined;

  const recipients = await prisma.applicant.findMany({
    where: {
      hire_type: "new_grad",
      line_user_id: { not: null },
      ...(tag_id ? { tags: { some: { tag_id } } } : {}),
      // 送れるのは、自分が見てよい応募者だけ（職種区分・面接官の担当）
      AND: [accessibleApplicantWhere(staff)],
    },
    select: { id: true, last_name: true, first_name: true, line_user_id: true },
  });

  // FR033: 送信履歴・開封集計のため、1回の一斉送信操作を1レコードとして先に作成しておく。
  // 回数の制限を確かめ、送る前に監査ログを書く（途中で止まっても、誰が始めたかが残る）
  const started = await withRateLimit(
    staff,
    RATE_RULES.lineBroadcast,
    (tx) =>
      tx.lineBroadcast.create({
        data: {
          template_text: text,
          tag_id: tag_id ?? null,
          recipient_count: recipients.length,
          sent_count: 0,
          sent_by: staff.id,
        },
      }),
    (created) => ({
      targetType: "LineBroadcast",
      targetId: created.id,
      afterValue: { recipient_count: recipients.length },
    })
  );
  if (!started.ok) return { ok: false, error: RATE_LIMIT_MESSAGE.line_broadcast };
  const broadcast = started.value;

  let successCount = 0;
  let failureCount = 0;

  for (const recipient of recipients) {
    const content = fillTemplate(text, recipient);
    try {
      // LINEのpush APIはレート制限があるため逐次送信する
      await sendTextMessage(recipient.line_user_id!, content);
      await prisma.lineMessage.create({
        data: {
          applicant_id: recipient.id,
          broadcast_id: broadcast.id,
          direction: "outbound",
          message_type: "text",
          content,
        },
      });
      successCount++;
    } catch {
      failureCount++;
    }
  }

  await prisma.lineBroadcast.update({
    where: { id: broadcast.id },
    data: { sent_count: successCount },
  });

  revalidatePath("/line-send");
  return { ok: true, successCount, failureCount, total: recipients.length };
}
