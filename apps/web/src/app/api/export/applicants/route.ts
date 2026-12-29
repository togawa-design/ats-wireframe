import { NextResponse } from "next/server";
import { getCurrentStaff } from "@/lib/auth";
import { canExport, restrictedPositionType } from "@/lib/permissions";
import { logPermissionDenied, logSecurityEvent } from "@/lib/security-log";
import { iterateApplicantsForExport } from "@/lib/analytics";
import { CSV_BOM, csvHeaderLine, csvLines } from "@/lib/csv";
import { recordAuditLog } from "@/lib/audit-log";

const APPLICANT_TYPE_LABELS: Record<string, string> = {
  new_grad: "新卒",
  existing_grad: "既卒",
  second_grad: "第二新卒",
};
const HIRE_TYPE_LABELS: Record<string, string> = { new_grad: "新卒", mid_career: "中途" };

/** FR053: 全データエクスポート(応募者一覧CSV)。 */
export async function GET() {
  const staff = await getCurrentStaff();
  // 書き出しは管理者・採用担当だけ（閲覧のみ・面接官は不可）
  if (!staff || !canExport(staff)) {
    if (staff) await logPermissionDenied({ staffId: staff.id, permission: "export", targetType: "/api/export/applicants" });
    return NextResponse.json({ error: "この操作を行う権限がありません" }, { status: 403 });
  }

  await recordAuditLog({ staffId: staff.id, action: "export", targetType: "applicants" });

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
  const batches = iterateApplicantsForExport(restrictedPositionType(staff));
  const encoder = new TextEncoder();

  // 1,000 件ずつ読んで書き出す（全件を一度にメモリへ載せない）
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(CSV_BOM + csvHeaderLine(headers)));
    },
    async pull(controller) {
      try {
        const { value: batch, done } = await batches.next();
        if (done) {
          controller.close();
          return;
        }
        const lines = csvLines(batch.map(toExportRow), headers);
        controller.enqueue(encoder.encode("\r\n" + lines.join("\r\n")));
      } catch (e) {
        // 途中で読めなくなったら、書き出しを止めてエラーにする（途中までのファイルを完全なものと見せない）
        await logSecurityEvent({
          event: "data.exported",
          result: "failure",
          severity: "ERROR",
          reason: "export_stream_failed",
          message: "応募者の CSV の書き出しが途中で失敗しました",
          staffId: staff.id,
          targetType: "applicants",
        });
        controller.error(e);
      }
    },
    async cancel() {
      await batches.return(undefined);
    },
  });

  return new NextResponse(stream, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="applicants_${Date.now()}.csv"`,
    },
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
