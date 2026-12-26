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

/** 0 件が何回続いたら、本当の 0 件とみなして ok に戻すか（2026-12-26 小川さん決定） */
export const ZERO_DROP_ACCEPT_AFTER = 3;

/** 実行記録（applicant_watch_run_log）の 1 行のうち、判定に使う列 */
export interface RecentRun {
  status: string;
  detail: string | null;
}

export interface ZeroDropDecision {
  status: 'ok' | 'error';
  detail: string;
}

const ZERO_DROP_ERROR = /^前回は \d+ 件あった一覧が 0 件でした/;
const ZERO_DROP_ACCEPTED = /^0 件が \d+ 回以上続いたため、本当の 0 件とみなしました/;

/** その実行が「前回 1 件以上 → 0 件」だったか（error にした回と、ok に戻した回の両方） */
function isZeroDropRun(run: RecentRun): boolean {
  const detail = run.detail ?? '';
  return (
    (run.status === 'error' && ZERO_DROP_ERROR.test(detail)) ||
    (run.status === 'ok' && ZERO_DROP_ACCEPTED.test(detail))
  );
}

/**
 * 前回は 1 件以上あった一覧が今回 0 件のときの扱いを決める。当てはまらなければ undefined。
 * - 取得の失敗の疑いがあるので、まずは error にする（静かな失敗を防ぐ）
 * - ただし、本当に 0 件になったとき（媒体側で古い応募者が消えた など）に error が続かないよう、
 *   直前の実行から数えて 0 件が ZERO_DROP_ACCEPT_AFTER 回続いたら ok に戻す。
 *   error のときはスナップショットを書き換えないので、前回の件数は 1 件以上のまま残る。
 *   そのため、ok に戻した回も「0 件が続いた回」として数え、以後も ok のままにする
 * recentRuns は、その媒体の実行記録を新しい順に並べたもの（ZERO_DROP_ACCEPT_AFTER - 1 件あれば足りる）。
 * 文には件数だけを入れ、応募者の情報は入れない。
 */
export function decideZeroDrop(
  previousCount: number,
  currentCount: number,
  recentRuns: RecentRun[]
): ZeroDropDecision | undefined {
  if (currentCount !== 0 || previousCount === 0) return undefined;
  let streak = 0;
  for (const run of recentRuns) {
    if (!isZeroDropRun(run)) break;
    streak += 1;
  }
  // 今回を含めた、0 件が続いた回数。recentRuns は直前の数件しか読まないので、上限は ZERO_DROP_ACCEPT_AFTER
  const times = streak + 1;
  if (times >= ZERO_DROP_ACCEPT_AFTER) {
    return {
      status: 'ok',
      detail: `0 件が ${ZERO_DROP_ACCEPT_AFTER} 回以上続いたため、本当の 0 件とみなしました（前回は ${previousCount} 件）`,
    };
  }
  return {
    status: 'error',
    detail: `前回は ${previousCount} 件あった一覧が 0 件でした（画面の取得に失敗した疑い）`,
  };
}
