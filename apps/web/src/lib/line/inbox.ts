import "server-only";
import { getStorage } from "firebase-admin/storage";
import { adminApp } from "@/lib/firebase/admin";
import { logSecurityEvent } from "@/lib/security-log";
import {
  fetchInboundImage,
  InboundPartialFailure,
  lookupInbound,
  recordInboundEvent,
  WEBHOOK_EVENT_ID,
  type InboundEvent,
  type InboundImage,
} from "./inbound";

/**
 * メンテナンス中の LINE の受信をためる・取り込む（ADR-0004 の 4 節）。
 *
 * - 置き場所は専用の非公開のバケット（LINE_INBOX_BUCKET）。1 イベント 1 ファイル。7 日で消すルールはバケット側
 * - `pending/<timestamp>-<webhookEventId>.json` があることを「ためた」の印にする。画像は `media/<同じ名前>`
 * - どちらも「まだない場合だけ作る」。すでにあれば成功（再送で増えない）
 * - 取り込みは掃除役が、切と確かめられたときだけ行う
 * - ログには件数とイベント ID だけを出す（本文と LINE の ID は出さない）
 */

export function lineInboxBucketName(): string | null {
  return process.env.LINE_INBOX_BUCKET?.trim() || null;
}

export class LineInboxNotConfigured extends Error {
  constructor() {
    super("LINE の受信をためるバケットが設定されていません");
  }
}

function inboxBucket() {
  const name = lineInboxBucketName();
  if (!name) throw new LineInboxNotConfigured();
  return getStorage(adminApp).bucket(name);
}

const PENDING_PREFIX = "pending/";
const MEDIA_PREFIX = "media/";
/** 時刻を 13 桁にそろえ、名前の順が古い順になるようにする（2286 年まで 13 桁） */
function baseName(event: Pick<InboundEvent, "timestamp" | "webhookEventId">): string {
  return `${String(event.timestamp).padStart(13, "0")}-${event.webhookEventId}`;
}
export function pendingObjectName(event: Pick<InboundEvent, "timestamp" | "webhookEventId">): string {
  return `${PENDING_PREFIX}${baseName(event)}.json`;
}
export function mediaObjectName(event: Pick<InboundEvent, "timestamp" | "webhookEventId">): string {
  return `${MEDIA_PREFIX}${baseName(event)}`;
}

/** ためたファイルの中身。応答用のトークンなど、ほかの値は保存しない */
export type PendingRecord = {
  v: 1;
  webhookEventId: string;
  timestamp: number;
  userId: string;
  kind: "text" | "image";
  messageId: string;
  text?: string;
  /** 画像のとき: stored は media/ に置いた、missing は取れなかった（消えていた・大きすぎた） */
  image?: "stored" | "missing";
  imageContentType?: string;
};

/** 412（すでにある）を成功として扱う */
function isAlreadyExists(e: unknown): boolean {
  const code = (e as { code?: unknown })?.code;
  return code === 412 || code === "412";
}

async function createIfAbsent(name: string, data: Buffer | string, contentType: string): Promise<void> {
  try {
    await inboxBucket()
      .file(name)
      .save(data, {
        resumable: false,
        contentType,
        metadata: { cacheControl: "private, no-store" },
        preconditionOpts: { ifGenerationMatch: 0 },
      });
  } catch (e) {
    if (isAlreadyExists(e)) return;
    throw e;
  }
}

export type StoreResult = { stored: number; imageMissing: number };

/**
 * メンテナンス中の受信をためる（受け取る順の 5〜8）。画像を先に置き、最後に pending の JSON を置く。
 * 1 件の失敗では止めず、残りを置いてから InboundPartialFailure を投げる
 * （呼び出し側で 500 にして LINE の再送に任せる。置けた分は重複にならない）
 */
export async function storeInboundEvents(events: InboundEvent[]): Promise<StoreResult> {
  const result: StoreResult = { stored: 0, imageMissing: 0 };
  // 対象がなければ何もしない（LINE の管理画面の「検証」は events が空で届く）
  if (events.length === 0) return result;
  // 設定がなければ何も読まずに止める
  inboxBucket();
  let failed = 0;
  for (const event of events) {
    try {
      await storeOne(event);
    } catch {
      failed++;
    }
  }
  if (result.stored > 0) {
    await logSecurityEvent({
      event: "line.inbox_stored",
      result: "success",
      message: "メンテナンス中の LINE の受信をためました",
      total: result.stored,
      failed: result.imageMissing,
    });
  }
  if (failed > 0) throw new InboundPartialFailure(failed);
  return result;

  async function storeOne(event: InboundEvent): Promise<void> {
    let image: PendingRecord["image"];
    let imageContentType: string | undefined;
    if (event.kind === "image") {
      const fetched = await fetchInboundImage(event.messageId);
      if (fetched.status === "ok") {
        await createIfAbsent(mediaObjectName(event), fetched.buffer, fetched.contentType);
        image = "stored";
        imageContentType = fetched.contentType;
      } else {
        image = "missing";
        result.imageMissing++;
      }
    }
    const record: PendingRecord = {
      v: 1,
      webhookEventId: event.webhookEventId,
      timestamp: event.timestamp,
      userId: event.userId,
      kind: event.kind,
      messageId: event.messageId,
      ...(event.kind === "text" ? { text: event.text } : {}),
      ...(image ? { image } : {}),
      ...(imageContentType ? { imageContentType } : {}),
    };
    await createIfAbsent(pendingObjectName(event), JSON.stringify(record), "application/json");
    result.stored++;
  }
}

