// runWatcher のテスト。Secret Manager・ブラウザ・DB はすべて差し替え、外部には接続しない。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Page } from 'playwright';
import { pool } from './db';
import * as secrets from './secrets';
import { MediaAdapter, runWatcher, WatcherRecord } from './watcher-core';

type Fail = 'secret' | 'launch' | 'newContext' | 'newPage' | 'goto' | 'close' | 'select' | 'recent';

type Options = {
  fail?: Fail;
  loginPage?: boolean;
  storageState?: string;
  previous?: { record_key: string; last_seen_at: Date }[];
  extract?: () => Promise<WatcherRecord[]>;
  recentRuns?: { status: string; detail: string | null }[];
};

function setup(t: TestContext, options: Options = {}) {
  const events: string[] = [];
  const runLogs: unknown[][] = [];
  const writes: string[] = [];
  const recentQueries: unknown[][] = [];
  const recentSql: string[] = [];
  const step = (name: Fail) => {
    events.push(name);
    if (options.fail === name) throw new Error(`${name} に失敗`);
  };

  t.mock.method(secrets, 'getSecret', async () => {
    step('secret');
    return options.storageState ?? '{"cookies":[],"origins":[]}';
  });
  const page = {
    setDefaultTimeout() {},
    async goto() {
      step('goto');
    },
    url: () => 'https://example.invalid/list',
  } as unknown as Page;
  t.mock.method(chromium, 'launch', (async () => {
    step('launch');
    return {
      async newContext() {
        step('newContext');
        return {
          async newPage() {
            step('newPage');
            return page;
          },
        };
      },
      async close() {
        step('close');
      },
    };
  }) as any);
  t.mock.method(pool, 'query', (async (sql: string, params: unknown[]) => {
    if (sql.startsWith('SELECT') && sql.includes('applicant_watch_run_log')) {
      recentQueries.push(params);
      recentSql.push(sql.replace(/\s+/g, ' ').trim());
      step('recent');
      return { rows: options.recentRuns ?? [] };
    }
    if (sql.startsWith('SELECT')) {
      step('select');
      return { rows: options.previous ?? [] };
    }
    assert.match(sql, /applicant_watch_run_log/);
    runLogs.push(params);
    return { rows: [] };
  }) as any);
  t.mock.method(pool, 'connect', (async () => ({
    async query(sql: string) {
      writes.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
      return { rows: [] };
    },
    release() {},
  })) as any);

  let extractCalls = 0;
  const adapter: MediaAdapter = {
    name: '架空媒体',
    slug: 'fake',
    listUrl: 'https://example.invalid/list',
    isLoginPage: () => options.loginPage ?? false,
    async extract() {
      extractCalls += 1;
      events.push('extract');
      return options.extract ? options.extract() : [{ key: 'a' }, { key: 'b' }];
    },
  };
  const closeCount = () => events.filter((e) => e === 'close').length;
  return { adapter, events, runLogs, writes, recentQueries, recentSql, closeCount, extractCalls: () => extractCalls };
}

const seen = (key: string, at = '2030-01-02T00:00:00Z') => ({ record_key: key, last_seen_at: new Date(at) });
const inserts = (writes: string[], table: string) => writes.filter((w) => w === `INSERT INTO ${table}`).length;

test('成功: ブラウザを閉じてから DB を読み、新着だけを記録する', async (t) => {
  const s = setup(t, { previous: [seen('a')] });
  const result = await runWatcher(s.adapter);
  assert.equal(result.status, 'ok');
  assert.equal(result.totalCount, 2);
  assert.deepEqual(result.newRecords.map((r) => r.key), ['b']);
  assert.equal(s.closeCount(), 1);
  assert.ok(s.events.indexOf('close') < s.events.indexOf('select'));
  assert.equal(inserts(s.writes, 'applicant_watch_snapshot'), 2);
  assert.equal(inserts(s.writes, 'applicant_watch_new_log'), 1);
  assert.equal(s.runLogs.length, 1);
});

test('シークレットが取れなければ、ブラウザを起動せず error', async (t) => {
  const s = setup(t, { fail: 'secret' });
  const result = await runWatcher(s.adapter);
  assert.equal(result.status, 'error');
  assert.ok(!s.events.includes('launch'));
});

test('ブラウザの起動に失敗したら error（例外にしない）', async (t) => {
  const s = setup(t, { fail: 'launch' });
  const result = await runWatcher(s.adapter);
  assert.equal(result.status, 'error');
  assert.equal(result.detail, 'launch に失敗');
  assert.equal(s.runLogs.length, 1);
});

