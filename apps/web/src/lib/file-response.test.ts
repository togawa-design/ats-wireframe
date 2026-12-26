import { describe, expect, it } from "vitest";
import { privateFileResponse } from "./file-response";

const CSP = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'";
const COMMON_HEADERS = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "same-origin",
  "content-security-policy": `${CSP}; sandbox`,
};

describe("privateFileResponse", () => {
  it("PDF は画面に表示し、CSP に sandbox を付けない", () => {
    const res = privateFileResponse(Buffer.from([1]), "application/pdf");
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toEqual({
      ...COMMON_HEADERS,
      "content-security-policy": CSP,
      "content-type": "application/pdf",
      "content-disposition": "inline",
    });
  });

  it.each(["image/jpeg", "image/png"])("%s は画面に表示する（sandbox つき）", (type) => {
    const res = privateFileResponse(Buffer.from([1]), type);
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toEqual({
      ...COMMON_HEADERS,
      "content-type": type,
      "content-disposition": "inline",
    });
  });

  it.each([
    "text/html",
    "image/svg+xml",
    "application/xhtml+xml",
    "image/gif",
    "text/plain",
    "application/octet-stream",
    "text/html; charset=utf-8",
    "application/pdf; charset=utf-8",
    "image/png, text/html",
    "IMAGE/PNG",
    "",
  ])("%j はダウンロードにする", (type) => {
    const res = privateFileResponse(Buffer.from("<script></script>"), type);
    expect(Object.fromEntries(res.headers)).toEqual({
      ...COMMON_HEADERS,
      "content-type": "application/octet-stream",
      "content-disposition": "attachment",
    });
  });

  it("中身をそのまま返す（空・バイナリ）", async () => {
    const bytes = Buffer.from([0, 255, 128, 10]);
    const res = privateFileResponse(bytes, "image/png");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
    const empty = privateFileResponse(Buffer.alloc(0), "application/pdf");
    expect((await empty.arrayBuffer()).byteLength).toBe(0);
  });
});
