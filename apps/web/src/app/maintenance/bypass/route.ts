import { NextResponse } from "next/server";
import {
  BYPASS_COOKIE,
  BYPASS_COOKIE_OPTIONS,
  clearedBypassCookie,
  findValidBypass,
} from "@/lib/maintenance/bypass";
import { renderBypassPage } from "@/lib/maintenance/page";
import {
  getMaintenanceSnapshot,
  stateForScreens,
} from "@/lib/maintenance/state";
import { logAuthFailed, logSecurityEvent } from "@/lib/security-log";

/**
 * 確認用の通しの入口（ADR-0004 の 3 節）。認証なし。ページではなく Route Handler にする
 * （ページにすると、ほかの画面の Server Action をこの入口から呼べるおそれがあるため）。
 *
 * - GET: メンテナンス中なら値を貼り付ける画面。そうでなければトップへ
 * - POST: Origin が公開のオリジン（PUBLIC_APP_ORIGIN）と完全に一致することを確かめ、値のハッシュを照らして
 *   `__Host-` の Cookie を置く。`action=stop` なら Cookie を消す（確認用の表示をやめる）
 */
export const dynamic = "force-dynamic";

/** 受け付ける本文の上限（値は 43 文字。フォームの分を足しても十分） */
const MAX_BODY_BYTES = 4096;

const NO_STORE = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };

function htmlResponse(html: string, status: number): NextResponse {
  return new NextResponse(html, {
    status,
    headers: { ...NO_STORE, "Content-Type": "text/html; charset=utf-8" },
  });
}

function configuredOrigin(): string | null {
  return process.env.PUBLIC_APP_ORIGIN?.trim().replace(/\/+$/, "") || null;
}

/** 戻り先は公開のオリジンのトップ（リクエストの Host からは作らない） */
function redirectHome(origin: string): NextResponse {
  return NextResponse.redirect(new URL("/", origin), {
    status: 303,
    headers: NO_STORE,
  });
}

export async function GET() {
  const state = stateForScreens(await getMaintenanceSnapshot());
  const origin = configuredOrigin();
  if (!state?.enabled) {
    return origin
      ? redirectHome(origin)
      : new NextResponse(null, { status: 404, headers: NO_STORE });
  }
  return htmlResponse(renderBypassPage({}), 200);
}

export async function POST(request: Request) {
  const origin = configuredOrigin();
  // Origin は完全一致。どちらかが無ければ拒否する
  if (!origin || request.headers.get("origin") !== origin) {
    // メンテナンス中だけ記録する（ふだんの認証のない POST で、失敗の記録と通知をいくらでも出させない）
    if (stateForScreens(await getMaintenanceSnapshot())?.enabled) {
      await logAuthFailed({
        reason: "origin_mismatch",
        targetType: "maintenance_bypass",
      });
    }
    return htmlResponse(renderBypassPage({ error: "origin" }), 403);
  }

  const length = Number(request.headers.get("content-length"));
  if (!Number.isFinite(length) || length <= 0 || length > MAX_BODY_BYTES) {
    return htmlResponse(renderBypassPage({ error: "too_large" }), 413);
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES)
    return htmlResponse(renderBypassPage({ error: "too_large" }), 413);
  const form = new URLSearchParams(text);

  if (form.get("action") === "stop") {
    const res = redirectHome(origin);
    res.cookies.set(clearedBypassCookie());
    return res;
  }

  const state = stateForScreens(await getMaintenanceSnapshot());
  if (!state?.enabled) return redirectHome(origin);

  const now = new Date();
  const value = (form.get("key") ?? "").trim();
  const bypass = findValidBypass(state, value, now);
  if (!bypass) {
    // 値そのものは出さない
    await logAuthFailed({
      reason: "invalid_bypass",
      targetType: "maintenance_bypass",
    });
    return htmlResponse(renderBypassPage({ error: "invalid" }), 403);
  }

  const res = redirectHome(origin);
  res.cookies.set(BYPASS_COOKIE, value, {
    ...BYPASS_COOKIE_OPTIONS,
    expires: new Date(bypass.expiresAt),
  });
  // 発行 ID だけを出す（値は出さない）
  await logSecurityEvent({
    event: "maintenance.bypass_used",
    result: "success",
    message: "確認用の通しで入りました",
    targetType: "maintenance_bypass",
    targetId: bypass.id,
  });
  return res;
}
