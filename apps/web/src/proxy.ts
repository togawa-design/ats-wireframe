import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { SESSION_COOKIE_NAME } from "@/lib/auth-constants";
import { bodySizeAllowed, classifyMaintenanceRequest, requiresStaffLogin } from "@/lib/maintenance/routing";
import { maintenanceHtmlResponse, maintenanceJsonResponse } from "@/lib/maintenance/response";
import { getMaintenanceSnapshot, stateForScreens } from "@/lib/maintenance/state";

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

  // 画面と画面向けは、読めなければ直前に読めた値（一度も読めていなければ通常どおり）
  const state = stateForScreens(await getMaintenanceSnapshot());
  if (state?.enabled) {
    const route = classifyMaintenanceRequest({
      method: request.method,
      pathname,
      accept: request.headers.get("accept"),
      isServerAction: request.headers.has("next-action"),
    });
    if (route.type === "html") return maintenanceHtmlResponse(state, route.page, request.method);
    if (route.type === "json") return maintenanceJsonResponse(state, request.method);
    // static と pass は、下のログインの確認の対象外（/api と静的ファイル）なのでそのまま通す
    return NextResponse.next();
  }

  if (requiresStaffLogin(pathname) && !request.cookies.has(SESSION_COOKIE_NAME)) {
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", pathname);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}
