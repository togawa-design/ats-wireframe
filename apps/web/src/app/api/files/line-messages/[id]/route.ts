import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { accessibleApplicantWhere } from "@/lib/applicant-access";
import { objectPathFrom, readStoredFile } from "@/lib/firebase/storage";
import { privateFileResponse } from "@/lib/file-response";

/**
 * LINE のチャットの画像を返す(FR032)。応募者から届いた画像は非公開で保存しているので、
 * ログインしていて、その応募者を見てよいスタッフにだけ渡す。見てよくなければ 404。
 */
export async function GET(_request: Request, ctx: RouteContext<"/api/files/line-messages/[id]">) {
  const { id } = await ctx.params;
  const staff = await getCurrentStaff();
  if (!staff) return NextResponse.json({ error: "ログインが必要です" }, { status: 401 });

  const message = await prisma.lineMessage.findFirst({
    where: { id, message_type: "image", applicant: accessibleApplicantWhere(staff) },
    select: { file_url: true },
  });
  const path = message?.file_url ? objectPathFrom(message.file_url) : null;
  const file = path ? await readStoredFile(path) : null;
  if (!file) return NextResponse.json({ error: "見つかりません" }, { status: 404 });

  return privateFileResponse(file.buffer, file.contentType);
}
