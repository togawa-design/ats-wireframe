/**
 * ブラウザが「別のサイトから来た要求」と示しているか（Sec-Fetch-Site: cross-site）。
 * GET の書き出しを、外のページからの移動で勝手に実行させない（回数の枠を減らされない・本人の名前で記録されない）ために使う。
 * 見出しのない要求（古いブラウザ・ツール）は断らない。
 */
export function isCrossSiteRequest(request: Request): boolean {
  return request.headers.get("sec-fetch-site") === "cross-site";
}
