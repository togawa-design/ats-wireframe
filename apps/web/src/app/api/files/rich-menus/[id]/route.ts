import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { isUnder, objectPathFrom, readStoredFile } from "@/lib/firebase/storage";
import { privateFileResponse } from "@/lib/file-response";
import { isUuid } from "@/lib/uuid";

/** リッチメニューの画像を返す(FR034、管理画面のプレビュー用)。ログインしたスタッフにだけ渡す。 */
export async function GET(_request: Request, ctx: RouteContext<"/api/files/rich-menus/[id]">) {
  const { id } = await ctx.params;
  if (!isUuid(id)) return NextResponse.json({ error: "見つかりません" }, { status: 404 });
  const staff = await getCurrentStaff();
  if (!staff) return NextResponse.json({ error: "ログインが必要です" }, { status: 401 });

  const richMenu = await prisma.richMenu.findUnique({ where: { id }, select: { image_url: true } });
  const path = richMenu?.image_url ? objectPathFrom(richMenu.image_url) : null;
  const file = path && isUnder(path, `rich-menus/${id}/`) ? await readStoredFile(path) : null;
  if (!file) return NextResponse.json({ error: "見つかりません" }, { status: 404 });

  return privateFileResponse(file.buffer, file.contentType);
}
