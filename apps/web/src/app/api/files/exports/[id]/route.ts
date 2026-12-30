import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { canExport, restrictedPositionType } from "@/lib/permissions";
import { logPermissionDenied, logSecurityEvent } from "@/lib/security-log";
import { isCrossSiteRequest } from "@/lib/cross-site";
import { isUuid } from "@/lib/uuid";
import { RATE_RULES, withRateLimit } from "@/lib/rate-limit";
import { exportDefinitionForJobType, type ExportScope } from "@/lib/export/definitions";
import { openExportCsv } from "@/lib/jobs/export-storage";
import { exportInvalidatedByDeletion } from "@/lib/jobs/export-validity";
import { isExportExpired, type DownloadError } from "@/lib/jobs/labels";

const NOT_FOUND = () => NextResponse.json({ error: "見つかりません" }, { status: 404 });

/** 開けなかったときは、ジョブの画面に戻して理由を出す（JSON だけの画面にしない） */
function backToJob(jobId: string, error: DownloadError): Response {
  return new Response(null, { status: 303, headers: { Location: `/jobs/${jobId}?download_error=${error}` } });
}

/**
 * 裏で作った書き出しのファイルを渡す（ADR-0003）。署名付き URL は使わず、この経路からストリームで返す。
 * 渡すのは作成した本人だけ。ダウンロードのたびに、ログイン・書き出しの権限・見てよい範囲が作成時と同じかを確かめる。
 * 期限切れ・未完了・作成後の応募者の削除はここでも拒否する（掃除役に頼らない）。他人のジョブと存在しないジョブは同じ応答にする。
 */
export async function GET(request: Request, ctx: RouteContext<"/api/files/exports/[id]">) {
  const { id } = await ctx.params;
  if (!isUuid(id)) return NOT_FOUND();
  const staff = await getCurrentStaff();
  if (!staff) return new Response(null, { status: 303, headers: { Location: "/login" } });

  const job = await prisma.backgroundJob.findUnique({ where: { id } });
  const definition = job ? exportDefinitionForJobType(job.type) : null;
  if (!job || !definition) return NOT_FOUND();
  if (job.created_by !== staff.id) {
    // 応答は存在しないジョブと同じにし、記録だけ残す（ID の差し替え・総当たりの兆し）
    await logPermissionDenied({ staffId: staff.id, permission: "export", reason: "not_owner", targetType: "/api/files/exports" });
    return NOT_FOUND();
  }

  if (isCrossSiteRequest(request)) {
    await logPermissionDenied({ staffId: staff.id, permission: "export", reason: "cross_site", targetType: "/api/files/exports" });
    return NextResponse.json({ error: "この画面から開いてください" }, { status: 403 });
  }
  if (!canExport(staff)) {
    await logPermissionDenied({ staffId: staff.id, permission: "export", targetType: "/api/files/exports" });
    return backToJob(job.id, "forbidden");
  }
  if (restrictedPositionType(staff) !== ((job.scope as ExportScope).positionType ?? null)) {
    await logPermissionDenied({ staffId: staff.id, permission: "export", reason: "scope_changed", targetType: "/api/files/exports" });
    return backToJob(job.id, "scope_changed");
  }
  if (job.status !== "completed" || !job.expires_at) return backToJob(job.id, "not_ready");
  if (isExportExpired(job.expires_at)) return backToJob(job.id, "expired");
  if (!job.file_path || (await exportInvalidatedByDeletion(job.started_at))) return backToJob(job.id, "deleted");

  const stream = await openExportCsv(job.file_path);
  if (!stream) return backToJob(job.id, "deleted");

  // ダウンロードも書き出しとして記録し、回数に数える（security.html の export）
  const started = await withRateLimit(staff, RATE_RULES.export, async () => null, () => ({
    targetType: definition.targetType,
    targetId: job.id,
    afterValue: { kind: "download" },
  }));
  if (!started.ok) {
    await stream.cancel();
    return backToJob(job.id, "rate_limited");
  }

  return new Response(withFailureLog(stream, staff.id, definition.targetType, job.id), {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${definition.filenamePrefix}_${job.created_at.getTime()}.csv"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
}

/** ダウンロードの途中で読めなくなったら、ERROR のログを出してからストリームをエラーにする（その場の書き出しと同じ扱い） */
function withFailureLog(stream: ReadableStream<Uint8Array>, staffId: string, targetType: string, jobId: string) {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (e) {
        await logSecurityEvent({
          event: "data.exported",
          result: "failure",
          severity: "ERROR",
          reason: "export_download_failed",
          message: "書き出しのファイルのダウンロードが途中で失敗しました",
          staffId,
          targetType,
          jobId,
        });
        controller.error(e);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}
