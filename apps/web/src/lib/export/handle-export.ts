import "server-only";
import { NextResponse } from "next/server";
import { getCurrentStaff } from "@/lib/auth";
import { canExport, restrictedPositionType } from "@/lib/permissions";
import { logPermissionDenied } from "@/lib/security-log";
import { csvStreamResponse } from "@/lib/csv-stream";
import { RATE_RULES, withRateLimit } from "@/lib/rate-limit";
import { isCrossSiteRequest } from "@/lib/cross-site";
import { isUuid } from "@/lib/uuid";
import { createExportJob } from "@/lib/jobs/create";
import {
  EXPORT_DEFINITIONS,
  exportJobThreshold,
  exportParamsFrom,
  type ExportKind,
  type ExportParams,
  type ExportScope,
} from "./definitions";

/**
 * 断ったときは、分析の画面に戻して理由を出す（決まったパスだけ。Referer などからは組み立てない）。
 * 確かめ済みの集計期間は付けて戻す（押し直したときに、気づかず全期間を書き出さないように）
 */
function backToAnalytics(error: "rate_limited" | "invalid", params: ExportParams = {}): Response {
  const query = new URLSearchParams({ ...params, export_error: error });
  return new Response(null, { status: 303, headers: { Location: `/analytics?${query.toString()}` } });
}

/**
 * CSV の書き出しの受け付け（分析の画面のフォームから POST）。ADR-0003 の決定 6:
 * 件数を「しきい＋1」まで数え、しきい以下はその場でストリームで返す。超えたら裏で作るジョブにして、進み具合の画面に移す。
 * ジョブを作る操作なので GET では受けない。
 */
export async function handleExportPost(request: Request, kind: ExportKind): Promise<Response> {
  const definition = EXPORT_DEFINITIONS[kind];
  const route = `/api/export/${kind}`;
  const staff = await getCurrentStaff();
  // 書き出しは管理者・採用担当だけ（閲覧のみ・面接官は不可）
  if (!staff || !canExport(staff)) {
    if (staff) await logPermissionDenied({ staffId: staff.id, permission: "export", targetType: route });
    return NextResponse.json({ error: "この操作を行う権限がありません" }, { status: 403 });
  }
  // 別のサイトからの要求では書き出さない（回数の枠を減らされない・本人の名前で記録されない）
  if (isCrossSiteRequest(request)) {
    // ログイン中の担当者のブラウザを使った不正な要求の兆しなので、記録する（監視で受ける）
    await logPermissionDenied({ staffId: staff.id, permission: "export", reason: "cross_site", targetType: route });
    return NextResponse.json({ error: "この画面から書き出してください" }, { status: 403 });
  }

  const form = await request.formData().catch(() => null);
  const params = form && kind === "offers" ? exportParamsFrom({ from: form.get("from") as string | null, to: form.get("to") as string | null }) : {};
  const idempotencyKey = String(form?.get("idempotency_key") ?? "");
  if (!form || !isUuid(idempotencyKey)) return backToAnalytics("invalid", params);
  const scope: ExportScope = { positionType: restrictedPositionType(staff) };

  const threshold = exportJobThreshold();
  const count = await definition.count(scope, params, threshold + 1);
  if (count > threshold) {
    const created = await createExportJob(staff, definition, scope, params, idempotencyKey);
    if (!created.ok) return backToAnalytics(created.reason, params);
    return new Response(null, { status: 303, headers: { Location: `/jobs/${created.jobId}` } });
  }

  // 回数の制限（1 時間に 10 回）を確かめ、書き出す前に監査ログを書く
  const started = await withRateLimit(staff, RATE_RULES.export, async () => null, () => ({ targetType: definition.targetType }));
  if (!started.ok) return backToAnalytics("rate_limited", params);

  // 1,000 件ずつ読んで書き出す（全件を一度にメモリへ載せない）
  return csvStreamResponse({
    batches: definition.rows(scope, params),
    headers: definition.headers,
    toRow: (row) => row,
    filename: `${definition.filenamePrefix}_${Date.now()}.csv`,
    staffId: staff.id,
    targetType: definition.targetType,
    failureMessage: definition.failureMessage,
  });
}
