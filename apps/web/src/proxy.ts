import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { SESSION_COOKIE_NAME } from "@/lib/auth-constants";
import { bodySizeAllowed, classifyMaintenanceRequest, requiresStaffLogin } from "@/lib/maintenance/routing";
import { maintenanceActionResponse, maintenanceHtmlResponse, maintenanceJsonResponse } from "@/lib/maintenance/response";
import { getMaintenanceSnapshot, stateForScreens } from "@/lib/maintenance/state";
import { BYPASS_COOKIE, BYPASS_HEADER, findValidBypass, isBypassAllowedPath } from "@/lib/maintenance/bypass";

// Next.js 16: `middleware.ts`/`middleware()` は `proxy.ts`/`proxy()` に改名された。Node.js のランタイムで動く。
//
// 順番は「メンテナンスの判定 → ログインの確認」（ADR-0004 の 2 節）。
// - メンテナンスの判定は全パスに効かせる（matcher を付けない）。表にないパスは閉じる
// - ログインの確認は Cookie の有無を見るだけの軽い確認。範囲は以前の matcher と同じ（requiresStaffLogin）。
//   トークンの正式な検証と Staff の照合は各ページの getCurrentStaff() で行う
//   （Firebase Admin SDK での検証をリクエストのたびに二重で行わないため）
export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // 本文の大きさは、メンテナンスの判定より先に確かめる（大きな本文はファイルを受け付ける経路だけ）
  if (
    !bodySizeAllowed(
      pathname,
      request.headers.get("content-length"),
      (request.headers.get("transfer-encoding") ?? "").toLowerCase().includes("chunked")
    )
  ) {
    return NextResponse.json(
      { error: "送る内容が大きすぎます" },
      { status: 413, headers: { "Cache-Control": "no-store" } }
    );
  }

  // 通した印のヘッダーは、外から来たものを切・入にかかわらず常に消す（画面がこの印で目印を出すため）
  const requestHeaders = new Headers(request.headers);
  requestHeaders.delete(BYPASS_HEADER);
  const next = () => NextResponse.next({ request: { headers: requestHeaders } });

  // 画面と画面向けは、読めなければ直前に読めた値（一度も読めていなければ通常どおり）
  const state = stateForScreens(await getMaintenanceSnapshot());
  if (state?.enabled) {
    // 確認用の通し: Cookie の値のハッシュが状態の JSON にあり、期限内か（判定にヘッダーは使わない）
    const cookie = request.cookies.get(BYPASS_COOKIE)?.value;
    const bypass = cookie ? findValidBypass(state, cookie, new Date()) : null;
    if (bypass) requestHeaders.set(BYPASS_HEADER, bypass.id);

    const isServerAction = request.headers.has("next-action");
    const route = classifyMaintenanceRequest({
      method: request.method,
      pathname,
      accept: request.headers.get("accept"),
      isServerAction,
    });
    // static と pass は、下のログインの確認の対象外（/api・静的ファイル・通しの入口）なのでそのまま通す
    if (route.type === "static" || route.type === "pass") return next();
    // 通しを持つ人は、スタッフの画面と一部の API だけ通常どおり（下のログインの確認を受ける）
    if (!bypass || !isBypassAllowedPath(pathname)) {
      // JavaScript からの Server Action には、画面が見分けられる短い文で返す（JavaScript なしのフォームの送信は HTML のまま）
      if (isServerAction) return maintenanceActionResponse(state, request.method);
      if (route.type === "html") return maintenanceHtmlResponse(state, route.page, request.method);
      return maintenanceJsonResponse(state, request.method);
    }
  }

  if (requiresStaffLogin(pathname) && !request.cookies.has(SESSION_COOKIE_NAME)) {
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", pathname);
    return NextResponse.redirect(loginUrl);
  }

  return next();
}
