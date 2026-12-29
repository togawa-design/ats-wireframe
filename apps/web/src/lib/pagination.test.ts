import { describe, expect, it } from "vitest";
import { PAGE_SIZE, cursorArgs, pageHref, parseCursor, splitPage } from "./pagination";

const ID = "22222222-2222-4222-8222-222222222221";
const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `row-${i}` }));

describe("PAGE_SIZE", () => {
  it("全社の性能の決まりどおり 50 件", () => {
    expect(PAGE_SIZE).toBe(50);
  });
});

describe("parseCursor", () => {
  it("UUID なら受け付ける（配列は先頭を使う）", () => {
    expect(parseCursor({ cursor: ID })).toBe(ID);
    expect(parseCursor({ cursor: [ID, "x"] })).toBe(ID);
  });

  it("無い・空・UUID でない値は無視する", () => {
    expect(parseCursor({})).toBeUndefined();
    expect(parseCursor({ cursor: "" })).toBeUndefined();
    expect(parseCursor({ cursor: [] })).toBeUndefined();
    expect(parseCursor({ cursor: "abc" })).toBeUndefined();
    expect(parseCursor({ cursor: `${ID}' OR 1=1` })).toBeUndefined();
    expect(parseCursor({ cursor: ["x", ID] })).toBeUndefined();
  });
});

describe("splitPage", () => {
  it("0 件は次が無い", () => {
    expect(splitPage([])).toEqual({ items: [], nextCursor: null });
  });

  it("ちょうど 50 件なら次が無い", () => {
    const result = splitPage(rows(50));
    expect(result.items).toHaveLength(50);
    expect(result.nextCursor).toBeNull();
  });

  it("51 件なら 50 件を出し、表示した最後の行を次の cursor にする", () => {
    const result = splitPage(rows(51));
    expect(result.items).toHaveLength(50);
    expect(result.items.at(-1)).toEqual({ id: "row-49" });
    expect(result.nextCursor).toBe("row-49");
  });
});

describe("cursorArgs", () => {
  it("cursor が無ければ 51 件を取るだけ", () => {
    expect(cursorArgs(undefined)).toEqual({ take: 51 });
  });

  it("cursor があれば、その行を飛ばして 51 件を取る", () => {
    expect(cursorArgs(ID)).toEqual({ take: 51, cursor: { id: ID }, skip: 1 });
  });
});

describe("pageHref", () => {
  const parse = (href: string) => new URL(href, "http://localhost");

  it("他の条件を残して cursor だけを差し替える", () => {
    const url = parse(pageHref("/applicants", { q: "山田 太郎&x=1", stage_id: "s1", cursor: "old" }, ID));
    expect(url.pathname).toBe("/applicants");
    expect(url.searchParams.get("q")).toBe("山田 太郎&x=1");
    expect(url.searchParams.get("stage_id")).toBe("s1");
    expect(url.searchParams.getAll("cursor")).toEqual([ID]);
    expect(url.searchParams.has("x")).toBe(false);
  });

  it("同じ名前の条件（配列）はすべて残し、undefined は出さない", () => {
    const url = parse(pageHref("/applicants", { tag_ids: ["t1", "t2"], q: undefined }, ID));
    expect(url.searchParams.getAll("tag_ids")).toEqual(["t1", "t2"]);
    expect(url.searchParams.has("q")).toBe(false);
  });

  it("cursor が null なら外す（最初へ）。条件が無ければパスだけ", () => {
    expect(pageHref("/applicants", { q: "a", cursor: ID }, null)).toBe("/applicants?q=a");
    expect(pageHref("/applicants", { cursor: ID }, null)).toBe("/applicants");
    expect(pageHref("/interviews", {}, null)).toBe("/interviews");
  });
});
