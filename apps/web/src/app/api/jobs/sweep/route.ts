import { NextResponse } from "next/server";
import { verifyJobsCaller } from "@/lib/jobs/oidc";
import { runSweep } from "@/lib/jobs/sweeper";
import { importLineInbox, lineInboxBucketName, type ImportResult } from "@/lib/line/inbox";
import { isOverdue, jobsGate, logMaintenanceOverdue, logSweeperDeferred } from "@/lib/maintenance/jobs";
import { getMaintenanceSnapshot } from "@/lib/maintenance/state";
import { logAuthFailed, logSecurityEvent } from "@/lib/security-log";

/**
 * 掃除役の経路（ADR-0003）。Cloud Scheduler だけが呼ぶ（5 分ごとの目安）。
 * ワーカーと同じく、決まったサービスアカウントの OIDC トークンを確かめる。
 *
 * メンテナンス中か状態を読めないときは、DB・LINE・Storage に触れず、戻し忘れの確認だけをする（ADR-0004 の 5 節・7 節）。
 * 戻し忘れは直前に読めた値で判断し、過ぎていれば毎回 ERROR のログを出す（自動では切らない）。
 *
 * 切と確かめられたら、掃除の先頭で、メンテナンス中にためた LINE の受信を取り込む（4 節。時間の枠で区切り、残りは次の回）。
 * 取り込みが失敗しても、掃除は続ける（失敗は取り込みの中で ERROR のログに出す）。
 */
export async function POST(request: Request) {
  const auth = await verifyJobsCaller(request);
  if (!auth.ok) {
    await logAuthFailed({ reason: auth.reason, targetType: "/api/jobs/sweep" });
    return NextResponse.json({ error: "認証が必要です" }, { status: 401 });
  }

  const now = new Date();
  const gate = jobsGate(await getMaintenanceSnapshot());
  if (!gate.run) {
    const overdue = isOverdue(gate.lastKnown, now);
    if (overdue) logMaintenanceOverdue();
    logSweeperDeferred(gate.reason);
    return NextResponse.json({ result: "deferred", reason: gate.reason, overdue }, { status: 200 });
  }
  let inbox: ImportResult | { error: true } | null = null;
  if (lineInboxBucketName()) {
    try {
      inbox = await importLineInbox(now);
    } catch {
      await logSecurityEvent({
        event: "line.inbox_failed",
        result: "failure",
        severity: "ERROR",
        message: "メンテナンス中にためた LINE の受信の一覧を読めませんでした（次の回にやり直します）",
        reason: "list_failed",
        targetType: "line_inbox",
      });
      inbox = { error: true };
    }
  }
  const result = await runSweep(now, gate.windows);
  return NextResponse.json({ ...result, inbox }, { status: 200 });
}
