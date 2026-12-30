import { NextResponse } from "next/server";
import { verifyJobsCaller } from "@/lib/jobs/oidc";
import { runSweep } from "@/lib/jobs/sweeper";
import { logAuthFailed } from "@/lib/security-log";

/**
 * 掃除役の経路（ADR-0003）。Cloud Scheduler だけが呼ぶ（5 分ごとの目安）。
 * ワーカーと同じく、決まったサービスアカウントの OIDC トークンを確かめる。
 */
export async function POST(request: Request) {
  const auth = await verifyJobsCaller(request);
  if (!auth.ok) {
    await logAuthFailed({ reason: auth.reason, targetType: "/api/jobs/sweep" });
    return NextResponse.json({ error: "認証が必要です" }, { status: 401 });
  }
  const result = await runSweep();
  return NextResponse.json(result, { status: 200 });
}
