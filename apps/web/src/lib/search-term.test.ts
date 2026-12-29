import { describe, expect, it } from "vitest";
import { toSearchTerm, toSearchTerms } from "./search-term";

describe("toSearchTerm", () => {
  it("前後の空白を除き、語の途中の空白は残す", () => {
    expect(toSearchTerm("  架空 太郎  ")).toBe("架空 太郎");
  });

  it.each(["", "   ", "\u3000\u3000", "\t\r\n", "\u0000\u0007\u001f\u007f", " \u0001 "])(
    "中身が無い入力 %j は undefined",
    (raw) => {
      expect(toSearchTerm(raw)).toBeUndefined();
    },
  );

  it("タブ・改行は空白にし、ほかの制御文字は詰めて除く", () => {
    expect(toSearchTerm("架\t空\r\n太\u0000郎\u007f")).toBe("架 空  太郎");
  });

  it("半角と全角の英字を小文字にする（全角は半角にしない）", () => {
    expect(toSearchTerm("YaMaDa")).toBe("yamada");
    expect(toSearchTerm("ＹＡＭＡＤＡ")).toBe("ｙａｍａｄａ");
  });

  it("% と _ と \\ を文字として扱う", () => {
    expect(toSearchTerm("%")).toBe("\\%");
    expect(toSearchTerm("_")).toBe("\\_");
    expect(toSearchTerm("\\")).toBe("\\\\");
    expect(toSearchTerm("a%b_c\\%")).toBe("a\\%b\\_c\\\\\\%");
  });

  it("長さの上限は既定で 100 文字。ちょうどは残り、超えた分は切る", () => {
    expect(toSearchTerm("a".repeat(100))).toBe("a".repeat(100));
    expect(toSearchTerm("a".repeat(101))).toBe("a".repeat(100));
    expect(toSearchTerm("abcdef", 3)).toBe("abc");
  });

  it("上限はエスケープする前の文字数で数える（\\ と % が途中で切れない）", () => {
    expect(toSearchTerm("%".repeat(101))).toBe("\\%".repeat(100));
  });

  it("切った結果の末尾の空白は除く。前の空白は上限に数えない", () => {
    expect(toSearchTerm("ab cd", 3)).toBe("ab");
    expect(toSearchTerm("   abc", 3)).toBe("abc");
  });
});

describe("toSearchTerms", () => {
  it("半角・全角の空白、タブ、改行で語に分ける", () => {
    expect(toSearchTerms("架空　太郎")).toEqual(["架空", "太郎"]);
    expect(toSearchTerms(" a \t b\nc ")).toEqual(["a", "b", "c"]);
  });

  it.each(["", "  \u3000 ", "\u0000\u007f", "\n\t"])("中身が無い入力 %j は空の配列", (raw) => {
    expect(toSearchTerms(raw)).toEqual([]);
  });

  it("語ごとに小文字にしてエスケープする", () => {
    expect(toSearchTerms("ＡＢ Cd% e_f\\")).toEqual(["ａｂ", "cd\\%", "e\\_f\\\\"]);
  });

  it("語の数は既定で 3 語まで", () => {
    expect(toSearchTerms("a b c")).toEqual(["a", "b", "c"]);
    expect(toSearchTerms("a b c d")).toEqual(["a", "b", "c"]);
    expect(toSearchTerms("a b c", 50, 1)).toEqual(["a"]);
  });

  it("長さの上限は全体で既定 50 文字", () => {
    expect(toSearchTerms("a".repeat(51))).toEqual(["a".repeat(50)]);
    expect(toSearchTerms(`${"a".repeat(49)} bc`)).toEqual(["a".repeat(49)]);
    expect(toSearchTerms(`${"a".repeat(48)} bc`)).toEqual(["a".repeat(48), "b"]);
  });
});
