import { describe, expect, it } from "vitest";
import { CSV_BOM, csvHeaderLine, csvLines, toCsv } from "./csv";

describe("toCsv", () => {
  it("BOM付きでヘッダーとデータ行を出力する", () => {
    const csv = toCsv(
      [{ name: "山田太郎", age: 22 }],
      [
        { key: "name", label: "氏名" },
        { key: "age", label: "年齢" },
      ]
    );
    expect(csv).toBe("﻿氏名,年齢\r\n山田太郎,22");
  });

  it("カンマ・改行・ダブルクォートを含む値をクォートしてエスケープする", () => {
    const csv = toCsv(
      [{ note: 'a,b\n"c"' }],
      [{ key: "note", label: "メモ" }]
    );
    expect(csv).toBe('﻿メモ\r\n"a,b\n""c"""');
  });

  it("null/undefinedは空文字として扱う", () => {
    const csv = toCsv(
      [{ value: null }, { value: undefined }],
      [{ key: "value", label: "値" }]
    );
    expect(csv).toBe("﻿値\r\n\r\n");
  });

  it("行が0件でもヘッダーだけ出力する", () => {
    const csv = toCsv([], [{ key: "name", label: "氏名" }]);
    expect(csv).toBe("﻿氏名");
  });
});

describe("分けて書き出すための行の組み立て", () => {
  const headers = [
    { key: "name" as const, label: "氏名" },
    { key: "note" as const, label: "メモ,\"欄\"" },
  ];

  it("\\r だけ・\\r\\n を含む値は引用符で囲む", () => {
    expect(csvLines([{ name: "a\rb", note: "c\r\nd" }], headers)).toEqual(['"a\rb","c\r\nd"']);
  });

  it("見出しの行と、行ごとの文字列を、改行なしで返す。0件なら空", () => {
    expect(csvHeaderLine(headers)).toBe('氏名,"メモ,""欄"""');
    expect(csvLines([{ name: "架空", note: "" }], headers)).toEqual(["架空,"]);
    expect(csvLines([], headers)).toEqual([]);
  });

  it("BOM・見出し・塊ごとの行を \\r\\n でつなぐと、toCsv と同じになる", () => {
    const rows = [
      { name: "一", note: "x" },
      { name: "二", note: "y\rz" },
      { name: "三", note: "" },
    ];
    const chunked = [rows.slice(0, 2), rows.slice(2)].reduce(
      (csv, batch) => csv + "\r\n" + csvLines(batch, headers).join("\r\n"),
      CSV_BOM + csvHeaderLine(headers)
    );
    expect(chunked).toBe(toCsv(rows, headers));
  });
});

describe("toCsv の式として解釈される値", () => {
  it.each(["=1+1", "+1", "-1", "@SUM(A1)", "\tx", "\rx"])("%j は先頭に ' を付けて文字として扱う", (value) => {
    const csv = toCsv([{ v: value }], [{ key: "v", label: "値" }]);
    expect(csv.split("\r\n")[1].replace(/^"|"$/g, "").startsWith("'")).toBe(true);
  });

  it("ふつうの値は変えない", () => {
    expect(toCsv([{ v: "山田 a-b" }], [{ key: "v", label: "値" }]).split("\r\n")[1]).toBe("山田 a-b");
  });
});
