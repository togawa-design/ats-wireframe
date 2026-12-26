// runWatcher のテスト。Secret Manager・ブラウザ・DB はすべて差し替え、外部には接続しない。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Page } from 'playwright';
import { pool } from './db';
import * as secrets from './secrets';
import { MediaAdapter, runWatcher, WatcherRecord } from './watcher-core';

type Fail = 'secret' | 'launch' | 'newContext' | 'newPage' | 'goto' | 'close' | 'select';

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
  return { adapter, events, runLogs, writes, recentQueries, closeCount, extractCalls: () => extractCalls };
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
