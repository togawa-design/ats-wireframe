import { isIP } from "node:net";

/**
 * X-Forwarded-For の先頭の値を、IP アドレスの形のときだけ返す（それ以外は "unknown"）。
 * 監査ログの列（45 文字）に入らない値や、IP でない値で記録が失敗しないようにする。
 * 先頭の値は利用者が付けられるので、正確な発信元とは限らない。どの位置の値を信頼するかは
 * 本番の実行基盤（前段のロードバランサー）が決まってから見直す。
 */
export function clientIpFromForwardedFor(header: string | null | undefined): string {
  const first = header?.split(",")[0]?.trim() ?? "";
  return first.length <= 45 && isIP(first) ? first : "unknown";
}
