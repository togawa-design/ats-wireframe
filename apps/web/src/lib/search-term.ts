/**
 * 部分一致の検索語を、検索専用の列（search_name・search_email、ADR-0002）に合わせて整える。
 * - タブ・改行は空白に、ほかの制御文字は除く（列は項目を改行でつないでいるので、項目をまたいで当たらないように）
 * - 小文字にする（列は DB の lower() で小文字にしてある。pg_bigm の索引は ILIKE に効かないため）
 * - LIKE のワイルドカード（% と _）とエスケープ文字（\）を文字として扱う（Prisma の contains はエスケープしない）
 * 空になったら undefined。
 */
export function toSearchTerm(raw: string, maxLength = 100): string | undefined {
  const cleaned = raw
    .replace(/[\t\n\r]/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, maxLength)
    .trim()
    .toLowerCase();
  return cleaned ? escapeLike(cleaned) : undefined;
}

/** 空白で区切った語に分け、それぞれを toSearchTerm と同じ形にする（最大 maxTerms 語）。 */
export function toSearchTerms(raw: string, maxLength = 50, maxTerms = 3): string[] {
  const cleaned = raw.replace(/[\t\n\r]/g, " ").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, maxLength);
  return cleaned
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, maxTerms)
    .map((term) => escapeLike(term.toLowerCase()));
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}
