import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { deleteStoredFile, saveInboundLineImage } from "@/lib/firebase/storage";
import { lineApiBaseUrl } from "./broadcast-api";

/**
 * LINE の受信（Webhook）の共通の部品（ADR-0004 の 4 節）。
 * 通常の受信（すぐ記録する）と、メンテナンス中にためた分の取り込みの両方が使う。
 *
 * - 対象は、利用者からのテキストと画像だけ（今と同じ）
 * - 重複は webhookEventId で除く（再送・取り込みのやり直し）。記録の時刻はイベントの timestamp
 * - 画像の保存先はイベント ID から決める（やり直しても同じ場所）
 */

/** LINE の webhookEventId は ULID（26 文字の Crockford の Base32） */
export const WEBHOOK_EVENT_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/**
 * 利用者 ID。LINE の形は U と 32 桁の 16 進だが、ファイル名には使わないので、合わない値で受信を止めない程度に緩く確かめる
 * （ためたファイルに入れ、応募者を引く値として使うだけ）
 */
const LINE_USER_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** メッセージ ID（数字） */
const LINE_MESSAGE_ID = /^\d{1,32}$/;
/** 画像の大きさの上限（目安 20 MB）。超えたら読むのをやめ、「画像なし」として扱う */
export const INBOUND_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
/** 画像を受け取れなかったときに、本文の代わりに残す文 */
export const IMAGE_MISSING_TEXT = "（画像を受け取れませんでした）";

export type InboundEvent = {
  webhookEventId: string;
  /** イベントの時刻（ミリ秒） */
  timestamp: number;
  userId: string;
  kind: "text" | "image";
  messageId: string;
  /** テキストのときだけ */
  text?: string;
};

/** 対象のイベントで、ID や時刻の形が合わない（ファイル名や記録に使えない）。500 にして LINE の再送に任せる */
export class InvalidInboundEvent extends Error {
  constructor(readonly field: string) {
    super(`LINE のイベントの形が合いません: ${field}`);
  }
}

type RawEvent = {
  type?: unknown;
  webhookEventId?: unknown;
  timestamp?: unknown;
  source?: { type?: unknown; userId?: unknown };
  message?: { type?: unknown; id?: unknown; text?: unknown };
};

/** Webhook の本文から、対象のイベント（利用者からのテキストと画像）だけを取り出し、形を確かめる */
export function inboundEventsFrom(body: unknown): InboundEvent[] {
  const events = (body as { events?: unknown })?.events;
  if (!Array.isArray(events)) throw new InvalidInboundEvent("events");
  const out: InboundEvent[] = [];
  for (const raw of events as RawEvent[]) {
    if (!raw || raw.type !== "message") continue;
    if (raw.source?.type !== "user" || !raw.source.userId) continue;
    const kind = raw.message?.type;
    if (kind !== "text" && kind !== "image") continue;
    if (typeof raw.webhookEventId !== "string" || !WEBHOOK_EVENT_ID.test(raw.webhookEventId)) {
      throw new InvalidInboundEvent("webhookEventId");
    }
    if (typeof raw.timestamp !== "number" || !Number.isSafeInteger(raw.timestamp) || raw.timestamp <= 0) {
      throw new InvalidInboundEvent("timestamp");
    }
    if (typeof raw.source.userId !== "string" || !LINE_USER_ID.test(raw.source.userId)) {
      throw new InvalidInboundEvent("userId");
    }
    const messageId = raw.message?.id;
    if (typeof messageId !== "string" || !LINE_MESSAGE_ID.test(messageId)) {
      throw new InvalidInboundEvent("messageId");
    }
    if (kind === "text" && typeof raw.message?.text !== "string") throw new InvalidInboundEvent("text");
    out.push({
      webhookEventId: raw.webhookEventId,
      timestamp: raw.timestamp,
      userId: raw.source.userId,
      kind,
      messageId,
      ...(kind === "text" ? { text: raw.message!.text as string } : {}),
    });
  }
  return out;
}

export type InboundImage =
  | { status: "ok"; buffer: Buffer; contentType: string }
  /** LINE 側ですでに消えている（404・410）。何度呼んでも取れない */
  | { status: "gone" }
  /** 上限を超えた */
  | { status: "too_large" };

/** 画像の中身を LINE から取る。上限を超えたら途中で読むのをやめる。ほかの失敗は例外（呼び出し側で 500 にして再送に任せる） */
export async function fetchInboundImage(messageId: string): Promise<InboundImage> {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN?.trim();
  if (!token) throw new Error("LINE_CHANNEL_ACCESS_TOKEN が設定されていません");
  if (!LINE_MESSAGE_ID.test(messageId)) throw new InvalidInboundEvent("messageId");
  // E2E だけ偽の LINE に向ける（本番で設定されていたら lineApiBaseUrl が止める）
  const base = lineApiBaseUrl() ?? "https://api-data.line.me";
  const res = await fetch(`${base}/v2/bot/message/${messageId}/content`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 404 || res.status === 410) {
    await res.body?.cancel();
    return { status: "gone" };
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`LINE の画像の取得に失敗しました: ${res.status}`);
  }
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > INBOUND_IMAGE_MAX_BYTES) {
    await res.body?.cancel();
    return { status: "too_large" };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > INBOUND_IMAGE_MAX_BYTES) {
        await reader.cancel();
        return { status: "too_large" };
      }
      chunks.push(value);
    }
  }
  return {
    status: "ok",
    buffer: Buffer.concat(chunks),
    contentType: res.headers.get("content-type") ?? "application/octet-stream",
  };
}

/** 記録の結果。duplicate は同じイベントが記録済み、no_applicant は応募者がいない（未登録・途中で削除された） */
export type RecordOutcome = "recorded" | "duplicate" | "no_applicant";

