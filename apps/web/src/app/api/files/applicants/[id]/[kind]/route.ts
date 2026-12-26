import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { accessibleApplicantWhere } from "@/lib/applicant-access";
import { isUnder, objectPathFrom, readStoredFile } from "@/lib/firebase/storage";
import { recordAuditLog } from "@/lib/audit-log";
import { isUuid } from "@/lib/uuid";
import { privateFileResponse } from "@/lib/file-response";

/**
 * 応募者の書類（エントリーシート・証明写真）を返す(FR005)。
 * ファイルは非公開で保存しているので、ログインしていて、その応募者を見てよいスタッフにだけ渡す。
 * 見てよくない応募者は、存在を知らせないよう 404 にする。
 */
export async function GET(_request: Request, ctx: RouteContext<"/api/files/applicants/[id]/[kind]">) {
  const { id, kind } = await ctx.params;
  if ((kind !== "resume" && kind !== "photo") || !isUuid(id)) {
    return NextResponse.json({ error: "見つかりません" }, { status: 404 });
  }
  const staff = await getCurrentStaff();
  if (!staff) return NextResponse.json({ error: "ログインが必要です" }, { status: 401 });

  const applicant = await prisma.applicant.findFirst({
    where: { AND: [{ id }, accessibleApplicantWhere(staff)] },
    select: { resume_url: true, photo_url: true },
  });
  const stored = kind === "resume" ? applicant?.resume_url : applicant?.photo_url;
  const path = stored ? objectPathFrom(stored) : null;
  const file = path && isUnder(path, `applicants/${id}/`) ? await readStoredFile(path) : null;
  if (!file) return NextResponse.json({ error: "見つかりません" }, { status: 404 });

  // 書類を開いた・落とした記録（security.html の document_export）
  await recordAuditLog({
    staffId: staff.id,
    action: "document_export",
    targetType: "Applicant",
    targetId: id,
    afterValue: { kind },
  });

  return privateFileResponse(file.buffer, file.contentType);
}