for (const fail of ['newContext', 'newPage', 'goto'] as const) {
  test(`${fail} で失敗しても、ブラウザを閉じて error`, async (t) => {
    const s = setup(t, { fail });
    const result = await runWatcher(s.adapter);
    assert.equal(result.status, 'error');
    assert.equal(result.detail, `${fail} に失敗`);
    assert.equal(s.closeCount(), 1);
    assert.equal(s.runLogs.length, 1);
  });
}

test('storageState が JSON でなくても、ブラウザを閉じて error', async (t) => {
  const s = setup(t, { storageState: 'broken' });
  assert.equal((await runWatcher(s.adapter)).status, 'error');
  assert.equal(s.closeCount(), 1);
});

test('ログイン画面なら、抽出せずにブラウザを閉じて session_expired', async (t) => {
  const s = setup(t, { loginPage: true });
  const result = await runWatcher(s.adapter);
  assert.equal(result.status, 'session_expired');
  assert.equal(s.extractCalls(), 0);
  assert.equal(s.closeCount(), 1);
  assert.deepEqual(s.writes, []);
});

test('抽出が例外なら、ブラウザを閉じて error にし、スナップショットは触らない', async (t) => {
  const s = setup(t, {
    extract: async () => {
      throw new Error('応募者一覧の表が見つかりませんでした');
    },
  });
  const result = await runWatcher(s.adapter);
  assert.equal(result.status, 'error');
  assert.equal(result.detail, '応募者一覧の表が見つかりませんでした');
  assert.equal(s.closeCount(), 1);
  assert.ok(!s.events.includes('select'));
  assert.deepEqual(s.writes, []);
});

test('ブラウザを閉じる処理が失敗しても、監視の結果は変わらない', async (t) => {
  const s = setup(t, { fail: 'close' });
  assert.equal((await runWatcher(s.adapter)).status, 'ok');
});

test('前回の読み取りが失敗したら例外にする。ブラウザは閉じ済み', async (t) => {
  const s = setup(t, { fail: 'select' });
  await assert.rejects(runWatcher(s.adapter), /select に失敗/);
  assert.equal(s.closeCount(), 1);
});

test('前回 1 件以上で今回 0 件なら error にし、何も書き換えない', async (t) => {
  const s = setup(t, { previous: [seen('a'), seen('b'), seen('old', '2030-01-01T00:00:00Z')], extract: async () => [] });
  const result = await runWatcher(s.adapter);
  assert.equal(result.status, 'error');
  assert.equal(result.detail, '前回は 2 件あった一覧が 0 件でした（画面の取得に失敗した疑い）');
  assert.deepEqual(s.writes, []);
  assert.equal(s.runLogs.length, 1);
});

test('初回で 0 件なら ok', async (t) => {
  const s = setup(t, { extract: async () => [] });
  const result = await runWatcher(s.adapter);
  assert.equal(result.status, 'ok');
  assert.equal(result.totalCount, 0);
});

// ---- 0 件が続いたときの扱い ----

const dropError = { status: 'error', detail: '前回は 2 件あった一覧が 0 件でした（画面の取得に失敗した疑い）' };
const dropAccepted = { status: 'ok', detail: '0 件が 3 回以上続いたため、本当の 0 件とみなしました（前回は 2 件）' };
const twoPrevious = () => [seen('a'), seen('b')];

/**
 * 同じ媒体を何回も実行する。run_log への書き込みを、次の実行の「直前の実行記録」として
 * 新しい順に LIMIT 件返す（スナップショットは固定。0 件の回は書き換えないため）。
 */
function sequence(t: TestContext) {
  type Step = 'zero' | 'found' | 'session_expired' | 'error';
  let next: Step = 'zero';
  const options: Options = {
    previous: twoPrevious(),
    extract: async () => {
      if (next === 'error') throw new Error('応募者一覧の表が見つかりませんでした');
      return next === 'found' ? [{ key: 'a' }, { key: 'b' }] : [];
    },
  };
  const s = setup(t, options);
  s.adapter.isLoginPage = () => next === 'session_expired';
  const run = (step: Step) => {
    next = step;
    // LIMIT 2 の分だけ、新しい順に返す
    options.recentRuns = s.runLogs
      .slice(-2)
      .reverse()
      .map((p) => ({ status: p[2] as string, detail: p[3] as string | null }));
    return runWatcher(s.adapter);
  };
  return { ...s, run };
}

