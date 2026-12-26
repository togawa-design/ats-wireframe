// 各媒体の extract のテスト。ブラウザも媒体のサイトも使わず、Page の偽物で確かめる。データは架空。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import { dodaAdapter } from './adapters/doda';
import { kimisukaAdapter } from './adapters/kimisuka';
import { mynaviAdapter } from './adapters/mynavi';

const SCREEN_TEXT = 'テスト花子';

/** 例外になり、決まった文で、画面の文字が入らないことを確かめる */
async function assertFixedError(promise: Promise<unknown>, message: string) {
  await assert.rejects(promise, (err: Error) => {
    assert.equal(err.message, message);
    assert.ok(!String(err.stack).includes(SCREEN_TEXT));
    return true;
  });
}

// ---- DODA ----

type FakeResponse = { url(): string; json(): Promise<unknown> };

/** response が null なら、応答が来ずに時間切れになる */
function dodaPage(response: { json(): Promise<unknown> } | null): Page {
  return {
    async waitForResponse(predicate: (res: FakeResponse) => boolean) {
      if (!response) throw new Error(`Timeout ${SCREEN_TEXT}`);
      const res = { url: () => 'https://example.invalid/ApplicantManagement_Submit', json: response.json };
      assert.equal(predicate(res), true);
      assert.equal(predicate({ ...res, url: () => 'https://example.invalid/other' }), false);
      return res;
    },
    async click() {
      throw new Error('クリック先が無くても先に進む');
    },
    async waitForTimeout() {},
  } as unknown as Page;
}

const dodaBody = (list: unknown) => ({ json: async () => ({ data: { applicantManagementListDisplay: list } }) });

test('DODA: 一覧が取れたら、件数ぶんを applyNumber の文字列を key にして返す', async () => {
  const records = await dodaAdapter.extract(
    dodaPage(dodaBody([{ applyNumber: 1001, name: SCREEN_TEXT }, { applyNumber: 1002, name: 'テスト太郎' }]))
  );
  assert.deepEqual(records.map((r) => r.key), ['1001', '1002']);
});

test('DODA: 応答の一覧が空の配列なら、本当に 0 件として空を返す', async () => {
  assert.deepEqual(await dodaAdapter.extract(dodaPage(dodaBody([]))), []);
});

test('DODA: 応答が来なければ、決まった文の例外', async () => {
  await assertFixedError(dodaAdapter.extract(dodaPage(null)), '応募者一覧の応答が届きませんでした');
});

test('DODA: 応答が JSON でなければ、決まった文の例外（元の文は出さない）', async () => {
  const page = dodaPage({
    json: async () => {
      throw new SyntaxError(`Unexpected token: <html>${SCREEN_TEXT}`);
    },
  });
  await assertFixedError(dodaAdapter.extract(page), '応募者一覧の応答の形が想定と違います');
});

test('DODA: 一覧の項目が無い・配列でないときは、決まった文の例外', async () => {
  const bodies = [
    null,
    {},
    { data: null, message: SCREEN_TEXT },
    { data: {} },
    { data: { applicantManagementListDisplay: null } },
    { data: { applicantManagementListDisplay: { name: SCREEN_TEXT } } },
  ];
  for (const body of bodies) {
    await assertFixedError(
      dodaAdapter.extract(dodaPage({ json: async () => body })),
      '応募者一覧の応答の形が想定と違います'
    );
  }
});

// ---- キミスカ ----

function kimisukaPage(headers: string[], rows: string[][], calls: string[] = []): Page {
  return {
    async waitForSelector() {
      throw new Error('行が無くて時間切れでも先に進む');
    },
    async waitForTimeout() {},
    async $$eval(selector: string) {
      calls.push(selector);
      return selector === 'th' ? headers : rows;
    },
  } as unknown as Page;
}

