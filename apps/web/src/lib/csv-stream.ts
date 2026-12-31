import "server-only";
import { NextResponse } from "next/server";
import { logSecurityEvent } from "@/lib/security-log";
import { CSV_BOM, csvHeaderLine, csvLines, type CsvHeaders } from "@/lib/csv";

/**
 * 塊ごとに読んだ行を、CSV としてストリームで返す（全件を一度にメモリへ載せない）。
 * 途中で読めなくなったら、ERROR のログ（data.exported・export_stream_failed）を出してストリームをエラーにする
 * （途中までのファイルを完全なものと見せない）。利用者が中断したときはログを出さない。
 */
export function csvStreamResponse<TItem, TRow extends Record<string, unknown>>(options: {
  batches: AsyncGenerator<TItem[], void, unknown>;
  headers: CsvHeaders<TRow>;
  toRow: (item: TItem) => TRow;
  filename: string;
  staffId: string;
  targetType: string;
  failureMessage: string;
}): NextResponse {
  const { batches, headers, toRow, filename, staffId, targetType, failureMessage } = options;
  const encoder = new TextEncoder();
  // 利用者が中断したら、そのあとに読み終えた塊の書き込みの失敗を、書き出しの失敗として扱わない
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(CSV_BOM + csvHeaderLine(headers)));
    },
    async pull(controller) {
      try {
        const { value: batch, done } = await batches.next();
        if (cancelled) return;
        if (done) {
          controller.close();
          return;
        }
        const lines = csvLines(batch.map(toRow), headers);
        controller.enqueue(encoder.encode("\r\n" + lines.join("\r\n")));
      } catch (e) {
        if (cancelled) return;
        await logSecurityEvent({
          event: "data.exported",
          result: "failure",
          severity: "ERROR",
          reason: "export_stream_failed",
          message: failureMessage,
          staffId,
          targetType,
        });
        controller.error(e);
      }
    },
    async cancel() {
      cancelled = true;
      await batches.return(undefined);
    },
  });

  return new NextResponse(stream, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
    },
  });
}
