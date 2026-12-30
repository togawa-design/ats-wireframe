// e2e/broadcast-job.spec.ts 用。一斉送信のジョブ（ADR-0003）を実際の DB で動かし、結果を JSON で標準出力に返す。
// 実行: BROADCAST_DB='{"run":"x","mode":"multicast"}' npx tsx --conditions=react-server e2e/broadcast-job.db.ts
// mode=perf は手で実行する（件数の多いデータの計測。ほかのテストと同時に流さない）。
// LINE は 127.0.0.1 の偽の API に向ける（本物には届かない。トークンも架空）。書き込み先は localhost の E2E 用 DB だけ。
// データはすべて架空。
import http from "node:http";
import type { AddressInfo } from "node:net";
import { E2E_DATABASE_URL } from "./database-url";

const databaseUrl = process.env.BROADCAST_DB_URL ?? E2E_DATABASE_URL;
if (!["localhost", "127.0.0.1"].includes(new URL(databaseUrl).hostname)) throw new Error("localhost の DB だけ");
process.env.DATABASE_URL = databaseUrl;
// 偽の LINE の API に向けられるのは、エミュレーターを使う手元だけ（値があればよい。Firebase には接続しない）
process.env.FIREBASE_AUTH_EMULATOR_HOST ||= "localhost:9099";
delete process.env.K_SERVICE;
delete process.env.JOBS_QUEUE_MODE;
process.env.LINE_CHANNEL_ACCESS_TOKEN = "fake-token-for-test";

const stub = (request: string, exports: object) => {
  const id = require.resolve(request);
  require.cache[id] = { id, filename: id, loaded: true, exports } as unknown as NodeJS.Module;
};
let currentStaff: unknown = null;
/** 積まれたタスク。キューは動かさず、控えるだけ（テストが自分で次の一歩を呼ぶ） */
const enqueued: { jobId: string; seq: number }[] = [];
class Redirect extends Error {
  constructor(public url: string) {
    super("redirect");
  }
}
stub("next/headers", { headers: async () => new Headers() });
stub("next/cache", { revalidatePath: () => {} });
stub("next/navigation", {
  redirect: (url: string) => {
    throw new Redirect(url);
  },
});
stub("../src/lib/auth", { getCurrentStaff: async () => currentStaff });
stub("../src/lib/jobs/queue", { enqueueJobStep: async (task: { jobId: string; seq: number }) => void enqueued.push(task) });

const logs: string[] = [];
const print = console.log.bind(console);
console.log = (line: unknown) => void logs.push(String(line));
console.warn = console.log;
console.error = console.log;

// ---- 偽の LINE の API ----
type Sent = { path: "multicast" | "push"; key: string; to: string[]; text: string; status: number };
type Reply = { status: number; body?: object; deliver?: boolean };
const line = {
  requests: [] as Sent[],
  /** 宛先ごとに届いた回数 */
  delivered: new Map<string, number>(),
  acceptedKeys: new Set<string>(),
  quota: { status: 200, body: { type: "none" } as object },
  consumption: 0,
  onQuota: null as null | (() => Promise<void>),
  handler: null as null | ((req: Omit<Sent, "status">, n: number) => Promise<Reply | void> | Reply | void),
  inFlight: 0,
  maxInFlight: 0,
  reset() {
    this.requests = [];
    this.delivered = new Map();
    this.acceptedKeys = new Set();
    this.quota = { status: 200, body: { type: "none" } };
    this.consumption = 0;
    this.onQuota = null;
    this.handler = null;
    this.inFlight = 0;
    this.maxInFlight = 0;
  },
};
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    const reply = (status: number, body: object = {}) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.url === "/v2/bot/message/quota") {
        await line.onQuota?.();
        return reply(line.quota.status, line.quota.body);
      }
      if (req.url === "/v2/bot/message/quota/consumption") return reply(200, { totalUsage: line.consumption });
      const path = req.url?.endsWith("/multicast") ? "multicast" : "push";
      const body = JSON.parse(raw);
      const request = {
        path,
        key: String(req.headers["x-line-retry-key"] ?? ""),
        to: ([] as string[]).concat(body.to),
        text: body.messages[0].text as string,
      } as const;
      line.inFlight++;
      line.maxInFlight = Math.max(line.maxInFlight, line.inFlight);
      const index = line.requests.length;
      const record: Sent = { ...request, status: 0 };
      line.requests.push(record);
      const custom = await line.handler?.(request, index);
      line.inFlight--;
      // 本物と同じく、受け付けたキーの再送は 409（届け直さない）
      const result: Reply = custom ?? (line.acceptedKeys.has(request.key) ? { status: 409 } : { status: 200 });
      const deliver = result.deliver ?? result.status === 200;
      if (deliver && !line.acceptedKeys.has(request.key)) {
        line.acceptedKeys.add(request.key);
        for (const to of request.to) line.delivered.set(to, (line.delivered.get(to) ?? 0) + 1);
      }
      record.status = result.status;
      reply(result.status, result.body ?? { sentMessages: [] });
    } catch (e) {
      reply(599, { message: String(e) });
    }
  });
});

