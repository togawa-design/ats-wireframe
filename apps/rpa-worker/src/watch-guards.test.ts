import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideZeroDrop, previousRunCount, RecentRun, SnapshotRow, ZERO_DROP_ACCEPT_AFTER } from './watch-guards';

const OLD = '2030-01-01T00:00:00.000Z';
const NEW = '2030-01-02T00:00:00.000Z';

function row(key: string, at: Date | string): SnapshotRow {
  return { record_key: key, last_seen_at: at };
}

test('previousRunCount: 行が無ければ 0', () => {
  assert.equal(previousRunCount([]), 0);
});

test('previousRunCount: 同じ時刻の行だけなら全部数える（Date は値で比べる）', () => {
  const rows = [row('a', new Date(NEW)), row('b', new Date(NEW)), row('c', new Date(NEW))];
  assert.equal(previousRunCount(rows), 3);
});

test('previousRunCount: 時刻が混ざるときは、並びに関係なく最も新しい行だけ数える', () => {
  const rows = [row('a', OLD), row('b', NEW), row('c', OLD), row('d', NEW), row('e', OLD)];
  assert.equal(previousRunCount(rows), 2);
});

test('previousRunCount: 1 ミリ秒でも古い行は数えない', () => {
  const rows = [row('a', '2030-01-02T00:00:00.000Z'), row('b', '2030-01-02T00:00:00.001Z')];
  assert.equal(previousRunCount(rows), 1);
});

test('previousRunCount: 文字列と Date が同じ時刻なら同じ回として数える', () => {
  assert.equal(previousRunCount([row('a', NEW), row('b', new Date(NEW))]), 2);
});

test('previousRunCount: 不正な時刻の行は飛ばす', () => {
  const rows = [row('a', 'not-a-date'), row('b', NEW), row('c', new Date('invalid')), row('d', '')];
  assert.equal(previousRunCount(rows), 1);
});

test('previousRunCount: すべて不正な時刻なら 0', () => {
  assert.equal(previousRunCount([row('a', 'x'), row('b', '')]), 0);
});

for (const total of [40_000, 150_000]) {
  test(`previousRunCount: ${total} 件でも正しく数え、1 秒未満で終わる`, () => {
    const rows = Array.from({ length: total }, (_, i) => row(`k${i}`, new Date(i % 4 === 0 ? NEW : OLD)));
    const started = performance.now();
    assert.equal(previousRunCount(rows), total / 4);
    assert.ok(performance.now() - started < 1000);
  });
}

test('decideZeroDrop: 前回 0 件・今回 0 件は問題なし', () => {
  assert.equal(decideZeroDrop(0, 0, []), undefined);
});

test('decideZeroDrop: 前回 1 件以上・今回 0 件は理由の文を返す（境目の 1 件を含む）', () => {
  for (const previous of [1, 25]) {
    // 件数だけの固定の文であること（応募者の情報が入る余地が無い）
    assert.deepEqual(
      decideZeroDrop(previous, 0, []),
      { status: 'error', detail: `前回は ${previous} 件あった一覧が 0 件でした（画面の取得に失敗した疑い）` }
    );
  }
});

test('decideZeroDrop: 前回 1 件以上・今回 1 件以上は問題なし（減っていても）', () => {
  assert.equal(decideZeroDrop(10, 1, []), undefined);
});

test('decideZeroDrop: 前回 0 件・今回 1 件以上は問題なし', () => {
  assert.equal(decideZeroDrop(0, 3, []), undefined);
});

const zeroError: RecentRun = { status: 'error', detail: '前回は 5 件あった一覧が 0 件でした（画面の取得に失敗した疑い）' };
const zeroAccepted: RecentRun = { status: 'ok', detail: '0 件が 3 回以上続いたため、本当の 0 件とみなしました（前回は 5 件）' };
const statusFor = (runs: RecentRun[]) => decideZeroDrop(5, 0, runs)?.status;

test('decideZeroDrop: 受け入れる回数は 3', () => {
  assert.equal(ZERO_DROP_ACCEPT_AFTER, 3);
});

test('decideZeroDrop: 直前の 0 件が 1 回なら error、2 回なら ok（error・ok の回のどちらも数える）', () => {
  assert.equal(statusFor([zeroError]), 'error');
  for (const runs of [
    [zeroError, zeroError],
    [zeroAccepted, zeroError],
    [zeroAccepted, zeroAccepted],
  ]) {
    assert.equal(statusFor(runs), 'ok');
  }
});

test('decideZeroDrop: 渡された記録が 2 件より多くても ok', () => {
  assert.equal(statusFor([zeroError, zeroError, zeroError, zeroError]), 'ok');
});

const others: [string, RecentRun][] = [
  ['普通の ok（detail なし）', { status: 'ok', detail: null }],
  ['初回の ok', { status: 'ok', detail: '初回実行（ベースライン保存）' }],
  ['session_expired', { status: 'session_expired', detail: 'ログイン画面にリダイレクトされました' }],
  ['別の error', { status: 'error', detail: 'storageState取得失敗: x' }],
  ['detail なしの error', { status: 'error', detail: null }],
  ['ok なのに error の文', { status: 'ok', detail: zeroError.detail }],
  ['error なのに ok の文', { status: 'error', detail: zeroAccepted.detail }],
  ['文が途中にある error', { status: 'error', detail: `x: ${zeroError.detail}` }],
];
for (const [title, other] of others) {
  test(`decideZeroDrop: ${title} は 0 件の回に数えず、そこで数えるのをやめる`, () => {
    assert.equal(statusFor([other, zeroError]), 'error');
    assert.equal(statusFor([zeroError, other]), 'error');
    assert.equal(statusFor([other, zeroError, zeroError]), 'error');
  });
}
