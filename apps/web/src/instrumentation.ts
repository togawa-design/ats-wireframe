/**
 * サーバーの起動時に 1 回だけ呼ばれる（Next.js）。
 * 裏で動かす処理のキューの方式を確かめ、本番の設定で「直接呼ぶ形」が選ばれていたら起動を止める（ADR-0003）。
 * 本番でメンテナンスの 2 つのバケットの設定が欠けていたら起動を止める（ADR-0004）。
 * メンテナンスの状態を 1 回読んでおく（ADR-0004。DB は要らない。読めなくても起動は止めない）。
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { queueMode } = await import("@/lib/jobs/config");
  const { lineApiBaseUrl } = await import("@/lib/line/broadcast-api");
  // 選べない組み合わせなら、ここで例外になって起動が止まる（偽の LINE の API に向ける設定も、本番では止める）
  queueMode();
  lineApiBaseUrl();
  const { assertMaintenanceConfig } = await import("@/lib/maintenance/startup-check");
  assertMaintenanceConfig();
  const { getMaintenanceSnapshot } = await import("@/lib/maintenance/state");
  // 初回の読み取りは 8 秒で時間切れになり、失敗は「不明」として扱われるので、ここでは待つだけ（起動は最大 8 秒延びる）
  await getMaintenanceSnapshot();
}
