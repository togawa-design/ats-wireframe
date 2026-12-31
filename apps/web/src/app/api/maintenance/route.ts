import { NextResponse } from "next/server";
import { getMaintenanceSnapshot, stateForScreens } from "@/lib/maintenance/state";
import { publicMaintenanceStatus } from "@/lib/maintenance/public-status";

/**
 * 状態の入口（ADR-0004 の 6 節）。DB と Auth を使わず、常に 200・no-store。認証なし。
 * 開いたままの画面とメンテナンスの画面が、終了・予定・版の変化を知るために使う。
 */
export const dynamic = "force-dynamic";

const BUILD_ID = process.env.MAINTENANCE_BUILD_ID ?? "dev";

async function status() {
  const snapshot = await getMaintenanceSnapshot();
  const state = stateForScreens(snapshot);
  // 一度も読めていないときは、画面に「終わった」と判断させない
  const stateKnown = !(snapshot.status === "failed" && snapshot.lastKnown === null);
  return publicMaintenanceStatus(state, new Date(), BUILD_ID, false, stateKnown);
}

const HEADERS = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };

export async function GET() {
  return NextResponse.json(await status(), { headers: HEADERS });
}

export async function HEAD() {
  await status();
  return new NextResponse(null, { status: 200, headers: HEADERS });
}
