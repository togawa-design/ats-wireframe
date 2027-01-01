import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@/generated/prisma/client";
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

  const body: unknown = await request.json().catch(() => null);
  const token =
    body && typeof body === "object" && "token" in body && typeof body.token === "string"
      ? body.token
      : "";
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
  const target = await prisma.applicant.findUnique({
    where: { id: registrationToken.applicant_id },
    select: { line_user_id: true },
  });
  // 連携済みの応募者を、別の LINE アカウントで付け替えさせない（付け替えはスタッフが連携を解除してから）
  if (target?.line_user_id && target.line_user_id !== lineUserId) {
    return NextResponse.json(
      { error: "この応募者は既に別のLINEアカウントと連携しています" },
      { status: 409 }
    );
  }

  // トークンを使用済みにできた（未使用・期限内だった）ときだけ紐付ける。同時に 2 回送られても 1 回しか通らない
  const now = new Date();
  let linked: boolean;
  try {
    linked = await prisma.$transaction(async (tx) => {
      const consumed = await tx.lineRegistrationToken.updateMany({
        where: { token, used_at: null, expires_at: { gt: now } },
        data: { used_at: now },
      });
      if (consumed.count !== 1) return false;
      // 同じ応募者のほかの未使用トークンも失効させる
      await tx.lineRegistrationToken.updateMany({
        where: { applicant_id: registrationToken.applicant_id, used_at: null },
        data: { used_at: now },
      });
      // 同じ LINE アカウントでの登録し直しでは、紐付けた時刻を変えない（メンテナンス中にためた受信の取り込みは、
      // この時刻より前のイベントを記録しないため。ADR-0004 の 4 節「実装で決めたこと（PR 5）」14）
      const relink = target?.line_user_id === lineUserId;
      await tx.applicant.update({
        where: { id: registrationToken.applicant_id },
        data: relink ? { line_user_id: lineUserId } : { line_user_id: lineUserId, line_linked_at: now },
      });
      return true;
    });
  } catch (e) {
    // 判定の後に、同じ LINE アカウントが別の応募者に紐付けられた（同時に送られた）とき。トークンは巻き戻る
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      return NextResponse.json(
        { error: "このLINEアカウントは既に別の応募者に紐付けられています" },
        { status: 409 }
      );
    }
    throw e;
  }
  if (!linked) {
    return NextResponse.json({ error: "このリンクは既に使用されています" }, { status: 409 });
  }

  return NextResponse.json({ ok: true });
}
