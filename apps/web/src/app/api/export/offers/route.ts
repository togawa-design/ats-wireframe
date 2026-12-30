import { NextResponse } from "next/server";
import { getCurrentStaff } from "@/lib/auth";
import { canExport, restrictedPositionType } from "@/lib/permissions";
import { logPermissionDenied } from "@/lib/security-log";
import { iterateOfferAndAcceptanceSelections, parseFromDate, parseToDate } from "@/lib/analytics";
import { csvStreamResponse } from "@/lib/csv-stream";
import { RATE_LIMIT_MESSAGE, RATE_RULES, withRateLimit } from "@/lib/rate-limit";
import { isCrossSiteRequest } from "@/lib/cross-site";

/** FR052: 内定者・承諾者一覧CSV。FR103: ?from=&to=(YYYY-MM-DD)で集計期間を指定できる。 */
export async function GET(request: Request) {
  const staff = await getCurrentStaff();
  // 書き出しは管理者・採用担当だけ（閲覧のみ・面接官は不可）
  if (!staff || !canExport(staff)) {
    if (staff) await logPermissionDenied({ staffId: staff.id, permission: "export", targetType: "/api/export/offers" });
    return NextResponse.json({ error: "この操作を行う権限がありません" }, { status: 403 });
  }

  // 別のサイトからの移動では書き出さない（回数の枠を減らされない・本人の名前で記録されない）
  if (isCrossSiteRequest(request)) {
    // ログイン中の担当者のブラウザを使った不正な要求の兆しなので、記録する（監視で受ける）
    await logPermissionDenied({ staffId: staff.id, permission: "export", reason: "cross_site", targetType: "/api/export/offers" });
    return NextResponse.json({ error: "この画面から書き出してください" }, { status: 403 });
  }
  // 回数の制限（1 時間に 10 回）を確かめ、書き出す前に監査ログを書く
  const started = await withRateLimit(staff, RATE_RULES.export, async () => null, () => ({ targetType: "offers" }));
  if (!started.ok) return NextResponse.json({ error: RATE_LIMIT_MESSAGE.export }, { status: 429 });

  const { searchParams } = new URL(request.url);
  // 1,000 件ずつ読んで書き出す（全件を一度にメモリへ載せない）
  return csvStreamResponse({
    batches: iterateOfferAndAcceptanceSelections({
      positionType: restrictedPositionType(staff),
      from: parseFromDate(searchParams.get("from") ?? undefined),
      to: parseToDate(searchParams.get("to") ?? undefined),
    }),
    headers: [
      { key: "last_name", label: "姓" },
      { key: "first_name", label: "名" },
      { key: "email", label: "メールアドレス" },
      { key: "school", label: "学校" },
      { key: "stage", label: "ステージ" },
      { key: "assignee", label: "担当者" },
    ],
    toRow: toOfferRow,
    filename: `offers_${Date.now()}.csv`,
    staffId: staff.id,
    targetType: "offers",
    failureMessage: "内定者・承諾者の CSV の書き出しが途中で失敗しました",
  });
}

/** 書き出しに使う項目だけ */
type OfferSelection = {
  applicant: { last_name: string; first_name: string; email: string; school: { name: string } | null };
  current_stage: { name: string };
  assignee: { name: string } | null;
};

function toOfferRow(selection: OfferSelection) {
  return {
    last_name: selection.applicant.last_name,
    first_name: selection.applicant.first_name,
    email: selection.applicant.email,
    school: selection.applicant.school?.name ?? "",
    stage: selection.current_stage.name,
    assignee: selection.assignee?.name ?? "",
  };
}
