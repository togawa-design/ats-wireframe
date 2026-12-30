import "server-only";
import { prisma } from "@/lib/prisma";

/**
 * 書き出しのファイルを作り始めた後に、応募者の削除があったか（ADR-0003）。
 * あれば、そのファイルは消した人を含みうるので渡さない。削除のときの後片付け（purgeExportFiles）が
 * 失敗しても、作成中の判定が競合で漏れても、ここで止める（掃除役に頼らない）。
 */
export async function exportInvalidatedByDeletion(startedAt: Date | null): Promise<boolean> {
  if (!startedAt) return true;
  const found = await prisma.auditLog.findFirst({
    where: { action: "delete_applicant", created_at: { gte: startedAt } },
    select: { id: true },
  });
  return found !== null;
}
