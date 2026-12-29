import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { verifySessionCookie, SESSION_COOKIE_NAME } from "@/lib/firebase/admin";
import { prisma } from "@/lib/prisma";
import { logAuthFailed } from "@/lib/security-log";

/**
 * 現在のセッションCookieから Staff を取得する。未ログイン/無効なら null。
 * Cookie はあるのに無効（期限切れ・改ざん・登録解除・停止）のときは auth.failed を記録する（監視ルール §3.2）。
 * レイアウトとページで何度も呼ばれるため、React の cache で 1 リクエスト 1 回にまとめる
 * （同じ失敗が 1 リクエストで何行も記録されないようにする）。
 */
export const getCurrentStaff = cache(async () => {
  const cookieStore = await cookies();
  const sessionCookie = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  if (!sessionCookie) return null;

  let email: string | undefined;
  try {
    const decoded = await verifySessionCookie(sessionCookie);
    email = decoded.email;
  } catch {
    await logAuthFailed({ reason: "session_invalid", targetType: "staff_session" });
    return null;
  }
  if (!email) {
    await logAuthFailed({ reason: "email_missing", targetType: "staff_session" });
    return null;
  }

  const staff = await prisma.staff.findUnique({ where: { email } });
  if (!staff) {
    await logAuthFailed({ reason: "not_registered", targetType: "staff_session" });
    return null;
  }
  if (!staff.is_active) {
    await logAuthFailed({ reason: "inactive", staffId: staff.id, targetType: "staff_session" });
    return null;
  }
  return staff;
});

/**
 * スタッフ用のページの先頭で呼ぶ。ログインしていなければ /login へ移す。
 * レイアウトでも確かめているが、Next.js はレイアウトとページを並行して描画するため、
 * レイアウトの redirect だけではページの中身が応答に載ることがある。各ページでも必ず確かめる。
 */
export async function requireStaff() {
  const staff = await getCurrentStaff();
  if (!staff) redirect("/login");
  return staff;
}