type Input = { run: string; mode: string; recipients?: number };
const input = JSON.parse(process.env.BROADCAST_DB!) as Input;
const prefix = `e2e-bc-${input.run}-`;

async function main() {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.LINE_API_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const { lineApiBaseUrl } = await import("../src/lib/line/broadcast-api");
  if (lineApiBaseUrl() !== process.env.LINE_API_BASE_URL) throw new Error("偽の LINE に向いていない");
  const { prisma } = await import("../src/lib/prisma");
  const { runJobStep } = await import("../src/lib/jobs/runner");
  const { createBroadcastJob } = await import("../src/lib/jobs/create");
  const { runSweep } = await import("../src/lib/jobs/sweeper");
  const { recountBroadcast, stopRecipients } = await import("../src/lib/jobs/broadcast-job");
  const actions = await import("../src/app/(app)/jobs/[id]/actions");

  let seq = 0;
  const createStaff = (role: "admin" | "recruiter" = "admin", access: "both" | "sogo" | "gino" = "both") => {
    const key = `${prefix}${seq++}`;
    return prisma.staff.create({
      data: { name: key.slice(-60), email: `${key}@example.com`, google_id: `pending:${key}`, role, position_type_access: access },
    });
  };

  /** 架空の応募者 n 人（LINE 連携済み）を、専用のタグを付けて作る */
  async function audience(n: number) {
    const owner = await createStaff("admin");
    const key = `t${seq++}`;
    const tag = await prisma.tag.create({ data: { name: `${input.run}${key}`.slice(-50), color: "#000000", created_by: owner.id } });
    const mail = `${prefix}${key}-`;
    const lineId = `U${input.run}${key}-`;
    await prisma.$executeRawUnsafe(`
      INSERT INTO "Applicant" (last_name, first_name, email, line_user_id, created_at, updated_at)
      SELECT '架空' || i, '太郎', '${mail}' || i || '@example.com', '${lineId}' || i, now() at time zone 'utc' - interval '1 hour', now()
      FROM generate_series(1, ${n}) i`);
    await prisma.$executeRawUnsafe(`
      INSERT INTO "ApplicantTag" (applicant_id, tag_id)
      SELECT id, '${tag.id}'::uuid FROM "Applicant" WHERE email LIKE '${mail}%'`);
    return { owner, tag, lineId, mail };
  }

  async function makeJob(n: number, text = "架空のお知らせ") {
    line.reset();
    enqueued.length = 0;
    logs.length = 0;
    const a = await audience(n);
    const staff = await createStaff("admin");
    const created = await createBroadcastJob(staff, { text, tagId: a.tag.id }, crypto.randomUUID(), { confirmDuplicate: false });
    if (!created.ok) throw new Error(`作れない: ${created.reason}`);
    return { ...a, staff, id: created.jobId, text };
  }

  const getJob = (id: string) => prisma.backgroundJob.findUniqueOrThrow({ where: { id } });
  /** 今の通し番号で 1 回呼ぶ */
  const step = async (id: string) => runJobStep(id, (await getJob(id)).next_seq);
  const rowsBy = async (id: string) =>
    Object.fromEntries(
      (await prisma.jobRecipient.groupBy({ by: ["status", "error_code"], where: { job_id: id }, _count: { _all: true } })).map((g) => [
        g.error_code ? `${g.status}:${g.error_code}` : g.status,
        g._count._all,
      ])
    );
  async function snapshot(id: string) {
    const job = await getJob(id);
    const broadcast = await prisma.lineBroadcast.findUniqueOrThrow({ where: { job_id: id } });
    return {
      status: job.status,
      reason: job.pause_reason,
      total: job.total,
      succeeded: job.succeeded,
      failed: job.failed,
      unknown: job.unknown,
      skipped: job.skipped,
      attempts: job.attempts,
      leased: job.lease_token !== null,
      recipientCount: broadcast.recipient_count,
      sentCount: broadcast.sent_count,
      messages: await prisma.lineMessage.count({ where: { broadcast_id: broadcast.id } }),
      rows: await rowsBy(id),
    };
  }
  const events = () => logs.map((l) => JSON.parse(l)).map((l) => ({ event: l.event, severity: l.severity, reason: l.reason ?? null }));
  const maxDelivered = () => Math.max(0, ...line.delivered.values());
  const sizes = () => line.requests.map((r) => r.to.length);
  const act = async (action: (f: FormData) => Promise<unknown>, staff: unknown, fields: Record<string, string>) => {
    currentStaff = staff;
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    try {
      await action(f);
      return "";
    } catch (e) {
      if (e instanceof Redirect) return e.url.replace(/^\/jobs\/[0-9a-f-]{36}/, "");
      throw e;
    }
  };

  const scenarios: Record<string, () => Promise<unknown>> = {
    /** 1,201 人: 準備は 1,000 件ずつ、multicast は 500 人まで。送る前にキーと宛先が DB にある */
    async multicast() {
      const j = await makeJob(1201);
      const before: { sending: number; sameTo: boolean; noContent: boolean; ageMs: number }[] = [];
      line.handler = async (req) => {
        const rows = await prisma.jobRecipient.findMany({ where: { job_id: j.id, retry_key: req.key, status: "sending" } });
        before.push({
          sending: rows.length,
          sameTo: rows.map((r) => r.sent_to).sort().join() === [...req.to].sort().join(),
          noContent: rows.every((r) => r.content === null && r.batch_size === req.to.length),
          ageMs: Math.abs(Date.now() - rows[0].first_attempted_at!.getTime()),
        });
      };
      const result = await step(j.id);
      const again = await runJobStep(j.id, 0);
      return {
        result,
        again,
        sizes: sizes(),
        keys: new Set(line.requests.map((r) => r.key)).size,
        delivered: line.delivered.size,
        maxDelivered: maxDelivered(),
        before: before.map((b) => ({ ...b, ageMs: b.ageMs < 60_000 })),
        job: await snapshot(j.id),
        events: events().filter((e) => e.event === "job.finished" || e.event === "line.sent"),
      };
    },

    /** 差し込みあり: 1 人 1 通の push、同時は 10 まで */
    async push() {
      const j = await makeJob(25, "{{last_name}} {{first_name}} さん");
      line.handler = () => new Promise((r) => setTimeout(r, 30));
      const result = await step(j.id);
      const texts = line.requests.map((r) => r.text);
      return {
        result,
        paths: [...new Set(line.requests.map((r) => r.path))],
        requests: line.requests.length,
        keys: new Set(line.requests.map((r) => r.key)).size,
        filled: texts.every((t) => /^架空\d+ 太郎 さん$/.test(t)) && new Set(texts).size === 25,
        maxInFlight: line.maxInFlight,
        history: (await prisma.lineMessage.findMany({ where: { applicant: { email: { startsWith: j.mail } } } })).every((m) =>
          /^架空\d+ 太郎 さん$/.test(m.content ?? "")
        ),
        job: await snapshot(j.id),
      };
    },

    /** 当月の残りの通数 */
    async quota() {
      const run = async (n: number, setup: () => void) => {
        const j = await makeJob(n);
        setup();
        const result = await step(j.id);
        return { result, sent: line.delivered.size, job: await snapshot(j.id), events: events().filter((e) => e.event === "job.paused") };
      };
      const limited = (value: number, used: number) => () => {
        line.quota = { status: 200, body: { type: "limited", value } };
        line.consumption = used;
      };
      return {
        short: await run(3, limited(100, 98)),
        exact: await run(3, limited(100, 97)),
        over: await run(3, limited(100, 150)),
        auth: await run(3, () => (line.quota = { status: 401, body: {} })),
        down: await run(3, () => (line.quota = { status: 500, body: {} })),
      };
    },

    /** 429（レート・当月の上限）・401・403・トークン無し */
    async stops() {
      const run = async (status: number, message?: string, text?: string) => {
        const j = await makeJob(3, text);
        line.handler = () => ({ status, body: { message } });
        const result = await step(j.id);
        const first = await snapshot(j.id);
        const cleared = await prisma.jobRecipient.count({
          where: { job_id: j.id, retry_key: null, sent_to: null, content: null, first_attempted_at: null, batch_size: null },
        });
        const stopEvents = events().filter((e) => e.event === "job.paused");
        line.handler = null;
        let next: unknown = null;
        if (first.status === "running") next = { result: await step(j.id), job: await snapshot(j.id), delivered: line.delivered.size };
        return { result, job: first, cleared, events: stopEvents, next };
      };
      const rate = await run(429, "The API rate limit has been exceeded");
      const monthly = await run(429, "You have reached your monthly limit.");
      const unauthorized = await run(401);
      const forbidden = await run(403);
      const ratePush = await run(429, "The API rate limit has been exceeded", "{{last_name}} さん");
      const j = await makeJob(3);
      const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
      process.env.LINE_CHANNEL_ACCESS_TOKEN = "";
      const result = await step(j.id);
      process.env.LINE_CHANNEL_ACCESS_TOKEN = token;
      return { rate, monthly, unauthorized, forbidden, ratePush, noToken: { result, requests: line.requests.length, job: await snapshot(j.id) } };
    },

    /** 500: 同じキー・宛先・本文で送り直す。受け付け済みなら 409 で成功にする */
    async transient() {
      const run = async (n: number, deliver: boolean) => {
        const j = await makeJob(n);
        line.handler = (_req, i) => (i === 0 ? { status: 500, deliver } : undefined);
        const first = { result: await step(j.id), job: await snapshot(j.id) };
        const result = await step(j.id);
        const [a, b] = line.requests;
        return {
          first,
          result,
          sameRequest: a.key === b.key && a.path === b.path && a.text === b.text && [...a.to].sort().join() === [...b.to].sort().join(),
          paths: line.requests.map((r) => r.path),
          statuses: line.requests.map((r) => r.status),
          delivered: line.delivered.size,
          maxDelivered: maxDelivered(),
          job: await snapshot(j.id),
        };
      };
      // 1 人だけの multicast（本文を持たない）も、multicast のまま送り直す
      return { lost: await run(3, true), notDelivered: await run(3, false), single: await run(1, false) };
    },

    /** 失敗が続いたら 5 回で止める。送ったかもしれない人は要確認、まだの人は送らない */
    async exhausted() {
      const j = await makeJob(600);
      line.handler = () => ({ status: 500 });
      const results = [];
      for (let i = 0; i < 5; i++) results.push(await step(j.id));
      return { results, keys: new Set(line.requests.map((r) => r.key)).size, job: await snapshot(j.id) };
    },

    /** multicast の 400: 1 人ずつの push に分け、不正な 1 人だけ失敗にする */
    async badRequest() {
      const j = await makeJob(12);
      const bad = `${j.lineId}5`;
      line.handler = (req) => (req.path === "multicast" || req.to.includes(bad) ? { status: 400, body: { message: "bad" } } : undefined);
      const result = await step(j.id);
      const pushes = line.requests.filter((r) => r.path === "push");
      const one = await makeJob(1);
      line.handler = () => ({ status: 400, body: {} });
      const oneResult = await step(one.id);
      return {
        result,
        pushes: pushes.length,
        newKeys: new Set(pushes.map((r) => r.key)).size,
        job: await snapshot(j.id),
        single: { result: oneResult, paths: line.requests.map((r) => r.path), job: await snapshot(one.id) },
      };
    },

    /** 止めたとき、1 人ずつに分けてまだ送っていない行（first_attempted_at が NULL）は要確認にしない */
    async stopSplit() {
      const j = await makeJob(3);
      line.handler = () => ({ status: 500 });
      await step(j.id);
      const one = await prisma.jobRecipient.findFirstOrThrow({ where: { job_id: j.id, status: "sending" }, select: { id: true } });
      await prisma.jobRecipient.update({ where: { id: one.id }, data: { first_attempted_at: null, batch_size: null } });
      await prisma.backgroundJob.update({ where: { id: j.id }, data: { status: "cancelled", lease_token: null, lease_until: null } });
      await stopRecipients(j.id, "cancelled");
      return { job: await snapshot(j.id) };
    },

    /** 送り直しの前にまとまりの人数が変わった／23 時間を超えた → 送らずに要確認 */
    async unknown() {
      const changed = await makeJob(3);
      line.handler = () => ({ status: 500 });
      await step(changed.id);
      await prisma.applicant.deleteMany({ where: { email: `${changed.mail}1@example.com` } });
      line.handler = null;
      line.requests = [];
      const changedResult = { result: await step(changed.id), requests: line.requests.length, job: await snapshot(changed.id) };

      const expired = async (hours: number) => {
        const j = await makeJob(3);
        line.handler = () => ({ status: 500 });
        await step(j.id);
        await prisma.jobRecipient.updateMany({
          where: { job_id: j.id },
          data: { first_attempted_at: new Date(Date.now() - hours * 3_600_000) },
        });
        line.handler = null;
        line.requests = [];
        return { result: await step(j.id), requests: line.requests.length, job: await snapshot(j.id) };
      };
      return { changed: changedResult, late: await expired(23.1), inTime: await expired(22.9) };
    },

    /** 送る直前の確かめ: 連携が外れた人は送らない。ジョブより後の応募者は対象にしない */
    async eligibility() {
      const j = await makeJob(5);
      const late = await prisma.applicant.create({
        data: { last_name: "架空", first_name: "後", email: `${j.mail}late@example.com`, line_user_id: `${j.lineId}late` },
      });
      await prisma.applicantTag.create({ data: { applicant_id: late.id, tag_id: j.tag.id } });
      // 通数の確認は準備の後、送る前
      line.quota = { status: 200, body: { type: "limited", value: 1000 } };
      line.onQuota = async () => {
        await prisma.applicant.updateMany({ where: { email: `${j.mail}1@example.com` }, data: { line_user_id: null } });
        await prisma.applicant.updateMany({ where: { email: `${j.mail}2@example.com` }, data: { hire_type: "mid_career" } });
      };
      const result = await step(j.id);
      return { result, delivered: [...line.delivered.keys()].map((k) => k.replace(j.lineId, "")).sort(), job: await snapshot(j.id) };
    },

    /** 送る前に作成者の権限・範囲を読み直す */
    async creator() {
      const run = async (data: object) => {
        const j = await makeJob(3);
        await prisma.staff.update({ where: { id: j.staff.id }, data });
        return { result: await step(j.id), requests: line.requests.length, job: await snapshot(j.id) };
      };
      return { inactive: await run({ is_active: false }), viewer: await run({ role: "viewer" }), scope: await run({ position_type_access: "sogo" }) };
    },

    /** 一時停止で占有が外れたら、次のまとまりは送らない */
    async lostLease() {
      const j = await makeJob(600);
      line.handler = async (_req, i) => {
        if (i === 0) await act(actions.pauseBroadcast, j.staff, { job_id: j.id });
      };
      const result = await step(j.id);
      const paused = await snapshot(j.id);
      line.handler = null;
      const redirect = await act(actions.resumeBroadcast, j.staff, { job_id: j.id });
      const resumed = await step(j.id);
      return { result, paused, redirect, resumed, sizes: sizes(), maxDelivered: maxDelivered(), job: await snapshot(j.id) };
    },

    /** 同時に動く: 同じ番号の 2 つは片方だけ。占有が切れて引き継いでも、同じ相手に 2 回届かない */
    async concurrent() {
      const a = await makeJob(1100);
      const seqNow = (await getJob(a.id)).next_seq;
      const both = await Promise.all([runJobStep(a.id, seqNow), runJobStep(a.id, seqNow)]);
      const same = { results: both.sort(), delivered: line.delivered.size, maxDelivered: maxDelivered(), requests: line.requests.length, job: await snapshot(a.id) };

      const takeover = async (n: number, text?: string) => {
        const j = await makeJob(n, text);
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let entered!: () => void;
        const started = new Promise<void>((r) => (entered = r));
        line.handler = async (_req, i) => {
          if (i !== 0) return;
          entered();
          await gate;
        };
        const old = step(j.id);
        await started;
        // 古い呼び出しが LINE の応答を待つ間に占有が切れた
        await prisma.backgroundJob.update({ where: { id: j.id }, data: { lease_until: new Date(Date.now() - 1000) } });
        const taken = await step(j.id);
        release();
        return { results: [await old, taken], delivered: line.delivered.size, maxDelivered: maxDelivered(), job: await snapshot(j.id) };
      };
      return { same, multicast: await takeover(700), push: await takeover(25, "{{last_name}} さん") };
    },

    /** 50 秒の目安で区切り、次の番号を積む */
    async budget() {
      const realNow = Date.now;
      let offset = 0;
      Date.now = () => realNow() + offset;
      try {
        const j = await makeJob(1100);
        line.handler = () => void (offset += 60_000);
        const first = { result: await step(j.id), sent: line.delivered.size, job: await snapshot(j.id), enqueued: enqueued.at(-1)!.seq, next: (await getJob(j.id)).next_seq };
        line.handler = null;
        const second = await step(j.id);
        return { first, second, sizes: sizes(), maxDelivered: maxDelivered(), job: await snapshot(j.id) };
      } finally {
        Date.now = realNow;
      }
    },

    /** 明細を消した後・応募者を消した後に数え直しても、受付数は減らない */
    async recount() {
      const j = await makeJob(5);
      await step(j.id);
      await prisma.applicant.deleteMany({ where: { email: `${j.mail}1@example.com` } });
      await recountBroadcast(j.id);
      const afterDelete = await snapshot(j.id);
      await prisma.backgroundJob.update({ where: { id: j.id }, data: { finished_at: new Date(Date.now() - 29 * 86_400_000) } });
      await runSweep();
      const day29 = await prisma.jobRecipient.count({ where: { job_id: j.id } });
      await prisma.backgroundJob.update({ where: { id: j.id }, data: { finished_at: new Date(Date.now() - 31 * 86_400_000) } });
      await runSweep();
      await recountBroadcast(j.id);
      return { afterDelete, day29, after: await snapshot(j.id) };
    },

    /** 掃除役: 一時停止中の 23 時間と、30 日を超えた一時停止 */
    async sweeper() {
      const make = async () => {
        const j = await makeJob(600);
        line.handler = () => ({ status: 500 });
        await step(j.id);
        await act(actions.pauseBroadcast, j.staff, { job_id: j.id });
        return j;
      };
      const stale = await make();
      await prisma.jobRecipient.updateMany({
        where: { job_id: stale.id, status: "sending" },
        data: { first_attempted_at: new Date(Date.now() - 24 * 3_600_000) },
      });
      const old = await make();
      await prisma.backgroundJob.update({ where: { id: old.id }, data: { paused_at: new Date(Date.now() - 31 * 86_400_000) } });
      await runSweep();
      return { stale: await snapshot(stale.id), old: await snapshot(old.id) };
    },

    /** 失敗した相手のやり直しと、要確認の相手の扱い */
    async operations() {
      const j = await makeJob(4);
      const bad = `${j.lineId}2`;
      line.handler = (req) => (req.path === "multicast" || req.to.includes(bad) ? { status: 400, body: {} } : undefined);
      await step(j.id);
      const firstKey = line.requests.find((r) => r.path === "push" && r.to[0] === bad)!.key;
      line.handler = null;
      const retry = await act(actions.retryFailedRecipients, j.staff, { job_id: j.id });
      const retried = { redirect: retry, result: await step(j.id), newKey: line.requests.at(-1)!.key !== firstKey, job: await snapshot(j.id) };

      const u = await makeJob(2);
      line.handler = () => ({ status: 500 });
      for (let i = 0; i < 5; i++) await step(u.id);
      line.handler = null;
      line.requests = [];
      const [x, y] = await prisma.jobRecipient.findMany({ where: { job_id: u.id }, orderBy: { id: "asc" } });
      const delivered = await act(actions.resolveUnknownRecipient, u.staff, { job_id: u.id, recipient_id: x.id, op: "mark_delivered" });
      const resend = await act(actions.resolveUnknownRecipient, u.staff, { job_id: u.id, recipient_id: y.id, op: "resend_unknown" });
      const beforeResume = { requests: line.requests.length, job: await snapshot(u.id) };
      const resume = await act(actions.resumeBroadcast, u.staff, { job_id: u.id });
      const result = await step(u.id);
      return { retried, unknown: { delivered, resend, beforeResume, resume, result, sentTo: sizes(), job: await snapshot(u.id) } };
    },

    /** 同時の作成: 重複の確認をすり抜けない */
    async create() {
      line.reset();
      const a = await audience(1);
      const params = { text: "架空の同時の送信", tagId: a.tag.id };
      const together = async (role: "admin" | "recruiter", n: number, confirmDuplicate: boolean, sameKey = false) => {
        const staff = await createStaff(role);
        const key = crypto.randomUUID();
        const results = await Promise.all(
          Array.from({ length: n }, () => createBroadcastJob(staff, params, sameKey ? key : crypto.randomUUID(), { confirmDuplicate }))
        );
        return {
          outcomes: results.map((r) => (r.ok ? "ok" : r.reason)).sort(),
          jobs: await prisma.backgroundJob.count({ where: { created_by: staff.id } }),
          broadcasts: await prisma.lineBroadcast.count({ where: { sent_by: staff.id } }),
          audits: await prisma.auditLog.count({ where: { staff_id: staff.id, action: "line_send" } }),
          sameJob: new Set(results.map((r) => (r.ok ? r.jobId : null))).size === 1,
        };
      };
      return {
        adminDifferentKeys: await together("admin", 8, false),
        recruiterDifferentKeys: await together("recruiter", 5, false),
        adminConfirmed: await together("admin", 8, true),
        recruiterSameKey: await together("recruiter", 2, false, true),
      };
    },

    /** 送っている最中（LINE の応答待ち）に応募者が 1 人削除されても、受け付けられた人は受付済みになる */
    async deletedInFlight() {
      const j = await makeJob(5);
      line.handler = async (_req, i) => {
        if (i === 0) await prisma.applicant.deleteMany({ where: { email: `${j.mail}1@example.com` } });
      };
      const results = [await step(j.id)];
      if (results[0] === "retry") results.push(await step(j.id));
      return { results, delivered: line.delivered.size, job: await snapshot(j.id) };
    },

    /** 準備の後に応募者が削除されても、完了したジョブに「これから送る」人数が残らない */
    async deletedBeforeSend() {
      const j = await makeJob(5);
      line.quota = { status: 200, body: { type: "limited", value: 1000 } };
      line.onQuota = async () => void (await prisma.applicant.deleteMany({ where: { email: `${j.mail}1@example.com` } }));
      const result = await step(j.id);
      const job = await snapshot(j.id);
      return { result, job, remaining: job.total - job.succeeded - job.failed - job.unknown - job.skipped };
    },

    async cleanup() {
      const staff = { email: { startsWith: prefix } };
      await prisma.lineMessage.deleteMany({ where: { applicant: { email: { startsWith: prefix } } } });
      await prisma.lineBroadcast.deleteMany({ where: { sender: staff } });
      await prisma.backgroundJob.deleteMany({ where: { creator: staff } });
      await prisma.applicantTag.deleteMany({ where: { tag: { creator: staff } } });
      await prisma.tag.deleteMany({ where: { creator: staff } });
      await prisma.applicant.deleteMany({ where: { email: { startsWith: prefix } } });
      await prisma.auditLog.deleteMany({ where: { staff } });
      await prisma.staff.deleteMany({ where: staff });
      return { done: true };
    },

    /** 件数の多いデータの計測（手で実行する） */
    async perf() {
      const n = input.recipients ?? 40_000;
      const time = async <T>(f: () => Promise<T>) => {
        const at = performance.now();
        const value = await f();
        return { ms: Math.round(performance.now() - at), value };
      };
      const out: Record<string, unknown> = { n };
      line.reset();
      const a = await audience(n);
      await prisma.$executeRawUnsafe(`ANALYZE`);
      const staff = await createStaff("admin");
      const create = await time(() =>
        createBroadcastJob(staff, { text: "架空の計測", tagId: a.tag.id }, crypto.randomUUID(), { confirmDuplicate: false })
      );
      if (!create.value.ok) throw new Error("作れない");
      const id = create.value.jobId;
      out.createMs = create.ms;
      // 準備と送信。区切り（50 秒）ごとの呼び出しを、終わるまで続ける
      let prepareMs = 0;
      const at = performance.now();
      line.onQuota = async () => void (prepareMs = Math.round(performance.now() - at));
      line.quota = { status: 200, body: { type: "limited", value: 10_000_000 } };
      const steps: number[] = [];
      while ((await getJob(id)).status !== "completed") steps.push((await time(() => step(id))).ms);
      out.prepareMs = prepareMs;
      out.stepsMs = steps;
      out.requests = line.requests.length;
      // 進み具合の画面が 4 秒ごとに読むもの
      out.detailCountMs = (await time(() => prisma.jobRecipient.count({ where: { job_id: id } }))).ms;
      // 失敗・要確認の一覧（1 割が失敗のとき）
      await prisma.$executeRawUnsafe(`
        UPDATE "JobRecipient" SET status = 'failed', error_code = 'rejected'
        WHERE id IN (SELECT id FROM "JobRecipient" WHERE job_id = '${id}' ORDER BY applicant_id LIMIT ${Math.floor(n / 10)})`);
      await prisma.$executeRawUnsafe(`ANALYZE`);
      const { accessibleApplicantWhere } = await import("../src/lib/applicant-access");
      const where = { job_id: id, status: "failed" as const, applicant: accessibleApplicantWhere(staff) };
      const select = { id: true, error_code: true, applicant: { select: { id: true, last_name: true, first_name: true } } };
      const firstPage = await time(() => prisma.jobRecipient.findMany({ where, orderBy: { id: "asc" }, take: 51, select }));
      out.listFirstMs = firstPage.ms;
      out.listNextMs = (
        await time(() => prisma.jobRecipient.findMany({ where: { ...where, id: { gt: firstPage.value[49].id } }, orderBy: { id: "asc" }, take: 51, select }))
      ).ms;
      out.listCountMs = (await time(() => prisma.jobRecipient.count({ where }))).ms;
      out.recountMs = (await time(() => recountBroadcast(id))).ms;
      // 操作（画面の中で同期に動く）: 失敗した相手のやり直し、取り消し
      out.retryFailedMs = (await time(() => act(actions.retryFailedRecipients, staff, { job_id: id }))).ms;
      await prisma.$executeRawUnsafe(`UPDATE "JobRecipient" SET status = 'pending' WHERE job_id = '${id}'`);
      await prisma.$executeRawUnsafe(`ANALYZE "JobRecipient"`);
      const cancel = await time(() => act(actions.cancelBroadcast, staff, { job_id: id }));
      out.cancelAllPendingMs = cancel.ms;
      out.cancelResult = cancel.value;
      await prisma.backgroundJob.update({ where: { id }, data: { finished_at: new Date(Date.now() - 31 * 86_400_000) } });
      out.sweepDeleteMs = (await time(() => runSweep())).ms;
      out.rowsLeft = await prisma.jobRecipient.count({ where: { job_id: id } });
      return out;
    },
  };

  try {
    return await scenarios[input.mode]();
  } finally {
    await prisma.$disconnect();
  }
}

main().then(
  (result) => {
    print(JSON.stringify(result));
    server.close(() => process.exit(0));
    server.closeAllConnections();
  },
  (error) => {
    process.stderr.write(`${error?.stack ?? error}\n${logs.slice(-5).join("\n")}\n`);
    process.exit(1);
  }
);
