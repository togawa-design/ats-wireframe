import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { accessibleApplicantWhere } from "@/lib/applicant-access";
import {
  isUnder,
  objectPathFrom,
  OUTBOUND_LINE_IMAGE_PREFIX,
  readStoredFile,
} from "@/lib/firebase/storage";
import { isUuid } from "@/lib/uuid";
import { privateFileResponse } from "@/lib/file-response";

/**
 * LINE のチャットの画像を返す(FR032)。応募者から届いた画像は非公開で保存しているので、
 * ログインしていて、その応募者を見てよいスタッフにだけ渡す。見てよくなければ 404。
 */
export async function GET(_request: Request, ctx: RouteContext<"/api/files/line-messages/[id]">) {
  const { id } = await ctx.params;
  if (!isUuid(id)) return NextResponse.json({ error: "見つかりません" }, { status: 404 });
  const staff = await getCurrentStaff();
  if (!staff) return NextResponse.json({ error: "ログインが必要です" }, { status: 401 });

  const message = await prisma.lineMessage.findFirst({
    where: { id, message_type: "image", applicant: accessibleApplicantWhere(staff) },
    select: { file_url: true, applicant_id: true },
  });
  const file = message?.file_url ? await readMessageImage(message.file_url, message.applicant_id) : null;
  if (!file) return NextResponse.json({ error: "見つかりません" }, { status: 404 });

  return privateFileResponse(file.buffer, file.contentType);
}

/**
 * メッセージの画像を読む。届いた画像は line-messages/<応募者>/ の下、送った画像は
 * /api/line-images/<名前> の URL として入っている（line-outbound/ の下）。それ以外の場所は読まない。
 */
async function readMessageImage(stored: string, applicantId: string) {
  const outbound = stored.match(/\/api\/line-images\/([^/?#]+)$/);
  if (outbound) return readStoredFile(`${OUTBOUND_LINE_IMAGE_PREFIX}${outbound[1]}`);
  const path = objectPathFrom(stored);
  if (!path || !isUnder(path, `line-messages/${applicantId}/`)) return null;
  return readStoredFile(path);
}
