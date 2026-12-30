import "server-only";
import { HTTPFetchError, messagingApi } from "@line/bot-sdk";

/**
 * 裏で送る一斉送信（ADR-0003）が使う LINE の API。リトライキー（X-Line-Retry-Key）を付けて送り、
 * 失敗を「どう扱うか」の分類に直す。応答の本文や例外の文は呼び出し側に渡さない（本文や ID が入りうるため）。
 */

/** LINE のチャネルアクセストークンが設定されていない */
export class LineNotConfigured extends Error {
  constructor() {
    super("LINE_CHANNEL_ACCESS_TOKEN が設定されていません");
  }
}

/**
 * 失敗の扱い（ADR-0003 の「失敗したときの扱い」）。
 * - accepted: 409（同じリトライキーで受付済み）。成功として扱う
 * - rate: 429（レートの超過）。同じキーで再試行
 * - quota: 429（当月の送信数の上限）。再試行せず一時停止
 * - auth: 401・403。設定の誤りなので一時停止
 * - bad_request: ほかの 4xx。その相手を失敗にする（multicast なら 1 人ずつに分ける）
 * - transient: 500・時間切れ・通信の失敗。同じキーで再試行
 * - not_configured: トークンが無い。一時停止
 */
export type LineFailure = "accepted" | "rate" | "quota" | "auth" | "bad_request" | "transient" | "not_configured";

/**
 * E2E だけ: 偽の LINE の API に向ける（エミュレーターを使い、Cloud Run でないとき、かつ localhost だけ）。
 * 本番で設定されていたら止める（トークンを別の宛先に送らないように）。
 */
export function lineApiBaseUrl(): string | undefined {
  const value = process.env.LINE_API_BASE_URL?.trim();
  if (!value) return undefined;
  const emulator = Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST) && !process.env.K_SERVICE;
  const host = URL.canParse(value) ? new URL(value).hostname : "";
  if (!emulator || (host !== "localhost" && host !== "127.0.0.1")) {
    throw new Error("LINE_API_BASE_URL はエミュレーターを使う手元の環境で、localhost にだけ向けられます");
  }
  return value;
}

function client() {
  const channelAccessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN?.trim();
  if (!channelAccessToken) throw new LineNotConfigured();
  return new messagingApi.MessagingApiClient({ channelAccessToken, baseURL: lineApiBaseUrl() });
}

/** LINE の 1 回の呼び出しを待つ上限。SDK の既定（数分）まで待つと、ワーカーの 1 回の区切り（50 秒）を超える */
export const LINE_CALL_TIMEOUT_MS = 20_000;

/** 時間切れ。届いたか分からないので transient（同じリトライキーで送り直す）として扱う */
export class LineCallTimeout extends Error {
  constructor() {
    super("LINE の呼び出しが時間切れになりました");
  }
}

async function withTimeout<T>(call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LineCallTimeout()), LINE_CALL_TIMEOUT_MS);
  });
  try {
    return await Promise.race([call, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** 同じ本文を最大 500 人に送る（差し込みのない本文） */
export async function multicastText(to: string[], text: string, retryKey: string): Promise<void> {
  await withTimeout(client().multicast({ to, messages: [{ type: "text", text }] }, retryKey));
}

/** 1 人に送る（差し込みのある本文、multicast が 400 を返したときの分け直し） */
export async function pushText(to: string, text: string, retryKey: string): Promise<void> {
  await withTimeout(client().pushMessage({ to, messages: [{ type: "text", text }] }, retryKey));
}

/** 当月に送れる残りの通数。上限が無いプランなら null。使用数は概数（管理画面から送った分も含む） */
export async function remainingMonthlyQuota(): Promise<number | null> {
  const api = client();
  const [quota, usage] = await withTimeout(Promise.all([api.getMessageQuota(), api.getMessageQuotaConsumption()]));
  if (quota.type !== "limited" || typeof quota.value !== "number") return null;
  return Math.max(0, quota.value - usage.totalUsage);
}

/** 例外を扱いの分類に直す */
export function classifyLineError(error: unknown): LineFailure {
  if (error instanceof LineNotConfigured) return "not_configured";
  if (error instanceof HTTPFetchError) {
    if (error.status === 409) return "accepted";
    if (error.status === 429) return isMonthlyLimit(error.body) ? "quota" : "rate";
    if (error.status === 401 || error.status === 403) return "auth";
    if (error.status >= 400 && error.status < 500) return "bad_request";
    return "transient";
  }
  return "transient";
}

/** 429 の本文で、当月の上限の超過かを見分ける（文書の例: "You have reached your monthly limit."） */
function isMonthlyLimit(body: string): boolean {
  try {
    const message = (JSON.parse(body) as { message?: unknown }).message;
    return typeof message === "string" && /monthly limit/i.test(message);
  } catch {
    return false;
  }
}