/** ためたファイルの中身を確かめる。合わなければ null */
export function parsePendingRecord(text: string, objectName: string): PendingRecord | null {
  let raw: Partial<PendingRecord>;
  try {
    raw = JSON.parse(text) as Partial<PendingRecord>;
  } catch {
    return null;
  }
  if (!raw || raw.v !== 1) return null;
  if (typeof raw.webhookEventId !== "string" || !WEBHOOK_EVENT_ID.test(raw.webhookEventId)) return null;
  if (typeof raw.timestamp !== "number" || !Number.isSafeInteger(raw.timestamp) || raw.timestamp <= 0) return null;
  if (typeof raw.userId !== "string" || raw.userId.length === 0 || raw.userId.length > 64) return null;
  if (raw.kind !== "text" && raw.kind !== "image") return null;
  if (typeof raw.messageId !== "string") return null;
  if (raw.kind === "text" && typeof raw.text !== "string") return null;
  if (raw.kind === "image" && raw.image !== "stored" && raw.image !== "missing") return null;
  // 名前と中身が食い違うもの（手で置かれたなど）は扱わない
  if (pendingObjectName(raw as PendingRecord) !== objectName) return null;
  return raw as PendingRecord;
}

const PENDING_NAME = /^pending\/(\d{13})-([0-9A-HJKMNP-TV-Z]{26})\.json$/;

/** ファイル名から時刻とイベント ID を取る（個人情報を含まない。読めないファイルの期限の警告に使う） */
export function pendingNameParts(objectName: string): { timestamp: number; webhookEventId: string } | null {
  const m = PENDING_NAME.exec(objectName);
  return m ? { timestamp: Number(m[1]), webhookEventId: m[2] } : null;
}

/**
 * LINE を紐付けた時刻より前のイベントは記録しない（通常の受信なら、その時点では未登録で捨てていたもの）。
 * イベントの時刻は LINE の時計なので、ずれを見込んで 2 分の幅を持たせる
 */
const LINKED_AT_MARGIN_MS = 2 * 60_000;

/** 1 回の取り込みの時間の枠（掃除の先頭で使う。残りは次の回） */
export const IMPORT_BUDGET_MS = 90_000;
/** 1 回に一覧して処理する件数（応募者と記録済みを 1 回の問い合わせで引く単位） */
export const IMPORT_BATCH = 100;
/** 同時に処理する数 */
export const IMPORT_CONCURRENCY = 5;

export type ImportResult = {
  recorded: number;
  duplicate: number;
  /** 応募者がいない（未登録・途中で削除された） */
  skipped: number;
  failed: number;
  /** 時間の枠で打ち切り、次の回に回したか */
  truncated: boolean;
  /** 残っている（失敗した）もののうち一番古いイベントからの時間（時間）。期限（7 日）の前に気づくため */
  oldestFailedHours?: number;
};

/** deferred は時間の枠で手を付けず、次の回に回したもの（数えない） */
type Outcome = "recorded" | "duplicate" | "skipped" | "failed" | "deferred";

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** 読む。無ければ null（404）。ほかの失敗は例外 */
async function downloadIfExists(name: string): Promise<Buffer | null> {
  try {
    const [buffer] = await inboxBucket().file(name).download();
    return buffer;
  } catch (e) {
    const code = (e as { code?: unknown })?.code;
    if (code === 404 || code === "404") return null;
    throw e;
  }
}

/** pending の JSON と media の画像の両方を消す（対象外・記録済みも同じ） */
async function removePending(record: Pick<InboundEvent, "timestamp" | "webhookEventId">): Promise<void> {
  const bucket = inboxBucket();
  await Promise.all([
    bucket.file(pendingObjectName(record)).delete({ ignoreNotFound: true }),
    bucket.file(mediaObjectName(record)).delete({ ignoreNotFound: true }),
  ]);
}

async function logInboxFailed(reason: string, webhookEventId?: string): Promise<void> {
  await logSecurityEvent({
    event: "line.inbox_failed",
    result: "failure",
    severity: "ERROR",
    message: "メンテナンス中にためた LINE の受信を取り込めませんでした（残して次の回にやり直します）",
    reason,
    targetType: "line_inbox",
    targetId: webhookEventId,
  });
}

