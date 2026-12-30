import { handleExportPost } from "@/lib/export/handle-export";

/** FR052: 内定者・承諾者一覧CSV。FR103: 集計期間（from・to、YYYY-MM-DD）を指定できる。5 万件を超えるときは裏で作る（ADR-0003）。 */
export async function POST(request: Request) {
  return handleExportPost(request, "offers");
}
