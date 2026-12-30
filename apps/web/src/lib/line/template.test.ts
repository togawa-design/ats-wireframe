import { describe, expect, it } from "vitest";
import { fillTemplate, hasPlaceholders } from "./template";

describe("差し込み", () => {
  it.each([
    ["{{last_name}} さん", true],
    ["{{first_name}}", true],
    ["お知らせ", false],
    ["{{name}}・{last_name}", false],
  ])("%j の差し込みの有無は %s", (text, expected) => {
    expect(hasPlaceholders(text)).toBe(expected);
  });

  it("同じ変数は全部置き換える", () => {
    expect(fillTemplate("{{last_name}}{{first_name}}・{{last_name}}", { last_name: "架空", first_name: "太郎" })).toBe("架空太郎・架空");
  });

  // 既知の不具合（変更前の actions.ts から同じ）: replaceAll の置き換えの文字列で $& などが解釈される。
  it("氏名の中の $ の並びは、そのまま差し込む", () => {
    expect(fillTemplate("{{last_name}}", { last_name: "架空$&", first_name: "" })).toBe("架空$&");
  });
});
