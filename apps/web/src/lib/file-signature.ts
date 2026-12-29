/**
 * ファイルの先頭のバイトが、申告された種類と合うか。File.type はブラウザが申告する値で信用できないため、
 * 中身でも確かめる（security.html のファイルの検証）。
 */
export async function matchesSignature(file: File, kind: "pdf" | "jpeg"): Promise<boolean> {
  const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
  if (kind === "pdf") {
    // "%PDF-"
    return head.length === 5 && [0x25, 0x50, 0x44, 0x46, 0x2d].every((b, i) => head[i] === b);
  }
  return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
}