function isPrismaError(e: unknown, code: string): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === code;
}

/**
 * 1 件を LineMessage に記録する。画像は先に応募者ごとの場所へ保存する。
 * 一意の違反（同じイベントが記録済み）は成功として扱い、画像は消さない（同じ場所を記録済みの行が指すため）。
 * ほかの理由で書けなかったときは、保存した画像を消す。外部キーの違反（途中で応募者が削除された）は no_applicant
 */
export async function recordInboundEvent(
  applicantId: string,
  event: InboundEvent,
  image: InboundImage | null
): Promise<RecordOutcome> {
  let filePath: string | null = null;
  if (event.kind === "image" && image?.status === "ok") {
    filePath = await saveInboundLineImage(applicantId, event.webhookEventId, image.buffer, image.contentType);
  }
  const imageMissing = event.kind === "image" && !filePath;
  try {
    await prisma.lineMessage.create({
      data: {
        applicant_id: applicantId,
        direction: "inbound",
        message_type: event.kind,
        content: event.kind === "text" ? event.text : imageMissing ? IMAGE_MISSING_TEXT : null,
        file_url: filePath,
        sent_at: new Date(event.timestamp),
        webhook_event_id: event.webhookEventId,
      },
    });
    return "recorded";
  } catch (e) {
    if (isPrismaError(e, "P2002")) return "duplicate";
    if (isPrismaError(e, "P2003")) {
      // 応募者がいないので、この場所を指す行はない
      if (filePath) await deleteStoredFile(filePath).catch(() => undefined);
      return "no_applicant";
    }
    // ほかの失敗（接続断・時間切れなど）では、書き込みが確定していたり、並行する同じイベントが記録していたりして、
    // 同じ場所を指す行がありうる。行がないと確かめられたときだけ画像を消す（確かめられなければ残す。
    // 残った画像は応募者ごとの場所にあり、応募者の削除で消える）
    if (filePath) await deleteImageIfUnreferenced(event.webhookEventId, filePath);
    throw e;
  }
}

async function deleteImageIfUnreferenced(webhookEventId: string, filePath: string): Promise<void> {
  try {
    const row = await prisma.lineMessage.findUnique({ where: { webhook_event_id: webhookEventId }, select: { id: true } });
    if (!row) await deleteStoredFile(filePath);
  } catch {
    // 確かめられないときは消さない
  }
}

/** 利用者 ID から応募者（ID と LINE を紐付けた時刻）を、記録済みのイベント ID を、それぞれ 1 回の問い合わせで引く */
export async function lookupInbound(events: Pick<InboundEvent, "userId" | "webhookEventId">[]): Promise<{
  applicantByUser: Map<string, string>;
  linkedAtByUser: Map<string, Date | null>;
  recorded: Set<string>;
}> {
  const userIds = [...new Set(events.map((e) => e.userId))];
  const eventIds = [...new Set(events.map((e) => e.webhookEventId))];
  if (userIds.length === 0) return { applicantByUser: new Map(), linkedAtByUser: new Map(), recorded: new Set() };
  const [applicants, recorded] = await Promise.all([
    prisma.applicant.findMany({
      where: { line_user_id: { in: userIds } },
      select: { id: true, line_user_id: true, line_linked_at: true },
    }),
    prisma.lineMessage.findMany({ where: { webhook_event_id: { in: eventIds } }, select: { webhook_event_id: true } }),
  ]);
  return {
    applicantByUser: new Map(applicants.map((a) => [a.line_user_id as string, a.id])),
    linkedAtByUser: new Map(applicants.map((a) => [a.line_user_id as string, a.line_linked_at])),
    recorded: new Set(recorded.map((r) => r.webhook_event_id as string)),
  };
}

/** 1 件ずつの失敗をまとめて、残りを処理し終えてから投げる（1 件の失敗で、同じ Webhook の後ろを止めない） */
export class InboundPartialFailure extends Error {
  constructor(readonly failed: number) {
    super(`LINE の受信のうち ${failed} 件を処理できませんでした`);
  }
}

export type ImmediateResult = { recorded: number; duplicate: number; skipped: number; imageMissing: number };

/**
 * 通常の受信: すぐ記録する。画像を取りに行く前に、記録済みかを確かめる（再送で画像を取り直さない）。
 * 1 件の失敗では止めず、残りを処理してから InboundPartialFailure を投げる
 * （呼び出し側で 500 にして LINE の再送に任せる。記録済みの分は重複にならない）
 */
export async function recordInboundNow(events: InboundEvent[]): Promise<ImmediateResult> {
  const result: ImmediateResult = { recorded: 0, duplicate: 0, skipped: 0, imageMissing: 0 };
  const { applicantByUser, recorded } = await lookupInbound(events);
  let failed = 0;
  for (const event of events) {
    try {
      await recordOne(event);
    } catch {
      failed++;
    }
  }
  if (failed > 0) throw new InboundPartialFailure(failed);
  return result;

  async function recordOne(event: InboundEvent): Promise<void> {
    const applicantId = applicantByUser.get(event.userId);
    // 未登録ユーザー（応募者として紐付いていない LINE アカウント）からのメッセージは記録しない
    if (!applicantId) {
      result.skipped++;
      return;
    }
    if (recorded.has(event.webhookEventId)) {
      result.duplicate++;
      return;
    }
    const image = event.kind === "image" ? await fetchInboundImage(event.messageId) : null;
    if (image && image.status !== "ok") result.imageMissing++;
    const outcome = await recordInboundEvent(applicantId, event, image);
    if (outcome === "recorded") result.recorded++;
    else if (outcome === "duplicate") result.duplicate++;
    else result.skipped++;
    recorded.add(event.webhookEventId);
  }
}
