/**
 * サーバーの起動時に 1 回だけ呼ばれる（Next.js）。
 * 裏で動かす処理のキューの方式を確かめ、本番の設定で「直接呼ぶ形」が選ばれていたら起動を止める（ADR-0003）。
 * メンテナンスの状態を 1 回読んでおく（ADR-0004。DB は要らない。読めなくても起動は止めない）。
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { queueMode } = await import("@/lib/jobs/config");
  const { lineApiBaseUrl } = await import("@/lib/line/broadcast-api");
  // 選べない組み合わせなら、ここで例外になって起動が止まる（偽の LINE の API に向ける設定も、本番では止める）
  queueMode();
  lineApiBaseUrl();
  const { getMaintenanceSnapshot } = await import("@/lib/maintenance/state");
  // 読み取りには 2 秒の時間切れがあり、失敗は「不明」として扱われるので、ここでは待つだけ
  await getMaintenanceSnapshot();
}
