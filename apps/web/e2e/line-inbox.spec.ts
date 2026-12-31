import { exec } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { test, expect } from "@playwright/test";

// LINE の受信（ADR-0004 の 4 節）を、実際の DB と Storage エミュレーターで確かめる。
// 本体は e2e/line-inbox.db.ts。LINE は 127.0.0.1 の偽の API で、本物には届かない。データはすべて架空。

const run = `${Date.now()}`;
const IMAGE_MISSING = "（画像を受け取れませんでした）";

test.describe.configure({ timeout: 120_000 });

async function runDb<T>(mode: string, runId: string): Promise<T> {
  const { stdout } = await promisify(exec)("npx tsx --conditions=react-server e2e/line-inbox.db.ts", {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, LINE_INBOX_DB: JSON.stringify({ run: runId, mode }) },
    maxBuffer: 10 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

const scenario = (name: string, mode: string, index: number, check: (out: never) => void) =>
  test(name, async () => {
    const id = `${run}${index}`;
    try {
      check((await runDb(mode, id)) as never);
    } finally {
      await runDb("cleanup", id);
    }
  });

type Counts = { recorded: number; duplicate: number; skipped: number; failed: number; truncated: boolean };
const counts = (c: Partial<Counts>): Counts => ({ recorded: 0, duplicate: 0, skipped: 0, failed: 0, truncated: false, ...c });
type Row = { event: string; type: string; direction: string; content: string | null; sentAt: number; file: string | null; bytes: string | null };

scenario("メンテナンス中にためて、切った後に取り込む", "flow", 1, (out: {
  alreadyStatus: number; first: number; again: number; storedCount: number; pendingCount: number; sameObjects: boolean;
  rowsDuring: number; imagesDuring: number; pendingKeys: string[]; imported: Counts; second: Counts; rows: Row[];
  images: string[]; after: string[]; expected: { event: string; ts: number; messageId: string }[]; applicantId: string; logsLeak: boolean;
}) => {
  expect([out.alreadyStatus, out.first, out.again]).toEqual([200, 200, 200]);
  // pending は 8 件、media は取れた画像の 2 件
  expect(out.pendingCount).toBe(8);
  expect(out.storedCount).toBe(10);
  expect(out.sameObjects).toBe(true);
  // ためている間は、記録済みの 1 行だけで、画像も置かない
  expect(out.rowsDuring).toBe(1);
  expect(out.imagesDuring).toBe(0);
  expect(out.pendingKeys).toEqual(["kind", "messageId", "text", "timestamp", "userId", "v", "webhookEventId"]);
  expect(out.imported).toEqual(counts({ recorded: 6, duplicate: 1, skipped: 1 }));
  expect(out.second).toEqual(counts({}));
  expect(out.after).toEqual([]);
  expect(out.logsLeak).toBe(false);

  const [text, image, gone404, gone410, big, , already, lost] = out.expected;
  const row = (e: { event: string }) => out.rows.find((r) => r.event === e.event)!;
  expect(out.rows).toHaveLength(7);
  for (const e of [text, image, gone404, gone410, big, already, lost]) {
    expect(row(e).sentAt).toBe(e.ts);
    expect(row(e).direction).toBe("inbound");
  }
  expect(row(text)).toMatchObject({ type: "text", content: "ためるテキスト", file: null });
  expect(row(image)).toMatchObject({
    type: "image",
    content: null,
    file: `line-messages/${out.applicantId}/in-${image.event}.png`,
    bytes: `fake-png-${image.messageId}`,
  });
  for (const e of [gone404, gone410, big, lost]) expect(row(e)).toMatchObject({ type: "image", content: IMAGE_MISSING, file: null });
  expect(out.images).toEqual([`line-messages/${out.applicantId}/in-${image.event}.png`]);
});

scenario("通常の受信は重複を除き、受け取れないときは何も残さない", "normal", 2, (out: {
  statuses: number[]; rows: Row[]; fetchCounts: number[]; events: { text: number; image: string }; applicantId: string;
  parallel: number[]; twinRows: number; twinFile: boolean; failed: number; rowsAfterFail: number; retried: number;
  rowsAfterRetry: number; nothing: number[]; unknown: number; totalUnchanged: boolean; storeFailed: number;
  storedAfterFail: number; storeRetried: number; storedAfterRetry: number;
}) => {
  expect(out.statuses).toEqual([200, 200]);
  expect(out.rows).toHaveLength(4);
  expect(out.rows[0]).toMatchObject({ content: "通常", sentAt: out.events.text });
  expect(out.rows[1]).toMatchObject({ file: `line-messages/${out.applicantId}/in-${out.events.image}.png` });
  expect(out.rows.slice(2).map((r) => r.content)).toEqual([IMAGE_MISSING, IMAGE_MISSING]);
  // 再送では画像を取りに行かない
  expect(out.fetchCounts).toEqual([1, 1, 1]);
  expect(out.parallel).toEqual([200, 200]);
  expect(out.twinRows).toBe(1);
  expect(out.twinFile).toBe(true);
  expect([out.failed, out.rowsAfterFail, out.retried, out.rowsAfterRetry]).toEqual([500, 1, 200, 2]);
  // 署名の誤り・ID の形の誤り・events が空
  expect(out.nothing).toEqual([401, 500, 200]);
  expect(out.unknown).toBe(503);
  expect(out.totalUnchanged).toBe(true);
  // 失敗した 1 件があっても、後ろのテキストは置く。再送で残りの画像と pending が増える
  expect([out.storeFailed, out.storedAfterFail, out.storeRetried, out.storedAfterRetry]).toEqual([500, 1, 200, 3]);
});

scenario("LINE を紐付ける前のイベントは、記録せずに消す", "linked", 7, (out: {
  status: number; imported: Counts; contents: string[]; images: string[]; left: string[];
}) => {
  expect(out.status).toBe(200);
  expect(out.imported).toEqual(counts({ recorded: 2, skipped: 1 }));
  expect(out.contents).toEqual(["境目", "後"]);
  expect([out.images, out.left]).toEqual([[], []]);
});

scenario("形の合わないファイルは残し、名前の時刻を期限の警告に入れる", "invalid", 8, (out: {
  result: Counts; oldestFailedHours: number; targeted: boolean; left: string[]; expectedLeft: string[];
}) => {
  expect(out.result).toEqual(counts({ recorded: 1, failed: 1 }));
  expect(out.oldestFailedHours).toBe(50);
  expect(out.targeted).toBe(true);
  expect(out.left).toEqual(out.expectedLeft);
});

scenario("同時に 2 本の取り込みでも、行も画像も増えない", "concurrent", 3, (out: {
  status: number; recorded: number; duplicate: number; failedRuns: number; third: Counts; rows: number; distinct: number;
  brokenImages: number; images: number; left: string[];
}) => {
  expect(out.status).toBe(200);
  expect(out.recorded).toBe(40);
  expect([out.rows, out.distinct, out.images, out.brokenImages]).toEqual([40, 40, 20, 0]);
  // 相手が先に画像を消した直後に読むと失敗に数えることがあるが、次の回には残らない
  expect(out.third.failed).toBe(0);
  expect(out.left).toEqual([]);
});

scenario("途中で失敗・停止しても、やり直しで 1 回だけ記録される", "retry", 4, (out: {
  failed: Counts; hasOldest: boolean; leftAfterFail: string[]; imagesAfterFail: string[]; recovered: Counts; rows: Row[];
  images: string[]; redo: Counts; rowsAfterRedo: number; imageIntact: string; badBytes: string; left: string[];
}) => {
  expect(out.failed).toEqual(counts({ recorded: 1, failed: 1 }));
  expect(out.hasOldest).toBe(true);
  expect(out.leftAfterFail).toEqual(["media", "pending"]);
  expect(out.imagesAfterFail).toEqual([]);
  expect(out.recovered).toEqual(counts({ recorded: 1 }));
  expect(out.rows).toHaveLength(2);
  expect(out.images).toHaveLength(1);
  expect(out.redo).toEqual(counts({ duplicate: 1 }));
  expect(out.rowsAfterRedo).toBe(2);
  expect(out.imageIntact).toBe(out.badBytes);
  expect(out.left).toEqual([]);
});

scenario("取り込み中に応募者が削除されても、行と画像が残らない", "deletion", 5, (out: {
  when: string; result: Counts; rows: number; images: string[]; left: string[];
}[]) => {
  expect(out.map((o) => o.result)).toEqual([counts({ skipped: 1 }), counts({ skipped: 1 }), counts({ recorded: 2 })]);
  for (const o of out) expect([o.when, o.rows, o.images, o.left]).toEqual([o.when, 0, [], []]);
});

scenario("件数が多いときは時間の枠で区切り、次の回で続きから終わる", "truncate", 6, (out: {
  n: number; runs: { recorded: number; truncated: boolean }[]; firstRunOldest: boolean; rows: number; left: number;
}) => {
  expect(out.runs.length).toBeGreaterThan(1);
  expect(out.runs[0].truncated).toBe(true);
  expect(out.runs.at(-1)!.truncated).toBe(false);
  expect(out.firstRunOldest).toBe(true);
  expect(out.runs.reduce((s, r) => s + r.recorded, 0)).toBe(out.n);
  expect([out.rows, out.left]).toEqual([out.n, 0]);
});
