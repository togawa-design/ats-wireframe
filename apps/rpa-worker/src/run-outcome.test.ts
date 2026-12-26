import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WatchResult } from './watcher-core';
import { httpStatusFor, logEntryFor, logEntryForException, requestIdFrom, responseBodyFor } from './run-outcome';

function result(partial: Partial<WatchResult>): WatchResult {
  return { status: 'ok', newCount: 0, totalCount: 0, newRecords: [], ...partial };
}

test('成功は 200、セッション切れは 503、取得エラーは 500 を返す', () => {
  assert.equal(httpStatusFor('ok'), 200);
  assert.equal(httpStatusFor('session_expired'), 503);
  assert.equal(httpStatusFor('error'), 500);
});

test('成功のログは INFO の rpa.watch.succeeded で、件数を出す', () => {
  const entry = logEntryFor('mynavi', result({ status: 'ok', newCount: 2, totalCount: 10 }), 'trace-1');
  assert.deepEqual(entry, {
    severity: 'INFO',
    message: '媒体の監視に成功しました（新着 2 件）',
    event: 'rpa.watch.succeeded',
    result: 'success',
    media: 'mynavi',
    newCount: 2,
    totalCount: 10,
    requestId: 'trace-1',
  });
});

test('セッション切れのログは ERROR の rpa.watch.failed で、理由を出す', () => {
  const entry = logEntryFor('doda', result({ status: 'session_expired', detail: 'ログイン画面にリダイレクトされました' }));
  assert.equal(entry.severity, 'ERROR');
  assert.equal(entry.event, 'rpa.watch.failed');
  assert.equal(entry.result, 'failure');
  assert.equal(entry.reason, 'session_expired');
  assert.equal(entry.media, 'doda');
  assert.equal(entry.detail, 'ログイン画面にリダイレクトされました');
});

test('取得エラーのログは理由 error で、長い詳細は切り詰める', () => {
  const entry = logEntryFor('kimisuka', result({ status: 'error', detail: 'x'.repeat(1000) }));
  assert.equal(entry.reason, 'error');
  assert.ok(entry.detail);
  assert.ok(entry.detail.length <= 301);
});

test('応募者の一覧（newRecords）はログに出さない', () => {
  const entry = logEntryFor(
    'mynavi',
    result({ status: 'ok', newCount: 1, totalCount: 1, newRecords: [{ key: 'k1', label: '山田 太郎' }] })
  );
  const line = JSON.stringify(entry);
  assert.ok(!line.includes('山田'));
  assert.ok(!line.includes('k1'));
});

test('例外のログは理由 exception で、メッセージを出す', () => {
  const entry = logEntryForException('mynavi', new Error('connection refused'));
  assert.equal(entry.event, 'rpa.watch.failed');
  assert.equal(entry.reason, 'exception');
  assert.equal(entry.detail, 'connection refused');
});

test('X-Cloud-Trace-Context からトレース ID を取る。無ければ undefined', () => {
  assert.equal(requestIdFrom('abc123/456;o=1'), 'abc123');
  assert.equal(requestIdFrom(undefined), undefined);
  assert.equal(requestIdFrom(''), undefined);
});

test('応答の本文には応募者の一覧を入れず、状態と件数だけ返す', () => {
  const body = responseBodyFor(
    result({ status: 'ok', newCount: 1, totalCount: 5, newRecords: [{ key: 'k1', label: '山田 太郎' }] as WatchResult['newRecords'] }),
  );
  assert.deepEqual(body, { status: 'ok', newCount: 1, totalCount: 5 });
  assert.equal('newRecords' in body, false);
});

test('失敗の応答の本文は状態と詳細を返す', () => {
  const body = responseBodyFor(result({ status: 'error', detail: 'storageState がありません' }));
  assert.deepEqual(body, { status: 'error', detail: 'storageState がありません', newCount: 0, totalCount: 0 });
});

test('0 件が続いて ok に戻したときは 200 のまま、ログは WARNING で理由を出す', () => {
  const result: WatchResult = {
    status: 'ok',
    warning: true,
    detail: '0 件が 3 回以上続いたため、本当の 0 件とみなしました（前回は 2 件）',
    newCount: 0,
    totalCount: 0,
    newRecords: [],
  };
  assert.equal(httpStatusFor(result.status), 200);
  const entry = logEntryFor('fake', result);
  assert.equal(entry.severity, 'WARNING');
  assert.equal(entry.event, 'rpa.watch.succeeded');
  assert.equal(entry.detail, result.detail);
  assert.equal(entry.totalCount, 0);
});

test('warning の無い成功のログには detail を出さない（INFO のまま）', () => {
  const entry = logEntryFor('fake', { status: 'ok', detail: '初回実行（ベースライン保存）', newCount: 0, totalCount: 0, newRecords: [] });
  assert.equal(entry.severity, 'INFO');
  assert.equal(entry.detail, undefined);
});
