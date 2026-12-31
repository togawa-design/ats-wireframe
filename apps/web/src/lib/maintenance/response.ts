/**
 * メンテナンス中の 503 の応答（ADR-0004 の 2 節）。
 * キャッシュさせない・検索に載せない・終了予定があれば Retry-After。
 */
import { maintenanceApiMessage, retryAfterSeconds } from "./format";
import { renderMaintenancePage, type MaintenancePageKind } from "./page";
import type { MaintenanceState } from "./state-schema";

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
