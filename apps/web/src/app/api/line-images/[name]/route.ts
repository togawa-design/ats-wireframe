import { NextResponse } from "next/server";
import {
  OUTBOUND_LINE_IMAGE_NAME,
  OUTBOUND_LINE_IMAGE_PREFIX,
  readStoredFile,
} from "@/lib/firebase/storage";

/**
 * 応募者へ送った LINE の画像を返す(FR032)。LINE のサーバーが取りに来るので認証はしない。
 * 推測できないファイル名（uuid）を知っている人だけが開ける。送る画像以外（書類・届いた画像）は
 * 別の保存先にあり、ここからは読めない。
 */
export async function GET(_request: Request, ctx: RouteContext<"/api/line-images/[name]">) {
  const { name } = await ctx.params;
  if (!OUTBOUND_LINE_IMAGE_NAME.test(name)) {
    return NextResponse.json({ error: "見つかりません" }, { status: 404 });
  }
  const file = await readStoredFile(`${OUTBOUND_LINE_IMAGE_PREFIX}${name}`);
  if (!file) return NextResponse.json({ error: "見つかりません" }, { status: 404 });

  // 種類は保存時の値ではなく拡張子で決める（画像としてしか返さない）
  return new Response(new Uint8Array(file.buffer), {
    status: 200,
    headers: {
      "Content-Type": name.endsWith(".png") ? "image/png" : "image/jpeg",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    },
  });
}
