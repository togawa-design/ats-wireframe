import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { verifyLiffIdToken } from "@/lib/line/verify-id-token";
import { logAuthFailed } from "@/lib/security-log";

/**
 * LIFF登録ページから呼ばれる、応募者とLINE UserIdの紐付けエンドポイント(FR030)。
 * スタッフのログインは不要(応募者本人が自分のLINEアカウントを紐付けるための API)。
 * 紐付ける LINE UserId は、クライアントの申告を信用せず、Authorization: Bearer <LIFF ID Token>
 * を LINE で検証して得る（他人の UserId を紐付けられないように）。
 * 加えて、登録トークンの存在・有効期限・未使用を確かめる。
 */
export async function POST(request: Request) {
  const authHeader = request.headers.get("authorization") ?? "";
  const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
  if (!idToken) {
    await logAuthFailed({ reason: "missing_token", targetType: "line_register" });
    return NextResponse.json({ error: "LINEログインが必要です" }, { status: 401 });
  }

  const { token } = (await request.json().catch(() => ({}))) as { token?: string };
  if (!token) {
    return NextResponse.json({ error: "token is required" }, { status: 400 });
  }

  let lineUserId: string;
  try {
    lineUserId = await verifyLiffIdToken(idToken);
  } catch {
    await logAuthFailed({ reason: "invalid_liff_token", targetType: "line_register" });
    return NextResponse.json({ error: "LINEログインの確認に失敗しました" }, { status: 401 });
  }

  const registrationToken = await prisma.lineRegistrationToken.findUnique({
    where: { token },
  });
  if (!registrationToken) {
    return NextResponse.json({ error: "無効なリンクです" }, { status: 404 });
  }
  if (registrationToken.used_at) {
    return NextResponse.json({ error: "このリンクは既に使用されています" }, { status: 409 });
  }
  if (registrationToken.expires_at < new Date()) {
    return NextResponse.json({ error: "このリンクの有効期限が切れています" }, { status: 410 });
  }

  const existing = await prisma.applicant.findUnique({ where: { line_user_id: lineUserId } });
  if (existing && existing.id !== registrationToken.applicant_id) {
    return NextResponse.json(
      { error: "このLINEアカウントは既に別の応募者に紐付けられています" },
      { status: 409 }
    );
  }

  await prisma.$transaction([
    prisma.applicant.update({
      where: { id: registrationToken.applicant_id },
      data: { line_user_id: lineUserId, line_linked_at: new Date() },
    }),
    prisma.lineRegistrationToken.update({
      where: { token },
      data: { used_at: new Date() },
    }),
  ]);

  return NextResponse.json({ ok: true });
}
