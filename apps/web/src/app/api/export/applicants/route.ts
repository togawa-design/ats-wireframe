import { NextResponse } from "next/server";
import { getCurrentStaff } from "@/lib/auth";
import { canExport, restrictedPositionType } from "@/lib/permissions";
import { logPermissionDenied } from "@/lib/security-log";
import { iterateApplicantsForExport } from "@/lib/analytics";
import { csvStreamResponse } from "@/lib/csv-stream";
import { RATE_LIMIT_MESSAGE, RATE_RULES, withRateLimit } from "@/lib/rate-limit";
import { isCrossSiteRequest } from "@/lib/cross-site";

const APPLICANT_TYPE_LABELS: Record<string, string> = {
  new_grad: "新卒",
  existing_grad: "既卒",
  second_grad: "第二新卒",
};
const HIRE_TYPE_LABELS: Record<string, string> = { new_grad: "新卒", mid_career: "中途" };

/** FR053: 全データエクスポート(応募者一覧CSV)。 */
export async function GET(request: Request) {
  const staff = await getCurrentStaff();
  // 書き出しは管理者・採用担当だけ（閲覧のみ・面接官は不可）
  if (!staff || !canExport(staff)) {
    if (staff) await logPermissionDenied({ staffId: staff.id, permission: "export", targetType: "/api/export/applicants" });
    return NextResponse.json({ error: "この操作を行う権限がありません" }, { status: 403 });
  }

  // 別のサイトからの移動では書き出さない（回数の枠を減らされない・本人の名前で記録されない）
  if (isCrossSiteRequest(request)) {
    // ログイン中の担当者のブラウザを使った不正な要求の兆しなので、記録する（監視で受ける）
    await logPermissionDenied({ staffId: staff.id, permission: "export", reason: "cross_site", targetType: "/api/export/applicants" });
    return NextResponse.json({ error: "この画面から書き出してください" }, { status: 403 });
  }
  // 回数の制限（1 時間に 10 回）を確かめ、書き出す前に監査ログを書く
  const started = await withRateLimit(staff, RATE_RULES.export, async () => null, () => ({ targetType: "applicants" }));
  if (!started.ok) return NextResponse.json({ error: RATE_LIMIT_MESSAGE.export }, { status: 429 });

  const headers: { key: keyof ExportRow; label: string }[] = [
    { key: "last_name", label: "姓" },
    { key: "first_name", label: "名" },
    { key: "email", label: "メールアドレス" },
    { key: "school", label: "学校" },
    { key: "applicant_type", label: "応募者区分" },
    { key: "hire_type", label: "新卒/中途" },
    { key: "current_stage", label: "現在のステージ" },
    { key: "created_at", label: "登録日時" },
  ];
  return csvStreamResponse({
    batches: iterateApplicantsForExport(restrictedPositionType(staff)),
    headers,
    toRow: toExportRow,
    filename: `applicants_${Date.now()}.csv`,
    staffId: staff.id,
    targetType: "applicants",
    failureMessage: "応募者の CSV の書き出しが途中で失敗しました",
  });
}

/** 書き出しに使う項目だけ（取得の形が増えても、この関数は変えなくて済むように） */
type ExportApplicant = {
  last_name: string;
  first_name: string;
  email: string;
  applicant_type: string;
  hire_type: string;
  created_at: Date;
  school: { name: string } | null;
  selection: { current_stage: { name: string } } | null;
};
type ExportRow = {
  last_name: string;
  first_name: string;
  email: string;
  school: string;
  applicant_type: string;
  hire_type: string;
  current_stage: string;
  created_at: string;
};

function toExportRow(applicant: ExportApplicant): ExportRow {
  return {
    last_name: applicant.last_name,
    first_name: applicant.first_name,
    email: applicant.email,
    school: applicant.school?.name ?? "",
    applicant_type: APPLICANT_TYPE_LABELS[applicant.applicant_type] ?? applicant.applicant_type,
    hire_type: HIRE_TYPE_LABELS[applicant.hire_type] ?? applicant.hire_type,
    current_stage: applicant.selection?.current_stage.name ?? "",
    created_at: applicant.created_at.toISOString(),
  };
}