/**
 * ためた受信を取り込む（取り込みの 1〜10）。掃除役が、切と確かめられたときだけ呼ぶ。
 * 古い順に読み、時間の枠と件数で区切る。失敗した分は残して次の回にやり直す。
 * 同時に 2 本動いても、記録は webhook_event_id の一意で 1 回だけ、画像の場所も同じなので増えない
 */
export async function importLineInbox(now = new Date(), budgetMs = IMPORT_BUDGET_MS): Promise<ImportResult> {
  const bucket = inboxBucket();
  // 時間の枠は実際の経過で測る（now は経過時間の計算とログに使う）
  const deadline = Date.now() + budgetMs;
  const result: ImportResult = { recorded: 0, duplicate: 0, skipped: 0, failed: 0, truncated: false };
  let oldestFailed: number | undefined;
  let pageToken: string | undefined;

  do {
    if (Date.now() >= deadline) {
      result.truncated = true;
      break;
    }
    const [files, nextQuery] = await bucket.getFiles({
      prefix: PENDING_PREFIX,
      maxResults: IMPORT_BATCH,
      autoPaginate: false,
      ...(pageToken ? { pageToken } : {}),
    });
    pageToken = (nextQuery as { pageToken?: string } | null)?.pageToken;

    // 読む。読めない・形が合わないものは失敗として残す（7 日で消える）。ファイル名から時刻とイベント ID を取って、期限の警告に入れる
    const noteFailed = (name: string) => {
      const parts = pendingNameParts(name);
      if (parts) oldestFailed = Math.min(oldestFailed ?? parts.timestamp, parts.timestamp);
      return parts?.webhookEventId;
    };
    const loaded = await mapLimit(files, IMPORT_CONCURRENCY, async (file) => {
      try {
        const [buf] = await file.download();
        const record = parsePendingRecord(buf.toString("utf8"), file.name);
        if (!record) {
          await logInboxFailed("invalid_record", noteFailed(file.name));
          return null;
        }
        return record;
      } catch {
        await logInboxFailed("read_failed", noteFailed(file.name));
        return null;
      }
    });
    result.failed += loaded.filter((r) => r === null).length;
    const records = loaded.filter((r): r is PendingRecord => r !== null);
    if (records.length === 0) continue;

    const { applicantByUser, linkedAtByUser, recorded } = await lookupInbound(records);
    const outcomes = await mapLimit(records, IMPORT_CONCURRENCY, async (record): Promise<Outcome> => {
      // 1 件ずつの前にも時間の枠を確かめる（大きな画像が並んでも、枠を大きく超えない）
      if (Date.now() >= deadline) {
        result.truncated = true;
        return "deferred";
      }
      try {
        const linkedAt = linkedAtByUser.get(record.userId);
        const beforeLink = linkedAt != null && record.timestamp < linkedAt.getTime() - LINKED_AT_MARGIN_MS;
        const applicantId = beforeLink ? undefined : applicantByUser.get(record.userId);
        if (!applicantId || recorded.has(record.webhookEventId)) {
          await removePending(record);
          return applicantId ? "duplicate" : "skipped";
        }
        let image: InboundImage | null = null;
        if (record.kind === "image") {
          image = { status: "gone" };
          if (record.image === "stored") {
            // 置いた画像が消えている（手で消された・期限切れ・同時に動くもう 1 本が取り込んで消した）ときは、
            // 画像なしとして扱う。もう 1 本が記録済みなら、記録は一意の違反で重複になる
            const buffer = await downloadIfExists(mediaObjectName(record));
            if (buffer) {
              image = { status: "ok", buffer, contentType: record.imageContentType ?? "application/octet-stream" };
            }
          }
        }
        const outcome = await recordInboundEvent(applicantId, record, image);
        await removePending(record);
        return outcome === "recorded" ? "recorded" : outcome === "duplicate" ? "duplicate" : "skipped";
      } catch {
        oldestFailed = Math.min(oldestFailed ?? record.timestamp, record.timestamp);
        await logInboxFailed("import_failed", record.webhookEventId);
        return "failed";
      }
    });
    for (const o of outcomes) if (o !== "deferred") result[o]++;
    if (result.truncated) break;
  } while (pageToken);

  if (oldestFailed !== undefined) {
    result.oldestFailedHours = Math.floor((now.getTime() - oldestFailed) / 3_600_000);
  }
  const touched = result.recorded + result.duplicate + result.skipped + result.failed;
  if (touched > 0 || result.truncated) {
    await logSecurityEvent({
      event: "line.inbox_imported",
      result: result.failed > 0 ? "failure" : "success",
      severity: result.failed > 0 ? "ERROR" : "INFO",
      message: "メンテナンス中にためた LINE の受信を取り込みました",
      succeeded: result.recorded,
      failed: result.failed,
      total: touched,
      duplicate: result.duplicate,
      skipped: result.skipped,
      truncated: result.truncated,
      oldestFailedHours: result.oldestFailedHours,
    });
  }
  return result;
}
