/**
 * 送信を包む共通の処理（ADR-0004 の 6 節、画面の仕様 7.2 節）。フォームと、直接の呼び出しの両方で使う。
 *
 * - メンテナンス中と分かっていれば送らない（"blocked"）
 * - proxy がメンテナンスで止めた応答（本文が MAINTENANCE_ACTION_MESSAGE）なら「できたかどうか分からない」（"unknown"）
 * - そのほかの例外では状態を確かめ、メンテナンス中なら "unknown"
 * - 画面の版が変わっていたら（"version"）。Server Action が見つからない例外も同じ
 * - `redirect`・`notFound` などの Next.js の例外と、メンテナンスでも版の違いでもない例外は、投げ直して今までどおりにする
 */
import { unstable_isUnrecognizedActionError, unstable_rethrow } from "next/navigation";
import { getMaintenanceStatus, isBlockedByMaintenance, refreshMaintenanceStatus } from "./client-status";
import { MAINTENANCE_ACTION_MESSAGE } from "./action-marker";

export type GuardFailure = "blocked" | "unknown" | "version";
export type GuardResult<T> = { ok: true; value: T } | { ok: false; reason: GuardFailure };

/**
 * 文言の種類。
 * - submit: 保存・送信のボタン
 * - line: LINE の送信（二重に送らないよう、すぐの送り直しを勧めない）
 * - change: 選択欄・ドラッグなど、その場で保存する操作（表示を操作の前に戻す）
 */
export type GuardKind = "submit" | "line" | "change";

export const GUARD_MESSAGES = {
  blocked: "メンテナンス中のため、送っていません。再開後にもう一度押してください。",
  unknown: "できたかどうか確認できませんでした。再開後に、結果を確かめてから、必要ならやり直してください。",
  lineUnknown: "送れたかどうか確認できませんでした。二重に送らないよう、再開後に送信の結果を確かめてください。",
  change: "メンテナンス中のため、変更できませんでした。",
  version: "画面が新しくなりました。入力内容をコピーしてから、読み込み直してください。",
} as const;

export function guardMessage(reason: GuardFailure, kind: GuardKind = "submit"): string {
  if (reason === "version") return GUARD_MESSAGES.version;
  if (kind === "change") return GUARD_MESSAGES.change;
  if (reason === "blocked") return GUARD_MESSAGES.blocked;
  return kind === "line" ? GUARD_MESSAGES.lineUnknown : GUARD_MESSAGES.unknown;
}

export async function runGuarded<T>(fn: () => Promise<T>): Promise<GuardResult<T>> {
  // 手元の値がメンテナンス中なら、終わった直後かもしれないので読み直してから決める（読めなければ手元の値のまま）
  if (isBlockedByMaintenance(getMaintenanceStatus())) {
    const latest = (await refreshMaintenanceStatus()) ?? getMaintenanceStatus();
    if (isBlockedByMaintenance(latest)) return { ok: false, reason: "blocked" };
  }
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    // redirect・notFound などは、今までどおり Next.js に任せる
    unstable_rethrow(error);
    if (unstable_isUnrecognizedActionError(error)) return { ok: false, reason: "version" };
    // proxy がメンテナンスで止めた応答。状態の入口が別のインスタンスでまだ切を返しても、止められたと分かる
    if (error instanceof Error && error.message === MAINTENANCE_ACTION_MESSAGE) {
      void refreshMaintenanceStatus(); // 上部の帯を出すため
      return { ok: false, reason: "unknown" };
    }
    const status = await refreshMaintenanceStatus();
    if (isBlockedByMaintenance(status)) return { ok: false, reason: "unknown" };
    if (status?.buildChanged) return { ok: false, reason: "version" };
    throw error;
  }
}
