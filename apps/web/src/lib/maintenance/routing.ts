/**
 * メンテナンス中の振り分け（ADR-0004 の 2 節の表）。**表にないパスはすべて閉じる。**
 * 素通しの経路は、前方一致で広がらないように、決まった形とメソッドとだけ一致させる。
 * proxy から使うので、サーバー専用の部品や DB に頼らない。
 */
import { OUTBOUND_LINE_IMAGE_NAME } from "@/lib/line-image-name";
import type { MaintenancePageKind } from "./page";

export type MaintenanceRoute =
  /** 静的ファイル。そのまま通す */
  | { type: "static" }
  /** 中の Route Handler が状態を読んで動きを決める（状態の入口・送信画像・Webhook・ジョブ・ログアウト） */
  | { type: "pass" }
  /** 503 の HTML */
  | { type: "html"; page: MaintenancePageKind }
  /** 503 の JSON `{ error, code: "maintenance" }` */
  | { type: "json" };

/** public/ の下で、メンテナンス中も配るファイル（名前を列挙する） */
const PUBLIC_FILES = new Set(["/favicon.ico"]);

/**
 * 中の Route Handler に任せる経路。パスは完全一致、メソッドも固定。
 * ワーカーと掃除役は、中で状態を読み、DB に触れず 200 を返す（ADR-0004 の 5 節。OIDC の確認は中で行う）。
 * LINE の Webhook は、中で署名を確かめてから状態を読み、入なら専用のバケットにためて 200、不明なら 503（4 節）
 */
const PASS_ROUTES: Record<string, readonly string[]> = {
  "/api/maintenance": ["GET", "HEAD"],
  "/api/auth/session": ["DELETE"],
  "/api/jobs/worker": ["POST"],
  "/api/jobs/sweep": ["POST"],
  "/api/webhooks/line": ["POST"],
  // 確認用の通しの入口（ページではなく Route Handler。ほかの画面の Server Action をここから呼ばせない）
  "/maintenance/bypass": ["GET", "POST"],
};

const LINE_IMAGE_PREFIX = "/api/line-images/";

export type RouteRequest = {
  method: string;
  /** エンコードされたままのパス（URL の pathname）。デコードしない: 素通しの形と一致しないものは閉じる側に倒れる */
  pathname: string;
  accept: string | null;
  /** Server Action の呼び出し（`next-action` ヘッダーがある） */
  isServerAction: boolean;
};

function isPass(req: RouteRequest): boolean {
  const methods = PASS_ROUTES[req.pathname];
  if (methods) return methods.includes(req.method);
  if (req.pathname.startsWith(LINE_IMAGE_PREFIX) && (req.method === "GET" || req.method === "HEAD")) {
    return OUTBOUND_LINE_IMAGE_NAME.test(req.pathname.slice(LINE_IMAGE_PREFIX.length));
  }
  return false;
}

/** QR コードの転送先 `/api/qr/<id>`（画像の `/api/qr/<id>/image` は含めない） */
function isQrRedirect(pathname: string): boolean {
  return /^\/api\/qr\/[^/]+$/.test(pathname);
}

function isApplicantApi(pathname: string): boolean {
  return (
    pathname.startsWith("/api/mypage/") ||
    pathname.startsWith("/api/survey/") ||
    pathname === "/api/line/register"
  );
}

function wantsHtml(accept: string | null): boolean {
  return !!accept && accept.toLowerCase().includes("text/html");
}

/** メンテナンス中（確認用の通しなし）の振り分け */
export function classifyMaintenanceRequest(req: RouteRequest): MaintenanceRoute {
  const { method, pathname } = req;

  if ((method === "GET" || method === "HEAD") && (pathname.startsWith("/_next/static/") || PUBLIC_FILES.has(pathname))) {
    return { type: "static" };
  }

  // 素通しの経路に Server Action の呼び出しを混ぜさせない
  if (isPass(req)) return req.isServerAction ? { type: "json" } : { type: "pass" };

  if (pathname === "/line" || pathname.startsWith("/line/")) return { type: "html", page: "applicant-line" };
  if (isQrRedirect(pathname)) return { type: "html", page: "applicant-qr" };
  if (isApplicantApi(pathname)) return { type: "json" };

  if (pathname === "/api" || pathname.startsWith("/api/")) {
    // 画面の移動（CSV の書き出しのフォームなど）には HTML、ほかは JSON
    if (!req.isServerAction && wantsHtml(req.accept)) return { type: "html", page: "staff-not-executed" };
    return { type: "json" };
  }

  // 画面への送信（JavaScript なしの Server Action のフォームを含む）は「実行されていません」の画面。
  // 「もう一度読み込む」で同じ送信を繰り返させないため
  if (method !== "GET" && method !== "HEAD") return { type: "html", page: "staff-not-executed" };

  // スタッフの画面、/login、そのほか
  return { type: "html", page: "staff" };
}

/**
 * 切のときにスタッフのログインの Cookie を確かめる範囲。以前の matcher と同じ範囲をコードで保つ
 * （`/line` と `/line/...` は応募者向けで対象外、`/line-send` はスタッフ用なので対象）。
 * 確認用の通しの入口 `/maintenance/bypass` は、ログインの前に使うので対象外（完全一致）。
 */
const LOGIN_EXCLUDED = /^\/(?:login|line(?:\/|$)|api|_next\/static|_next\/image|favicon.ico|maintenance\/bypass$)/;

export function requiresStaffLogin(pathname: string): boolean {
  return !LOGIN_EXCLUDED.test(pathname);
}

/** 大きな本文（ファイル）を受け付ける経路。ここ以外は以前の Server Action の既定と同じ 1 MB まで */
const LARGE_BODY_PATHS = [
  /^\/applicants\/[^/]+$/, // 書類（5 MB）と LINE の画像（10 MB）の Server Action
  /^\/masters\/rich-menus\/[^/]+$/, // リッチメニューの画像
  /^\/masters\/media\/[^/]+\/import$/, // 媒体の CSV
  /^\/api\/mypage\/documents$/, // 応募者の書類（5 MB）
];
export const SMALL_BODY_LIMIT_BYTES = 1024 * 1024;
/** next.config.ts の serverActions.bodySizeLimit・proxyClientMaxBodySize と同じ値 */
export const LARGE_BODY_LIMIT_BYTES = 12 * 1024 * 1024;

/**
 * 本文の大きさを先に確かめる。認証のない入口に大きな本文を送られて、proxy の複製や Server Action の読み込みで
 * メモリを使われないようにする。長さの分からない本文（chunked）は、大きな本文を受け付ける経路だけに許す。
 */
export function bodySizeAllowed(pathname: string, contentLength: string | null, chunked: boolean): boolean {
  const large = LARGE_BODY_PATHS.some((r) => r.test(pathname));
  if (contentLength === null || contentLength === "") return large || !chunked;
  const n = Number(contentLength);
  if (!Number.isFinite(n) || n < 0) return false;
  return n <= (large ? LARGE_BODY_LIMIT_BYTES : SMALL_BODY_LIMIT_BYTES);
}
