/**
 * 一斉送信の本文の差し込み（{{last_name}}・{{first_name}}）。
 * 差し込みがある本文は相手ごとに文面が変わるので、multicast（同じ文面をまとめて送る）が使えず push で送る。
 */
const PLACEHOLDERS = ["{{last_name}}", "{{first_name}}"] as const;

export function hasPlaceholders(template: string): boolean {
  return PLACEHOLDERS.some((p) => template.includes(p));
}

export function fillTemplate(
  template: string,
  applicant: { last_name: string; first_name: string }
): string {
  // 置き換える値は関数で渡す（氏名に $& などがあっても、置き換えの特別な記号として扱わない）
  return template
    .replaceAll("{{last_name}}", () => applicant.last_name)
    .replaceAll("{{first_name}}", () => applicant.first_name);
}
