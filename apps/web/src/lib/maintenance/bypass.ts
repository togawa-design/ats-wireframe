/**
 * 確認用の通し（ADR-0004 の 3 節）。メンテナンス中に、指名した人だけがスタッフの画面を開いて確かめるためのもの。
 *
 * - 人ごとに発行する使い捨ての長い乱数（256 bit）。状態の JSON にはハッシュ（SHA-256）と発行 ID と期限だけを置く
 * - 通る人は HttpOnly の Cookie で値を持ち、proxy が毎回ハッシュを状態の JSON と照らす（DB も Auth も呼ばない）
 * - 通せるのはスタッフの画面と、その画面が使う一部の API だけ。応募者の入口・Webhook・ジョブは閉じたまま
 * - 通っても、通常のログインと権限の確認を受ける
 *
 * proxy・Route Handler・切り替えのコマンドから使うので、サーバー専用の部品や DB に頼らない。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { MaintenanceBypass, MaintenanceState } from "./state-schema";

/** 通しの値を持つ Cookie。`__Host-` で、ほかのドメイン・パスから上書きされないようにする */
export const BYPASS_COOKIE = "__Host-ats_maintenance_bypass";
/**
 * 通した印として proxy がリクエストに付けるヘッダー（値は発行 ID）。画面はこの印で確認用の目印を出す。
 * 外から来た同じ名前のヘッダーは、proxy が常に消す。通すかどうかの判定にはこのヘッダーを使わない
 */
export const BYPASS_HEADER = "x-ats-maintenance-bypass";
/**
 * 通しの Cookie の属性。`__Host-` は Secure・Path=/ が必須で、消すときも同じ属性で期限切れを置かないと
 * ブラウザに無視される（Next の cookies.delete() は Secure を付けない）
 */
export const BYPASS_COOKIE_OPTIONS = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;

/** 通しの Cookie を消す指示の引数（`cookies.set(...)` に渡す） */
export function clearedBypassCookie() {
  return { name: BYPASS_COOKIE, value: "", ...BYPASS_COOKIE_OPTIONS, expires: new Date(0) };
}

/** 通しの有効期間 */
export const BYPASS_TTL_MS = 4 * 60 * 60 * 1000;

/** 32 バイトの乱数を base64url にした形（43 文字） */
const BYPASS_VALUE = /^[A-Za-z0-9_-]{43}$/;

export function isBypassValueShape(value: string): boolean {
  return BYPASS_VALUE.test(value);
}

export function hashBypassValue(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export type IssuedBypass = { entry: MaintenanceBypass; value: string };

/** 通しを 1 つ作る。値は呼び出し側が端末に 1 回だけ出す。発行 ID に氏名を入れない */
export function generateBypass(now: Date): IssuedBypass {
  const value = randomBytes(32).toString("base64url");
  const id = randomBytes(4).toString("hex");
  return {
    value,
    entry: { id, hash: hashBypassValue(value), expiresAt: new Date(now.getTime() + BYPASS_TTL_MS).toISOString() },
  };
}

/**
 * 値に合う有効な通しの発行 ID を返す（なければ null）。メンテナンス中で、期限内のものだけ。
 * ハッシュは全件を定数時間で比べる（一致した位置で早く抜けない）
 */
export function findValidBypass(state: MaintenanceState, value: string, now: Date): MaintenanceBypass | null {
  if (!state.enabled || !isBypassValueShape(value)) return null;
  const hash = Buffer.from(hashBypassValue(value), "hex");
  let found: MaintenanceBypass | null = null;
  for (const b of state.bypass) {
    const candidate = Buffer.from(b.hash, "hex");
    const same = candidate.length === hash.length && timingSafeEqual(candidate, hash);
    if (same && Date.parse(b.expiresAt) > now.getTime() && !found) found = b;
  }
  return found;
}

/** 通しで開けるスタッフの画面（パスを列挙する。「ほかを除いた残り」にしない） */
const STAFF_SCREENS = [
  "/login",
  "/analytics",
  "/applicants",
  "/interviews",
  "/jobs",
  "/line-send",
  "/masters",
  "/selections",
  "/users",
];

/** 通しで開けるパスか（ADR-0004 の 2 節の表の「確認用の通しを持つリクエスト」の行） */
export function isBypassAllowedPath(pathname: string): boolean {
  if (pathname === "/") return true;
  if (STAFF_SCREENS.some((s) => pathname === s || pathname.startsWith(`${s}/`))) return true;
  if (pathname === "/api/auth/session") return true;
  if (pathname.startsWith("/api/files/") || pathname.startsWith("/api/export/")) return true;
  return /^\/api\/qr\/[^/]+\/image$/.test(pathname);
}
