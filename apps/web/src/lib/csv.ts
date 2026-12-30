function escapeCsvValue(value: unknown): string {
  let str = value === null || value === undefined ? "" : String(value);
  // 表計算ソフトで式として解釈される先頭の文字は、' を付けて文字として扱わせる
  if (/^[=+\-@\t\r]/.test(str)) str = `'${str}`;
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export type CsvHeaders<T> = { key: keyof T & string; label: string }[];

/** Excelでの文字化け対策で先頭に付ける BOM。 */
export const CSV_BOM = "\uFEFF";

/** 見出しの行（改行なし）。 */
export function csvHeaderLine<T>(headers: CsvHeaders<T>): string {
  return headers.map((h) => escapeCsvValue(h.label)).join(",");
}

/** データの行（行ごとに改行なし）。少しずつ書き出すときに使う。 */
export function csvLines<T extends Record<string, unknown>>(rows: T[], headers: CsvHeaders<T>): string[] {
  return rows.map((row) => headers.map((h) => escapeCsvValue(row[h.key])).join(","));
}

/** headers は { key: データ取得キー, label: CSV列見出し } の配列。 */
export function toCsv<T extends Record<string, unknown>>(rows: T[], headers: CsvHeaders<T>): string {
  return CSV_BOM + [csvHeaderLine(headers), ...csvLines(rows, headers)].join("\r\n");
}
