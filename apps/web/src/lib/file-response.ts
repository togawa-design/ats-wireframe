import "server-only";

/** 画面にそのまま表示してよい種類。これ以外はダウンロードにする（HTML などをこのサイトの上で開かせない）。 */
const INLINE_TYPES = new Set(["application/pdf", "image/jpeg", "image/png"]);

/**
 * 非公開のファイルを返す応答。キャッシュさせず、種類の推測もさせない。
 * 応募者が上げたファイルの Content-Type は信用せず、決まった種類だけを画面に表示する。
 */
export function privateFileResponse(buffer: Buffer, contentType: string): Response {
  const inline = INLINE_TYPES.has(contentType);
  return new Response(new Uint8Array(buffer), {
    status: 200,
    headers: {
      "Content-Type": inline ? contentType : "application/octet-stream",
      "Content-Disposition": inline ? "inline" : "attachment",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      // PDF に sandbox を付けると、ブラウザの PDF ビューアで開けないことがあるので外す
      "Content-Security-Policy":
        contentType === "application/pdf"
          ? "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'"
          : "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
}
