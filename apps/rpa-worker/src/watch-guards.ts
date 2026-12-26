// 監視の「静かな失敗」を見つけるための判定。DB やブラウザに触れない純粋な関数にして、単体テストできるようにする。

export interface SnapshotRow {
  record_key: string;
  last_seen_at: Date | string;
}

/**
 * 前回の成功した実行で見えていた件数を、スナップショットから数える。
 * スナップショットは 1 回の実行を 1 つのトランザクションで upsert し、last_seen_at に now()
 * （トランザクションの開始時刻で、その中では同じ値）を入れる。そのため、last_seen_at が最も新しい行の数が、
 * 前回の成功した実行で一覧にあった件数になる。行が無ければ 0（初回）。
 */
export function previousRunCount(rows: SnapshotRow[]): number {
  let latest = -Infinity;
  let count = 0;
  for (const row of rows) {
    const t = new Date(row.last_seen_at).getTime();
    if (Number.isNaN(t)) continue;
    if (t > latest) {
      latest = t;
      count = 1;
    } else if (t === latest) {
      count += 1;
    }
  }
  return count;
}

/**
 * 前回は 1 件以上あった一覧が、今回 0 件なら、取得に失敗した疑いがある（アダプターが空を返した など）。
 * そのときは失敗の理由の文を返す。問題なければ undefined。
 * 文には件数だけを入れ、応募者の情報は入れない。
 */
export function zeroDropDetail(previousCount: number, currentCount: number): string | undefined {
  if (currentCount === 0 && previousCount > 0) {
    return `前回は ${previousCount} 件あった一覧が 0 件でした（画面の取得に失敗した疑い）`;
  }
  return undefined;
}
