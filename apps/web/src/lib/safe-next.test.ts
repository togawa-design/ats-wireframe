import { describe, expect, it } from "vitest";
import { safeNextPath } from "./safe-next";

describe("safeNextPath", () => {
  it.each(["/", "/applicants", "/applicants/abc?tab=1#x", "/line-send", "/a//b"])(
    "サイト内のパス %j はそのまま返す",
    (next) => {
      expect(safeNextPath(next)).toBe(next);
    }
  );

  it.each([
    null,
    undefined,
    "",
    "applicants",
    "//evil.example",
    "///evil.example",
    "/\\evil.example",
    "\\\\evil.example",
    "https://evil.example",
    "javascript:alert(1)",
    " /applicants",
  ])("%j は / にする", (next) => {
    expect(safeNextPath(next)).toBe("/");
  });

  // URL の解釈はタブ・改行を取り除くため、"/<タブ>/evil.example" は
  // "//evil.example"（外のサイト）になる。?next=/%09/evil.example で渡せる
  it.each(["/\t/evil.example", "/\n/evil.example", "/\r/evil.example", "/\t\\evil.example"])(
    "タブ・改行を挟んで外のサイトになる %j は / にする",
    (next) => {
      expect(safeNextPath(next)).toBe("/");
    }
  );
});
