/**
 * メンテナンス中の 503 の応答（ADR-0004 の 2 節）。
 * キャッシュさせない・検索に載せない・終了予定があれば Retry-After。
 */
import { maintenanceApiMessage, retryAfterSeconds } from "./format";
import { renderMaintenancePage, type MaintenancePageKind } from "./page";
import type { MaintenanceState } from "./state-schema";
import { MAINTENANCE_ACTION_MESSAGE } from "./action-marker";

function baseHeaders(state: MaintenanceState, now: Date, contentType: string): Headers {
  const headers = new Headers({
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex",
  });
  const retry = retryAfterSeconds(state.endAt, now);
  if (retry !== undefined) headers.set("Retry-After", String(retry));
  return headers;
}

export function maintenanceHtmlResponse(
  state: MaintenanceState,
  page: MaintenancePageKind,
  method: string,
  now: Date = new Date()
): Response {
  const applicant = page === "applicant-line" || page === "applicant-qr";
  const html = renderMaintenancePage({
    kind: page,
    endAt: state.endAt,
    serviceName: state.serviceName,
    contact: applicant ? state.contacts?.applicant : state.contacts?.staff,
    now,
  });
  return new Response(method === "HEAD" ? null : html, {
    status: 503,
    headers: baseHeaders(state, now, "text/html; charset=utf-8"),
  });
}

export function maintenanceJsonResponse(state: MaintenanceState, method: string, now: Date = new Date()): Response {
  const body = JSON.stringify({ error: maintenanceApiMessage(state.endAt, now), code: "maintenance" });
  return new Response(method === "HEAD" ? null : body, {
    status: 503,
    headers: baseHeaders(state, now, "application/json; charset=utf-8"),
  });
}

/**
 * JavaScript から呼ばれた Server Action への 503（ADR-0004 の 6 節「実装で決めたこと」3）。
 * 画面の送信を包む処理はこの本文で「メンテナンスで止められた」と分かるので、状態の入口を読み直す必要がない
 * （インスタンスごとの状態の保持が食い違う、入にした直後の数秒でも見分けられる）。
 */
export function maintenanceActionResponse(state: MaintenanceState, method: string, now: Date = new Date()): Response {
  return new Response(method === "HEAD" ? null : MAINTENANCE_ACTION_MESSAGE, {
    status: 503,
    headers: baseHeaders(state, now, "text/plain"),
  });
}
