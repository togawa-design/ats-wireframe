"use server";

import { revalidatePath } from "next/cache";
import { getCurrentStaff } from "@/lib/auth";
import { canSendLine } from "@/lib/permissions";
import { logPermissionDenied } from "@/lib/security-log";
import { RATE_LIMIT_MESSAGE } from "@/lib/rate-limit";
import { createBroadcastJob } from "@/lib/jobs/create";
import { isUuid } from "@/lib/uuid";

/** 本文の文字数の上限（screen-spec の LINE 送信の画面。LINE の上限 5,000 字より短くし、差し込みの分の余裕を持たせる） */
const TEXT_MAX = 2000;

export type StartBroadcastResult =
  | { ok: true; jobId: string }
  | { ok: false; error: string; duplicateJobId?: string };

/**
 * タグで絞り込んだ応募者への LINE の一斉送信を始める（FR031・ADR-0003）。
 * ここでは送らない。ジョブを作って裏で送り、画面は進み具合のページへ移る。
 * LINE 機能は新卒のみ対象（FR115: 中途は非表示）。
 * クライアントから直接呼ぶので、失敗は例外にせず { ok: false } で返す。
 */
export async function startLineBroadcast(formData: FormData): Promise<StartBroadcastResult> {
  const staff = await getCurrentStaff();
  if (!staff) return { ok: false, error: "ログインが必要です" };
  if (!canSendLine(staff)) {
    await logPermissionDenied({ staffId: staff.id, permission: "send_line", targetType: "LineBroadcast" });
    return { ok: false, error: "LINE を送信する権限がありません" };
  }

  const text = String(formData.get("text") ?? "").trim();
  if (!text) return { ok: false, error: "メッセージ本文を入力してください" };
  if (text.length > TEXT_MAX) return { ok: false, error: `メッセージ本文は ${TEXT_MAX.toLocaleString()} 文字以内で入力してください` };

  const tagRaw = String(formData.get("tag_id") ?? "");
  if (tagRaw && !isUuid(tagRaw)) return { ok: false, error: "送信対象のタグを選び直してください" };
  const idempotencyKey = String(formData.get("idempotency_key") ?? "");
  if (!isUuid(idempotencyKey)) return { ok: false, error: "画面を開き直してから、もう一度送信してください" };

  const created = await createBroadcastJob(staff, { text, tagId: tagRaw || null }, idempotencyKey, {
    confirmDuplicate: formData.get("confirm_duplicate") === "1",
  });
  if (created.ok) {
    revalidatePath("/line-send");
    return { ok: true, jobId: created.jobId };
  }
  switch (created.reason) {
    case "rate_limited":
      return { ok: false, error: RATE_LIMIT_MESSAGE.line_broadcast };
    case "no_recipients":
      return { ok: false, error: "送れる相手がいません（LINE 連携済みの新卒で、条件に合う人がいません）" };
    case "duplicate":
      return {
        ok: false,
        error: "同じ本文・同じ送信対象の一斉送信が、まだ終わっていません。二重に届くおそれがあります",
        duplicateJobId: created.jobId,
      };
    default:
      return { ok: false, error: "画面を開き直してから、もう一度送信してください" };
  }
}
