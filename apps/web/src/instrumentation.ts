/**
 * サーバーの起動時に 1 回だけ呼ばれる（Next.js）。
 * 裏で動かす処理のキューの方式を確かめ、本番の設定で「直接呼ぶ形」が選ばれていたら起動を止める（ADR-0003）。
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { queueMode } = await import("@/lib/jobs/config");
  // 選べない組み合わせなら、ここで例外になって起動が止まる
  queueMode();
}
