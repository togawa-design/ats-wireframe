import { NextResponse } from "next/server";
import { verifyLineSignature } from "@/lib/line/client";
import { inboundEventsFrom, InvalidInboundEvent, recordInboundNow, type InboundEvent } from "@/lib/line/inbound";
import { storeInboundEvents } from "@/lib/line/inbox";
import { jobsGate } from "@/lib/maintenance/jobs";
import { getMaintenanceSnapshot } from "@/lib/maintenance/state";
import { logAuthFailed, logSecurityEvent } from "@/lib/security-log";

/**
 * LINE Platform からの Webhook の受信（FR030〜032 のテキスト・画像の受信の記録）。
 * リッチメニューの自動応答（FR120）やシナリオ（FR124/125）は Phase 2 以降。
 *
 * 受け取る順（ADR-0004 の 4 節）:
 * 1. 本文をそのまま読み、署名を確かめる。正しくなければ 401（何も読み書きしない）
 * 2. JSON を解釈し、対象のイベント（利用者からのテキストと画像）の ID と時刻の形を確かめる。合わなければ 500
 * 3. メンテナンスの状態を読む。切（または機能が無効）なら、すぐ記録する。入なら専用のバケットにためて 200。
 *    状態を読めないなら 503（LINE の再送に任せる。DB にもバケットにも触れない）
 * 4. 記録・ためるのに失敗したら 500（LINE の再送に任せる。済んだ分は重複にならない）
 */
export async function POST(request: Request) {
  const rawBody = await request.text();
  const signature = request.headers.get("x-line-signature");

  if (!verifyLineSignature(rawBody, signature)) {
    await logAuthFailed({ reason: "invalid_signature", targetType: "line_webhook" });
    return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  }

  let events: InboundEvent[];
  try {
    events = inboundEventsFrom(JSON.parse(rawBody));
  } catch (e) {
    await logSecurityEvent({
      event: "line.webhook_rejected",
      result: "failure",
      severity: "ERROR",
      message: "LINE の Webhook のイベントの形が合わないため、受け付けませんでした",
      reason: e instanceof InvalidInboundEvent ? `invalid_${e.field}` : "invalid_json",
      targetType: "line_webhook",
    });
    return NextResponse.json({ error: "invalid event" }, { status: 500 });
  }

  const gate = jobsGate(await getMaintenanceSnapshot());
  if (!gate.run && gate.reason === "state_unknown") {
    await logSecurityEvent({
      event: "line.webhook_rejected",
      result: "failure",
      message: "メンテナンスの状態を読めないため、LINE の受信を受け付けませんでした（LINE の再送に任せます）",
      reason: "state_unknown",
      targetType: "line_webhook",
      total: events.length,
    });
    return NextResponse.json({ error: "maintenance state unknown", code: "maintenance" }, { status: 503 });
  }

  try {
    if (gate.run) {
      await recordInboundNow(events);
    } else {
      await storeInboundEvents(events);
    }
  } catch {
    await logSecurityEvent({
      event: "line.webhook_rejected",
      result: "failure",
      severity: "ERROR",
      message: gate.run
        ? "LINE の受信を記録できませんでした（LINE の再送に任せます）"
        : "メンテナンス中の LINE の受信をためられませんでした（LINE の再送に任せます）",
      reason: gate.run ? "record_failed" : "store_failed",
      targetType: "line_webhook",
      total: events.length,
    });
    return NextResponse.json({ error: "failed" }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
