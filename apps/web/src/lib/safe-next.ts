const BASE = "http://localhost";

/**
 * ログイン後の移動先（?next=）として使ってよい値か。このサイトの中のパスだけを許す。駄目なら "/"。
 * - 制御文字（タブ・改行など）とバックスラッシュを含むものは断る。URL の解釈はタブ・改行を取り除き、
 *   \ を / とみなすため、"/<タブ>/evil.example" や "/\evil.example" が外のサイトになる
 * - / で始まり、// で始まらないこと
 * - 念のため、解釈した結果が同じオリジンのままであることも確かめる
 */
export function safeNextPath(next: string | null | undefined): string {
  if (!next) return "/";
  if (/[\u0000-\u001f\u007f\\]/.test(next)) return "/";
  if (!next.startsWith("/") || next.startsWith("//")) return "/";
  try {
    if (new URL(next, BASE).origin !== BASE) return "/";
  } catch {
    return "/";
  }
  return next;
}