test('続けて 0 件: 1・2 回目は error、3 回目で ok、4 回目以降も ok のまま', async (t) => {
  const s = sequence(t);
  const results = [];
  for (let i = 0; i < 6; i += 1) results.push(await s.run('zero'));
  assert.deepEqual(results.map((r) => r.status), ['error', 'error', 'ok', 'ok', 'ok', 'ok']);
  assert.equal(results[2].detail, dropAccepted.detail);
  for (const r of results.slice(3)) assert.match(r.detail ?? '', /^0 件が \d+ 回以上続いたため、本当の 0 件とみなしました/);
  assert.deepEqual(results.map((r) => r.warning === true), [false, false, true, true, true, true]);
  for (const r of results) {
    assert.equal(r.newCount, 0);
    assert.equal(r.totalCount, 0);
    assert.deepEqual(r.newRecords, []);
  }
  assert.deepEqual(s.writes, []); // スナップショットも新着も書かない
  assert.equal(s.runLogs.length, 6); // 1 回の実行につき 1 行
});

for (const between of ['error', 'session_expired', 'found'] as const) {
  for (const zerosBefore of [1, 2]) {
    test(`0 件が ${zerosBefore} 回のあとに ${between} が入ると、数え直す`, async (t) => {
      const s = sequence(t);
      for (let i = 0; i < zerosBefore; i += 1) await s.run('zero');
      await s.run(between);
      const statuses = [];
      for (let i = 0; i < 3; i += 1) statuses.push((await s.run('zero')).status);
      assert.deepEqual(statuses, ['error', 'error', 'ok']);
    });
  }
}

test('ok に戻したあとに一覧が戻れば、通常の処理（書き込み・記録）になり、次の 0 件はまた error', async (t) => {
  const s = sequence(t);
  for (let i = 0; i < 3; i += 1) await s.run('zero');
  const back = await s.run('found');
  assert.equal(back.status, 'ok');
  assert.equal(back.detail, undefined);
  assert.equal(back.totalCount, 2);
  assert.equal(back.newCount, 0); // スナップショットにある応募者は新着にしない
  assert.equal(inserts(s.writes, 'applicant_watch_snapshot'), 2);
  assert.equal((await s.run('zero')).status, 'error');
});

test('直前の実行記録は、0 件のときに媒体を指定して新しい順に 2 件だけ読み、結果を run_log に書く', async (t) => {
  const s = setup(t, { previous: twoPrevious(), recentRuns: [dropError, dropError], extract: async () => [] });
  const result = await runWatcher(s.adapter);
  assert.deepEqual(s.recentQueries, [['fake', 2]]);
  assert.match(s.recentSql[0], /WHERE media = \$1 ORDER BY ran_at DESC, id DESC LIMIT \$2$/);
  assert.equal(result.status, 'ok');
  assert.equal(s.runLogs.length, 1);
  const [media, , status, detail, newCount, totalCount] = s.runLogs[0];
  assert.deepEqual([media, status, detail, newCount, totalCount], ['fake', 'ok', dropAccepted.detail, 0, 0]);
});

for (const [title, options] of [
  ['一覧が 1 件以上', { previous: twoPrevious(), extract: async () => [{ key: 'a' }] }],
  ['初回の 0 件', { extract: async () => [] }],
  ['初回の 1 件以上', {}],
  ['ログイン画面', { previous: twoPrevious(), loginPage: true }],
  ['取得の失敗', { previous: twoPrevious(), fail: 'goto' }],
] as [string, Options][]) {
  test(`直前の実行記録を読まない: ${title}`, async (t) => {
    const s = setup(t, options);
    await runWatcher(s.adapter);
    assert.deepEqual(s.recentQueries, []);
  });
}

test('run_log の detail に、応募者の情報が入らない', async (t) => {
  const previous = [seen('架空キー-001'), seen('架空キー-002')];
  for (const recentRuns of [[], [dropError, dropError]]) {
    const s = setup(t, { previous, recentRuns, extract: async () => [] });
    await runWatcher(s.adapter);
    assert.doesNotMatch(String(s.runLogs[0][3]), /架空キー/);
  }
});

test('直前の実行記録の読み取りが失敗したら例外にする。何も書かず、ブラウザは閉じ済み', async (t) => {
  const s = setup(t, { fail: 'recent', previous: twoPrevious(), extract: async () => [] });
  await assert.rejects(runWatcher(s.adapter), /recent に失敗/);
  assert.deepEqual(s.writes, []);
  assert.deepEqual(s.runLogs, []);
  assert.equal(s.closeCount(), 1);
});