test('キミスカ: 一覧が取れたら、ID を key にして返し、ID が空の行は除く', async () => {
  const records = await kimisukaAdapter.extract(
    kimisukaPage(['ID', '氏名', '大学'], [['K001', SCREEN_TEXT, '架空大学'], ['', '空の行', ''], ['K002', 'テスト太郎', '']])
  );
  assert.deepEqual(records.map((r) => r.key), ['K001', 'K002']);
  assert.equal(records[0].label, `${SCREEN_TEXT}（架空大学）`);
});

test('キミスカ: 見出しがあって行が 0 件なら、空を返す', async () => {
  assert.deepEqual(await kimisukaAdapter.extract(kimisukaPage(['ID', '氏名', '大学'], [])), []);
});

test('キミスカ: 見出しが無ければ例外にし、行は読みに行かない', async () => {
  for (const headers of [[], [SCREEN_TEXT, '氏名'], ['会員ID']]) {
    const calls: string[] = [];
    await assertFixedError(
      kimisukaAdapter.extract(kimisukaPage(headers, [[SCREEN_TEXT]], calls)),
      '応募者一覧の表が見つかりませんでした'
    );
    assert.deepEqual(calls, ['th']);
  }
});

// ---- マイナビ ----

const mynaviActions = {
  async click() {
    throw new Error('クリック先が無くても先に進む');
  },
  async waitForFunction() {
    throw new Error('表が揃わず時間切れでも先に進む');
  },
  async waitForTimeout() {},
};

/** evaluate は呼び出し順に、1 回目が行、2 回目が見出しの有無 */
function mynaviPage(records: Record<string, string | null>[], hasHeader: boolean): Page {
  const returns: unknown[] = [records, hasHeader];
  return {
    ...mynaviActions,
    async evaluate() {
      assert.ok(returns.length > 0, 'evaluate の呼び出しが多すぎる');
      return returns.shift();
    },
  } as unknown as Page;
}

test('マイナビ: 一覧が取れたら、応募者管理 ID を key にして返す', async () => {
  const records = await mynaviAdapter.extract(
    mynaviPage(
      [{ '氏名応募者管理ID': `${SCREEN_TEXT} AB123456` }, { '氏名応募者管理ID': 'テスト太郎 CD789012' }],
      true
    )
  );
  assert.deepEqual(records.map((r) => r.key), ['AB123456', 'CD789012']);
});

test('マイナビ: 見出しがあって行が 0 件なら、空を返す', async () => {
  assert.deepEqual(await mynaviAdapter.extract(mynaviPage([], true)), []);
});

test('マイナビ: 見出しが無ければ、行が取れていても決まった文の例外', async () => {
  for (const records of [[], [{ '氏名応募者管理ID': `${SCREEN_TEXT} AB123456` }]]) {
    await assertFixedError(
      mynaviAdapter.extract(mynaviPage(records, false)),
      '応募者一覧の表が見つかりませんでした'
    );
  }
});

/** evaluate の関数を、見出し（thead th）だけを持つ偽の document で実際に動かす。行の表は無し */
function mynaviPageWithHeaders(headers: string[]): Page {
  return {
    ...mynaviActions,
    async evaluate(fn: () => unknown) {
      const g = globalThis as { document?: unknown };
      const before = g.document;
      g.document = {
        querySelectorAll: (selector: string) =>
          selector === 'thead th' ? headers.map((textContent) => ({ textContent })) : [],
      };
      try {
        return fn();
      } finally {
        g.document = before;
      }
    },
  } as unknown as Page;
}

test('マイナビ: 見出しの判定は、改行や空白を除いて「氏名応募者管理ID」を探す', async () => {
  assert.deepEqual(await mynaviAdapter.extract(mynaviPageWithHeaders(['選考状況', '\n 氏名 \n 応募者管理ID '])), []);
  await assertFixedError(
    mynaviAdapter.extract(mynaviPageWithHeaders(['氏名', SCREEN_TEXT])),
    '応募者一覧の表が見つかりませんでした'
  );
});
