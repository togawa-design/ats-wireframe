import { handleExportPost } from "@/lib/export/handle-export";

/** FR053: 全データエクスポート(応募者一覧CSV)。5 万件を超えるときは裏で作る（ADR-0003）。 */
export async function POST(request: Request) {
  return handleExportPost(request, "applicants");
}
