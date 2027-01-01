// e2e/line-inbox.spec.ts 用。LINE の受信（ADR-0004 の 4 節）を、実際の DB と Storage エミュレーターで動かし、結果を JSON で標準出力に返す。
// 実行: LINE_INBOX_DB='{"run":"x","mode":"flow"}' npx tsx --conditions=react-server e2e/line-inbox.db.ts
//       （Storage エミュレーターが要る。mode=perf は手で実行する。件数の多いデータの計測）
// LINE は 127.0.0.1 の偽の API に向ける（本物には届かない。トークンと署名の鍵は架空）。書き込み先は localhost の E2E 用 DB だけ。
// データはすべて架空。
// 注意: Storage エミュレーターは ifGenerationMatch を無視して上書きする（412 の扱いは src/lib/line/inbox.gcs.test.ts で確かめる）。
import { createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { E2E_DATABASE_URL } from "./database-url";

const databaseUrl = process.env.LINE_INBOX_DB_URL ?? E2E_DATABASE_URL;
if (!["localhost", "127.0.0.1"].includes(new URL(databaseUrl).hostname)) throw new Error("localhost の DB だけ");
const storageHost = process.env.FIREBASE_STORAGE_EMULATOR_HOST;
if (!storageHost || !/^(localhost|127\.0\.0\.1):\d+$/.test(storageHost)) throw new Error("手元の Storage エミュレーターが必要です");

type Input = { run: string; mode: string; events?: number; images?: number };
const input = JSON.parse(process.env.LINE_INBOX_DB!) as Input;
const prefix = `e2e-li-${input.run}-`;
const inboxBucketName = `e2e-li-inbox-${input.run}`;
const stateBucketName = `e2e-li-state-${input.run}`;
const SECRET = "fake-secret-for-test";

process.env.DATABASE_URL = databaseUrl;
process.env.FIREBASE_AUTH_EMULATOR_HOST ||= "localhost:9099";
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = "fujiarte-ats-e2e";
process.env.FIREBASE_STORAGE_BUCKET = "fujiarte-ats-e2e.firebasestorage.app";
process.env.LINE_CHANNEL_ACCESS_TOKEN = "fake-token-for-test";
process.env.LINE_CHANNEL_SECRET = SECRET;
process.env.LINE_INBOX_BUCKET = inboxBucketName;
process.env.MAINTENANCE_STATE_BUCKET = stateBucketName;
process.env.MAINTENANCE_STATE_CACHE_MS = "0";
delete process.env.K_SERVICE;

const stub = (request: string, exports: object) => {
  const id = require.resolve(request);
  require.cache[id] = { id, filename: id, loaded: true, exports } as unknown as NodeJS.Module;
};
stub("next/headers", { headers: async () => new Headers() });

const logs: string[] = [];
console.log = (line: unknown) => void logs.push(String(line));
console.warn = console.log;
console.error = console.log;

// ---- 偽の LINE の画像の取得。メッセージ ID の先頭で動きを決める（1=成功、404、410、500、900=20MB 超） ----
const fetched: Record<string, number> = {};
const failing = new Set<string>();
const imageBytes = (id: string) => Buffer.from(`fake-png-${id}`);
const server = http.createServer((req, res) => {
  const id = /^\/v2\/bot\/message\/(\d+)\/content$/.exec(req.url ?? "")?.[1];
  if (!id || req.headers.authorization !== "Bearer fake-token-for-test") {
    res.writeHead(400).end();
    return;
  }
  fetched[id] = (fetched[id] ?? 0) + 1;
  if (id.startsWith("404") || id.startsWith("410")) return void res.writeHead(Number(id.slice(0, 3))).end();
  if (id.startsWith("500") && !failing.has(id)) {
    // 1 回目だけ失敗し、LINE の再送では成功する
    failing.add(id);
    return void res.writeHead(500).end();
  }
  const body = id.startsWith("900") ? Buffer.alloc(20 * 1024 * 1024 + 1) : imageBytes(id);
  res.writeHead(200, { "content-type": "image/png" });
  res.end(body);
});

let seq = 0;
const runDigits = input.run.replace(/\D/g, "").slice(0, 13).padStart(13, "0");
const eventId = () => `01${runDigits}${String(seq++).padStart(11, "0")}`;
const messageId = (kind = "1") => `${kind}${runDigits}${seq++}`;
const BASE_TS = Date.parse("2026-12-01T00:00:00.000Z");
type Ev = ReturnType<typeof textEvent> | ReturnType<typeof imageEvent>;
const textEvent = (userId: string, body = "架空のメッセージ", ts = BASE_TS + seq * 1000) => ({
  type: "message",
  replyToken: "fake-reply-token",
  webhookEventId: eventId(),
  timestamp: ts,
  source: { type: "user", userId },
  message: { type: "text", id: messageId(), text: body },
});
const imageEvent = (userId: string, kind = "1", ts = BASE_TS + seq * 1000) => ({
  type: "message",
  replyToken: "fake-reply-token",
  webhookEventId: eventId(),
  timestamp: ts,
  source: { type: "user", userId },
  message: { type: "image", id: messageId(kind) },
});

async function main() {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.LINE_API_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // 画像を保存した直前・直後に割り込めるようにする（応募者の削除との競合の確認用）
  type Hook = (applicantId: string) => Promise<void>;
  const noop: Hook = async () => {};
  const hooks: { before: Hook; after: Hook } = { before: noop, after: noop };
  const actualStorage = await import("../src/lib/firebase/storage");
  const storage = { ...actualStorage };
  stub("../src/lib/firebase/storage", {
    ...storage,
    saveInboundLineImage: async (...args: Parameters<typeof storage.saveInboundLineImage>) => {
      await hooks.before(args[0]);
      const path = await storage.saveInboundLineImage(...args);
      await hooks.after(args[0]);
      return path;
    },
  });

  const { lineApiBaseUrl } = await import("../src/lib/line/broadcast-api");
  if (lineApiBaseUrl() !== process.env.LINE_API_BASE_URL) throw new Error("偽の LINE に向いていない");
  const { prisma } = await import("../src/lib/prisma");
  const { POST } = await import("../src/app/api/webhooks/line/route");
  const inbox = await import("../src/lib/line/inbox");
  const { getStorage } = await import("firebase-admin/storage");
  const { adminApp } = await import("../src/lib/firebase/admin");
  const inboxBucket = getStorage(adminApp).bucket(inboxBucketName);
  const documents = getStorage(adminApp).bucket(process.env.FIREBASE_STORAGE_BUCKET!);
  const stateFile = getStorage(adminApp).bucket(stateBucketName).file("state.json");

  const setState = (enabled: boolean | "broken") =>
    stateFile.save(
      enabled === "broken" ? "{broken" : JSON.stringify({ version: 1, enabled, bypass: [], windows: [] }),
      { resumable: false, contentType: "application/json" }
    );

  async function post(events: object[], opts: { signature?: string } = {}) {
    const body = JSON.stringify({ destination: "Ufake", events });
    const signature = opts.signature ?? createHmac("sha256", SECRET).update(body).digest("base64");
    const res = await POST(
      new Request("http://localhost/api/webhooks/line", { method: "POST", headers: { "x-line-signature": signature }, body })
    );
    return res.status;
  }

  let people = 0;
  async function applicant() {
    const n = people++;
    const userId = `U${input.run.slice(-20)}-${n}`;
    const row = await prisma.applicant.create({
      data: { last_name: "架空", first_name: `受信${n}`, email: `${prefix}${n}@example.com`, line_user_id: userId },
    });
    return { id: row.id, userId };
  }

  const objects = async () => (await inboxBucket.getFiles())[0].map((f) => f.name).sort();
  const imagesOf = async (applicantId: string) =>
    (await documents.getFiles({ prefix: `line-messages/${applicantId}/` }))[0].map((f) => f.name).sort();
  const rowsOf = (applicantId: string) =>
    prisma.lineMessage.findMany({ where: { applicant_id: applicantId }, orderBy: { sent_at: "asc" } });
  const view = async (applicantId: string) =>
    Promise.all(
      (await rowsOf(applicantId)).map(async (r) => ({
        event: r.webhook_event_id,
        type: r.message_type,
        direction: r.direction,
        content: r.content,
        sentAt: r.sent_at.getTime(),
        file: r.file_url,
        bytes: r.file_url ? (await documents.file(r.file_url).download())[0].toString() : null,
      }))
    );
  const counts = (r: { recorded: number; duplicate: number; skipped: number; failed: number; truncated: boolean }) => ({
    recorded: r.recorded,
    duplicate: r.duplicate,
    skipped: r.skipped,
    failed: r.failed,
    truncated: r.truncated,
  });

  async function cleanup() {
    const rows = await prisma.applicant.findMany({ where: { email: { startsWith: prefix } }, select: { id: true } });
    for (const { id } of rows) await storage.deleteApplicantFiles(id);
    await prisma.applicant.deleteMany({ where: { email: { startsWith: prefix } } });
    await inboxBucket.deleteFiles({ force: true });
    await getStorage(adminApp).bucket(stateBucketName).deleteFiles({ force: true });
  }

  // ---- ためる → 取り込む ----
  async function flow() {
    const a = await applicant();
    // 記録済みのイベント（通常の受信）
    await setState(false);
    const already = textEvent(a.userId, "記録済み");
    const alreadyStatus = await post([already]);

    await setState(true);
    const events: Ev[] = [
      textEvent(a.userId, "ためるテキスト"),
      imageEvent(a.userId),
      imageEvent(a.userId, "404"),
      imageEvent(a.userId, "410"),
      imageEvent(a.userId, "900"),
      textEvent("Unobody", "未登録の人"),
      already,
    ];
    const lost = imageEvent(a.userId);
    events.push(lost);
    const first = await post(events);
    const stored = await objects();
    const again = await post(events);
    const storedAgain = await objects();
    const rowsDuring = (await rowsOf(a.id)).length;
    const imagesDuring = (await imagesOf(a.id)).length;
    const text = inbox.pendingObjectName(events[0]);
    const pendingText = JSON.parse((await inboxBucket.file(text).download())[0].toString());

    // 置いた画像が消えている
    await inboxBucket.file(inbox.mediaObjectName(lost)).delete();

    await setState(false);
    const imported = counts(await inbox.importLineInbox());
    const rows = await view(a.id);
    const images = await imagesOf(a.id);
    const after = await objects();
    const second = counts(await inbox.importLineInbox());
    return {
      alreadyStatus,
      first,
      again,
      storedCount: stored.length,
      pendingCount: stored.filter((n) => n.startsWith("pending/")).length,
      sameObjects: JSON.stringify(stored) === JSON.stringify(storedAgain),
      rowsDuring,
      imagesDuring,
      pendingKeys: Object.keys(pendingText).sort(),
      imported,
      second,
      rows,
      images,
      after,
      expected: events.map((e) => ({ event: e.webhookEventId, ts: e.timestamp, messageId: e.message.id })),
      applicantId: a.id,
      logsLeak: logs.some((l) => l.includes(a.userId) || l.includes("ためるテキスト")),
    };
  }

  // ---- 通常の受信と、受け取る順 ----
  async function normal() {
    const a = await applicant();
    await setState(false);
    const text = textEvent(a.userId, "通常");
    const image = imageEvent(a.userId);
    const big = imageEvent(a.userId, "900");
    const gone = imageEvent(a.userId, "404");
    const statuses = [await post([text, image, big, gone]), await post([text, image, big, gone])];
    const rows = await view(a.id);
    const fetchCounts = [image, big, gone].map((e) => fetched[e.message.id]);

    // 同じイベントを同時に 2 本
    const twin = imageEvent(a.userId);
    const parallel = await Promise.all([post([twin]), post([twin])]);
    const twinRows = (await rowsOf(a.id)).filter((r) => r.webhook_event_id === twin.webhookEventId);
    const twinFile = twinRows[0]?.file_url ? (await documents.file(twinRows[0].file_url).exists())[0] : false;

    // 画像の取得の失敗は 500、再送で成功する
    const flaky = imageEvent(a.userId, "500");
    const following = textEvent(a.userId, "失敗の後ろ");
    const failed = await post([flaky, following]);
    const rowsAfterFail = (await rowsOf(a.id)).filter((r) => [following.webhookEventId, flaky.webhookEventId].includes(r.webhook_event_id!)).length;
    const retried = await post([flaky, following]);
    const rowsAfterRetry = (await rowsOf(a.id)).filter((r) => [following.webhookEventId, flaky.webhookEventId].includes(r.webhook_event_id!)).length;

    const total = (await rowsOf(a.id)).length;
    const nothing = [
      await post([textEvent(a.userId)], { signature: "x" }),
      await post([{ ...textEvent(a.userId), webhookEventId: "../x" }]),
      await post([]),
    ];
    await setState("broken");
    const unknown = await post([textEvent(a.userId)]);
    await setState(true);
    const flakyStored = imageEvent(a.userId, "500");
    const storedText = textEvent(a.userId);
    const storeFailed = await post([flakyStored, storedText]);
    const storedAfterFail = await objects();
    const storeRetried = await post([flakyStored, storedText]);
    const storedAfterRetry = await objects();
    return {
      statuses,
      rows,
      fetchCounts,
      events: { text: text.timestamp, image: image.webhookEventId },
      applicantId: a.id,
      parallel,
      twinRows: twinRows.length,
      twinFile,
      failed,
      rowsAfterFail,
      retried,
      rowsAfterRetry,
      nothing,
      unknown,
      totalUnchanged: (await rowsOf(a.id)).length === total,
      storeFailed,
      storedAfterFail: storedAfterFail.length,
      storeRetried,
      storedAfterRetry: storedAfterRetry.length,
    };
  }

  // ---- LINE を紐付ける前のイベントは記録しない（2 分の幅） ----
  async function linked() {
    const a = await applicant();
    const at = new Date(BASE_TS + 3_600_000);
    await prisma.applicant.update({ where: { id: a.id }, data: { line_linked_at: at } });
    await setState(true);
    const old = imageEvent(a.userId, "1", at.getTime() - 120_001);
    const edge = textEvent(a.userId, "境目", at.getTime() - 120_000);
    const later = textEvent(a.userId, "後", at.getTime() + 1000);
    const status = await post([old, edge, later]);
    await setState(false);
    const imported = counts(await inbox.importLineInbox());
    return {
      status,
      imported,
      contents: (await rowsOf(a.id)).map((r) => r.content),
      images: await imagesOf(a.id),
      left: await objects(),
    };
  }

  // ---- 読めないファイルは残し、名前の時刻を期限の警告に入れる ----
  async function invalid() {
    const a = await applicant();
    await setState(true);
    const good = textEvent(a.userId);
    await post([good]);
    const broken = textEvent(a.userId, "壊す", BASE_TS - 3_600_000);
    await inboxBucket.file(inbox.pendingObjectName(broken)).save("{broken", { resumable: false });
    await setState(false);
    const now = new Date(broken.timestamp + 50 * 3_600_000);
    const r = await inbox.importLineInbox(now);
    return {
      result: counts(r),
      oldestFailedHours: r.oldestFailedHours,
      targeted: logs.some((l) => l.includes('"invalid_record"') && l.includes(broken.webhookEventId)),
      left: await objects(),
      expectedLeft: [inbox.pendingObjectName(broken)],
    };
  }

  // ---- 同時に 2 本の取り込み ----
  async function concurrent() {
    const a = await applicant();
    await setState(true);
    const events: Ev[] = Array.from({ length: 40 }, (_, i) => (i % 2 ? imageEvent(a.userId) : textEvent(a.userId)));
    const status = await post(events);
    await setState(false);
    const [x, y] = await Promise.all([inbox.importLineInbox(), inbox.importLineInbox()]);
    const failedRuns = x.failed + y.failed;
    const third = counts(await inbox.importLineInbox());
    const rows = await view(a.id);
    return {
      status,
      recorded: x.recorded + y.recorded,
      duplicate: x.duplicate + y.duplicate,
      failedRuns,
      failedReasons: logs.filter((l) => l.includes('"line.inbox_failed"')).map((l) => JSON.parse(l).reason as string),
      third,
      rows: rows.length,
      distinct: new Set(rows.map((r) => r.event)).size,
      brokenImages: rows.filter((r) => r.type === "image" && !r.bytes).length,
      images: (await imagesOf(a.id)).length,
      left: await objects(),
    };
  }

  // ---- 途中で落ちた後のやり直し ----
  async function retry() {
    const a = await applicant();
    await setState(true);
    const bad = imageEvent(a.userId);
    const good = textEvent(a.userId);
    await post([bad, good]);
    await setState(false);

    const name = `li_fail_${runDigits}`;
    await prisma.$executeRawUnsafe(
      `CREATE FUNCTION ${name}() RETURNS trigger AS $$ BEGIN IF NEW.webhook_event_id = '${bad.webhookEventId}' THEN RAISE EXCEPTION 'forced'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`
    );
    let failed: ReturnType<typeof counts>;
    let oldestFailedHours: number | undefined;
    try {
      await prisma.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE INSERT ON "LineMessage" FOR EACH ROW EXECUTE FUNCTION ${name}()`);
      const r = await inbox.importLineInbox();
      failed = counts(r);
      oldestFailedHours = r.oldestFailedHours;
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name} ON "LineMessage"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${name}()`);
    }
    const leftAfterFail = await objects();
    const imagesAfterFail = await imagesOf(a.id);

    // 画像を保存した直後に落ちた状態（行はまだない）。同じ場所に上書きし、増えない
    await storage.saveInboundLineImage(a.id, bad.webhookEventId, Buffer.from("half-written"), "image/png");
    const recovered = counts(await inbox.importLineInbox());
    const rows = await view(a.id);
    const images = await imagesOf(a.id);

    // 記録した直後、ためたファイルを消す前に落ちた状態
    await setState(true);
    await post([bad]);
    await setState(false);
    const redo = counts(await inbox.importLineInbox());
    return {
      failed,
      hasOldest: typeof oldestFailedHours === "number" && oldestFailedHours > 0,
      leftAfterFail: leftAfterFail.map((n) => n.split("/")[0]),
      imagesAfterFail,
      recovered,
      rows,
      images,
      redo,
      rowsAfterRedo: (await rowsOf(a.id)).length,
      imageIntact: (await view(a.id)).find((r) => r.event === bad.webhookEventId)?.bytes,
      badBytes: imageBytes(bad.message.id).toString(),
      left: await objects(),
    };
  }

  // ---- 取り込みと応募者の削除の競合 ----
  async function deletion() {
    const out = [];
    /** 応募者の削除の画面と同じ順（DB を消してから、ファイルを消す） */
    const remove = async (id: string) => {
      await prisma.applicant.delete({ where: { id } });
      await storage.deleteApplicantFiles(id);
    };
    for (const when of ["beforeSave", "afterSave", "afterImport"] as const) {
      const a = await applicant();
      await setState(true);
      await post([imageEvent(a.userId), textEvent(a.userId)].slice(0, when === "afterImport" ? 2 : 1));
      await setState(false);
      let done = false;
      const once = async (id: string) => {
        if (done || id !== a.id) return;
        done = true;
        await remove(id);
      };
      if (when === "beforeSave") hooks.before = once;
      if (when === "afterSave") hooks.after = once;
      const result = counts(await inbox.importLineInbox());
      hooks.before = hooks.after = noop;
      if (when === "afterImport") await remove(a.id);
      out.push({
        when,
        result,
        rows: await prisma.lineMessage.count({ where: { applicant_id: a.id } }),
        images: await imagesOf(a.id),
        left: await objects(),
      });
    }
    return out;
  }

  /** ためたファイルを直接置く（件数が多い確認用。中身は storeInboundEvents と同じ形） */
  async function seedPending(userId: string, n: number, images: number) {
    const events = Array.from({ length: n }, (_, i) => (i < images ? imageEvent(userId) : textEvent(userId)));
    for (let i = 0; i < events.length; i += 25) {
      await Promise.all(
        events.slice(i, i + 25).map(async (e) => {
          const isImage = e.message.type === "image";
          if (isImage) await inboxBucket.file(inbox.mediaObjectName(e)).save(imageBytes(e.message.id), { resumable: false });
          await inboxBucket.file(inbox.pendingObjectName(e)).save(
            JSON.stringify({
              v: 1,
              webhookEventId: e.webhookEventId,
              timestamp: e.timestamp,
              userId,
              kind: e.message.type,
              messageId: e.message.id,
              ...("text" in e.message ? { text: e.message.text } : { image: "stored", imageContentType: "image/png" }),
            }),
            { resumable: false, contentType: "application/json" }
          );
        })
      );
    }
    return events;
  }

  // ---- 時間の枠で区切り、次の回で続きから終わる ----
  async function truncate() {
    const a = await applicant();
    const n = input.events ?? 1000;
    const events = await seedPending(a.userId, n, 0);
    const runs: { recorded: number; truncated: boolean }[] = [];
    let firstRunOldest = false;
    for (let i = 0; i < 100; i++) {
      // 1000 件は終わらず、各回で少しは進む長さ
      const r = await inbox.importLineInbox(new Date(), 200);
      runs.push({ recorded: r.recorded, truncated: r.truncated });
      if (i === 0) {
        const got = (await rowsOf(a.id)).map((x) => x.webhook_event_id);
        firstRunOldest = JSON.stringify(got) === JSON.stringify(events.slice(0, got.length).map((e) => e.webhookEventId));
      }
      if (!r.truncated) break;
    }
    const rows = await rowsOf(a.id);
    return { n, runs, firstRunOldest, rows: rows.length, left: (await objects()).length };
  }

  // ---- 件数の多いデータの計測（手で実行） ----
  async function perf() {
    const a = await applicant();
    await setState(true);
    const webhook: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t = performance.now();
      await post([textEvent(a.userId)]);
      webhook.push(performance.now() - t);
    }
    webhook.sort((x, y) => x - y);
    await inboxBucket.deleteFiles({ force: true });
    const n = input.events ?? 1000;
    const seedStart = performance.now();
    await seedPending(a.userId, n, input.images ?? 0);
    const seedMs = Math.round(performance.now() - seedStart);
    await setState(false);
    const runs = [];
    for (let i = 0; i < 100; i++) {
      const t = performance.now();
      const r = await inbox.importLineInbox();
      runs.push({ ms: Math.round(performance.now() - t), ...counts(r) });
      if (!r.truncated) break;
    }
    return { events: n, images: input.images ?? 0, seedMs, webhookP95Ms: Math.round(webhook[18]), runs, rows: (await rowsOf(a.id)).length };
  }

  const modes: Record<string, () => Promise<unknown>> = { flow, normal, linked, invalid, concurrent, retry, deletion, truncate, perf };
  try {
    if (input.mode === "cleanup") {
      await cleanup();
      return { done: true };
    }
    return await modes[input.mode]();
  } finally {
    await prisma.$disconnect();
    server.close();
    server.closeAllConnections();
  }
}

main().then(
  (out) => process.stdout.write(JSON.stringify(out), () => process.exit(0)),
  (e) => {
    process.stderr.write(String(e?.stack ?? e));
    process.exit(1);
  }
);
