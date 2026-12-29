import { isUuid } from "@/lib/uuid";

/** 一覧の 1 ページの件数（全社の性能の決まり: 既定 50 件）。 */
export const PAGE_SIZE = 50;

type RawSearchParams = Record<string, string | string[] | undefined>;

/** ?cursor= の値（前のページの最後の行の id）。UUID でなければ無視する。 */
export function parseCursor(searchParams: RawSearchParams): string | undefined {
  const value = searchParams.cursor;
  const raw = Array.isArray(value) ? value[0] : value;
  return raw && isUuid(raw) ? raw : undefined;
}

/**
 * PAGE_SIZE + 1 件取った結果を、表示する分と「次があるか」に分ける。
 * 次のページは、表示した最後の行の id を cursor にして開く。
 */
export function splitPage<T extends { id: string }>(rows: T[]): { items: T[]; nextCursor: string | null } {
  if (rows.length <= PAGE_SIZE) return { items: rows, nextCursor: null };
  const items = rows.slice(0, PAGE_SIZE);
  return { items, nextCursor: items[items.length - 1].id };
}

/** Prisma の findMany に渡す、カーソルでのページ送りの指定。 */
export function cursorArgs(cursor: string | undefined) {
  return {
    take: PAGE_SIZE + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  };
}

/** 今の検索条件を残したまま、cursor だけを差し替えた URL を作る（null なら cursor を外す）。 */
export function pageHref(pathname: string, searchParams: RawSearchParams, cursor: string | null): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(searchParams)) {
    if (key === "cursor" || value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) params.append(key, v);
  }
  if (cursor) params.set("cursor", cursor);
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}
