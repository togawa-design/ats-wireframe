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
process.env.NEXT_PUBLIC_SURVEY_LIFF_ID = "fake-liff-id";

const stub = (request: string, exports: object) => {
  const id = require.resolve(request);
  require.cache[id] = { id, filename: id, loaded: true, exports } as unknown as NodeJS.Module;
};
let currentStaff: unknown = null;
/** 積まれたタスク。キューは動かさず、控えるだけ（テストが自分で次の一歩を呼ぶ） */
const enqueued: { jobId: string; seq: number; attempt?: number; nonce?: number }[] = [];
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
  const surveyActions = await import("../src/app/(app)/masters/surveys/actions");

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

  /** 公開中の架空のアンケートと、その送信・リマインドを動かすための道具 */
  async function surveyKit(n: number) {
    line.reset();
    const a = await audience(n);
    const survey = await prisma.survey.create({ data: { title: `${prefix}survey-${seq++}`, questions: [], status: "published" } });
    const applicants = await Promise.all(
      Array.from({ length: n }, (_, i) => prisma.applicant.findFirstOrThrow({ where: { line_user_id: `${a.lineId}${i + 1}` } }))
    );
    const ids = applicants.map((x) => x.id);
    const start = async (type: "survey_send" | "survey_remind") => {
      const staff = await createStaff("admin");
      currentStaff = staff;
      const f = new FormData();
      f.set("idempotency_key", crypto.randomUUID());
      if (type === "survey_send") f.set("tag_id", a.tag.id);
      const action = type === "survey_send" ? surveyActions.startSurveySend : surveyActions.startSurveyRemind;
      return { staff, result: await action(survey.id, f) };
    };
    const started = async (type: "survey_send" | "survey_remind") => {
      const { staff, result } = await start(type);
      if (!result.ok) throw new Error(result.error);
      return { staff, id: result.jobId };
    };
    /** 案内を 2 時間前に受け付けた状態の台帳を直接作る */
    const sentLedger = () =>
      prisma.surveyRecipient.createMany({
        data: ids.map((applicant_id) => ({ survey_id: survey.id, applicant_id, status: "sent" as const, sent_at: new Date(Date.now() - 7_200_000) })),
      });
    /** 台帳を応募者の順（1 人目から）に並べて返す */
    const ledger = async () => {
      const rows = await prisma.surveyRecipient.findMany({ where: { survey_id: survey.id } });
      return ids.map((id) => rows.find((r) => r.applicant_id === id) ?? null);
    };
    return { ...a, survey, ids, start, started, sentLedger, ledger };
  }

  /** 次の 1 回のトランザクションの直前に処理を差し込む（送信先の確保の直前で、古い呼び出しを止めるため） */
  function beforeNextTransaction(hook: () => Promise<void>) {
    const client = (globalThis as unknown as { prisma: { $transaction: (...args: unknown[]) => Promise<unknown> } }).prisma;
    const original = client.$transaction;
    client.$transaction = async (...args: unknown[]) => {
      client.$transaction = original;
      await hook();
      return original.apply(client, args);
    };
  }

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

    /** メンテナンスをまたいだ一斉送信（ADR-0004 の 5 節）。後回しにされた一歩は呼ばず、切った後に掃除役が積み直す */
    async maintenance() {
      const ago = (ms: number) => new Date(Date.now() - ms);
      const M = 60_000;
      const H = 60 * M;
      const windowSince = (ms: number) => [{ startedAt: ago(ms).toISOString(), endedAt: ago(30_000).toISOString() }];
      const tasksOf = (id: string) => enqueued.filter((t) => t.jobId === id);
      /** ジョブの最後の更新を、停止の中の時刻にする */
      const touched = (id: string, ms: number) => prisma.backgroundJob.update({ where: { id }, data: { updated_at: ago(ms) } });

      // 1. まとまりの区切りで止まる → 30 時間の停止 → 再開
      const split = async () => {
        const j = await makeJob(1100);
        const realNow = Date.now;
        let offset = 0;
        Date.now = () => realNow() + offset;
        try {
          line.handler = () => void (offset += 60_000);
          await step(j.id);
        } finally {
          Date.now = realNow;
          line.handler = null;
        }
        const sentBefore = line.delivered.size;
        const deferredSeq = enqueued.at(-1)!.seq;
        await touched(j.id, 30 * H);
        enqueued.length = 0;
        await runSweep(new Date(), windowSince(31 * H));
        const tasks = tasksOf(j.id).map((t) => ({ sameSeq: t.seq === deferredSeq, attempt: t.attempt, nonce: t.nonce !== undefined }));
        const result = await runJobStep(j.id, deferredSeq);
        // 後回しにしたタスクが遅れて届いても、何もしない
        const late = await runJobStep(j.id, deferredSeq);
        return { sentBefore, tasks, result, late, delivered: line.delivered.size, maxDelivered: maxDelivered(), job: await snapshot(j.id) };
      };

      // 2. LINE は受け付けたが応答を受け取れないまま停止に入る
      const lost = async (stoppedMs: number) => {
        const j = await makeJob(3);
        line.handler = () => ({ status: 500, deliver: true });
        await step(j.id);
        line.handler = null;
        await prisma.jobRecipient.updateMany({ where: { job_id: j.id }, data: { first_attempted_at: ago(stoppedMs) } });
        await touched(j.id, stoppedMs);
        enqueued.length = 0;
        line.requests = [];
        await runSweep(new Date(), windowSince(stoppedMs + M));
        const swept = await snapshot(j.id);
        const tasks = tasksOf(j.id).length;
        const result = await step(j.id);
        return { tasks, swept, result, requests: line.requests.map((r) => r.status), maxDelivered: maxDelivered(), job: await snapshot(j.id) };
      };

      // 3. 一時停止のジョブは、停止をまたいでも変わらない。再開の操作の後に 1 回だけ届く
      const paused = async () => {
        const j = await makeJob(3);
        await act(actions.pauseBroadcast, j.staff, { job_id: j.id });
        await touched(j.id, 30 * H);
        const before = await getJob(j.id);
        enqueued.length = 0;
        await runSweep(new Date(), windowSince(31 * H));
        const after = await getJob(j.id);
        const kept = {
          status: after.status,
          unchanged: after.updated_at.getTime() === before.updated_at.getTime() && after.attempts === before.attempts && after.next_seq === before.next_seq,
          tasks: tasksOf(j.id).length,
          requests: line.requests.length,
        };
        await act(actions.resumeBroadcast, j.staff, { job_id: j.id });
        await step(j.id);
        return { kept, delivered: line.delivered.size, maxDelivered: maxDelivered(), job: await snapshot(j.id) };
      };

      return { split: await split(), short: await lost(10 * M), long: await lost(25 * H), paused: await paused() };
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

    /**
     * アンケートの送信・リマインド（ADR-0003 の 4 つ目）: 同時に押しても 1 つのジョブ、同じ相手に 2 回送らない、
     * 失敗した相手は台帳から外れて次の送信の対象、リマインドは受付済みの未回答者に 1 時間あけて送る
     */
    async surveys() {
      line.reset();
      enqueued.length = 0;
      logs.length = 0;
      const a = await audience(20);
      const survey = await prisma.survey.create({ data: { title: `${prefix}survey`, questions: [], status: "published" } });
      const lineId = (i: number) => `${a.lineId}${i}`;
      const ledger = async () =>
        Object.fromEntries(
          (await prisma.surveyRecipient.groupBy({ by: ["status"], where: { survey_id: survey.id }, _count: { _all: true } })).map((g) => [
            g.status,
            g._count._all,
          ])
        );
      const counts = async (id: string) => {
        const job = await getJob(id);
        return { status: job.status, reason: job.pause_reason, total: job.total, succeeded: job.succeeded, failed: job.failed, skipped: job.skipped, unknown: job.unknown };
      };
      /** 別々の担当者・別々の操作の ID で、同時に押す */
      const together = async (start: (id: string, f: FormData) => Promise<{ ok: boolean }>, n: number, tag = true) => {
        const staffs = [];
        for (let i = 0; i < n; i++) staffs.push(await createStaff("recruiter"));
        const results = await Promise.all(
          staffs.map((st) => {
            currentStaff = st;
            const f = new FormData();
            f.set("idempotency_key", crypto.randomUUID());
            if (tag) f.set("tag_id", a.tag.id);
            return start(survey.id, f);
          })
        );
        const ok = results.filter((r): r is { ok: true; jobId: string } => r.ok);
        const running = results.filter((r) => !r.ok && (r as { runningJobId?: string }).runningJobId === ok[0]?.jobId);
        return { ok: ok.length, running: running.length, jobId: ok[0]?.jobId };
      };
      const runToEnd = async (id: string) => {
        for (let i = 0; i < 6; i++) {
          if (!["queued", "running"].includes((await getJob(id)).status)) return;
          await step(id);
        }
      };
      const audits = async (kind: string) =>
        (await prisma.auditLog.findMany({ where: { target_type: "Survey", target_id: survey.id, action: "line_send" } }))
          .map((x) => x.after_value as { kind?: string })
          .filter((v) => v.kind === kind).length;

      // 送信: 5 人が同時に押す → ジョブは 1 つ。20 人のうち 2 人は不正な宛先で失敗
      const bad = new Set([lineId(1), lineId(2)]);
      line.handler = (req) => (req.path === "multicast" && req.to.some((t) => bad.has(t))) || (req.path === "push" && bad.has(req.to[0])) ? { status: 400, body: {} } : undefined;
      const send = await together(surveyActions.startSurveySend, 5);
      await runToEnd(send.jobId!);
      const sendText = line.requests.find((r) => r.status === 200)?.text ?? "";
      const first = {
        ...send,
        audits: await audits("send"),
        job: await counts(send.jobId!),
        ledger: await ledger(),
        maxDelivered: maxDelivered(),
        text: sendText === `アンケート「${prefix}survey」にご協力ください。\nhttps://liff.line.me/fake-liff-id?surveyId=${survey.id}`,
        lineMessages: await prisma.lineMessage.count({ where: { applicant: { email: { startsWith: a.mail } } } }),
      };

      // 失敗した 2 人は台帳から外れるので、次の送信の対象になる。受付済みの 18 人には送らない
      line.reset();
      const retry = await together(surveyActions.startSurveySend, 1);
      await runToEnd(retry.jobId!);
      const second = { job: await counts(retry.jobId!), ledger: await ledger(), delivered: [...line.delivered.keys()].sort() };
      // 全員に送ったあとは、送る相手がいない
      currentStaff = await createStaff("recruiter");
      const noneForm = new FormData();
      noneForm.set("idempotency_key", crypto.randomUUID());
      noneForm.set("tag_id", a.tag.id);
      const none = await surveyActions.startSurveySend(survey.id, noneForm);

      // リマインド: 案内は 2 時間前。1 人目はリマインドから 59 分（対象外）、2 人目は 61 分（対象）、4 人目は案内から 30 分（対象外）
      // 5 人目は回答済み（対象外）
      const at = (minutes: number) => new Date(Date.now() - minutes * 60_000);
      const by = (i: number) => ({ survey_id: survey.id, applicant: { line_user_id: lineId(i) } });
      await prisma.surveyRecipient.updateMany({ where: { survey_id: survey.id }, data: { sent_at: at(120) } });
      await prisma.surveyRecipient.updateMany({ where: by(1), data: { reminded_at: at(59) } });
      await prisma.surveyRecipient.updateMany({ where: by(2), data: { reminded_at: at(61) } });
      await prisma.surveyRecipient.updateMany({ where: by(4), data: { sent_at: at(30) } });
      const responder = await prisma.applicant.findFirstOrThrow({ where: { line_user_id: lineId(5) } });
      await prisma.surveyResponse.create({ data: { survey_id: survey.id, applicant_id: responder.id, answers: [] } });
      line.reset();
      const failRemind = lineId(3);
      line.handler = (req) => (req.path === "multicast" && req.to.includes(failRemind)) || (req.path === "push" && req.to[0] === failRemind) ? { status: 400, body: {} } : undefined;
      const remind = await together(surveyActions.startSurveyRemind, 5, false);
      await runToEnd(remind.jobId!);
      const remindedOf = async (i: number) => (await prisma.surveyRecipient.findFirstOrThrow({ where: by(i) })).reminded_at;
      const third = {
        ...remind,
        audits: await audits("remind"),
        job: await counts(remind.jobId!),
        skipped: { recent: !line.delivered.has(lineId(1)), old: line.delivered.has(lineId(2)), sentRecently: !line.delivered.has(lineId(4)), answered: !line.delivered.has(lineId(5)) },
        remindText: (line.requests.find((r) => r.status === 200)?.text ?? "").startsWith("【リマインド】"),
        // 送れなかった相手は reminded_at を消す（すぐにやり直せる）。送れた相手は残る
        failedCleared: (await remindedOf(3)) === null,
        sentKept: (await remindedOf(6)) !== null,
      };
      line.reset();
      const again = await together(surveyActions.startSurveyRemind, 1, false);
      await runToEnd(again.jobId!);
      const fourth = { job: await counts(again.jobId!), delivered: [...line.delivered.keys()] };

      // 送っている途中で下書きに戻された（直接 DB で）→ 送らずに止める
      line.reset();
      const b = await audience(3);
      const other = await prisma.survey.create({ data: { title: `${prefix}survey2`, questions: [], status: "published" } });
      currentStaff = await createStaff("recruiter");
      const f = new FormData();
      f.set("idempotency_key", crypto.randomUUID());
      f.set("tag_id", b.tag.id);
      const started = await surveyActions.startSurveySend(other.id, f);
      const otherJob = started.ok ? started.jobId : "";
      // 動いている間は、削除も下書きに戻すこともできない
      currentStaff = await createStaff("admin");
      const unpublishBlocked = await surveyActions.unpublishSurvey(other.id);
      await surveyActions.deleteSurvey(other.id);
      const stillThere = (await prisma.survey.count({ where: { id: other.id } })) === 1;
      await prisma.survey.update({ where: { id: other.id }, data: { status: "draft" } });
      await step(otherJob);
      const unavailable = {
        unpublishBlocked,
        stillThere,
        job: await counts(otherJob),
        requests: line.requests.length,
        ledger: await prisma.surveyRecipient.count({ where: { survey_id: other.id } }),
        event: events().find((e) => e.event === "job.failed") ?? null,
      };

      return { first, second, none, third, fourth, unavailable };
    },

    /** アンケートの送信の、届いたか分からない相手: 台帳に unknown で残り、次の送信の対象にしない。確かめたら受付済みにできる */
    async surveyUnknown() {
      line.reset();
      enqueued.length = 0;
      const a = await audience(2);
      const survey = await prisma.survey.create({ data: { title: `${prefix}survey-u`, questions: [], status: "published" } });
      // 作成・再開を同じ人がするので、1 分に 3 回まで送れる管理者にする
      const staff = await createStaff("admin");
      currentStaff = staff;
      const f = new FormData();
      f.set("idempotency_key", crypto.randomUUID());
      f.set("tag_id", a.tag.id);
      const started = await surveyActions.startSurveySend(survey.id, f);
      if (!started.ok) throw new Error(started.error);
      line.handler = () => ({ status: 500 });
      for (let i = 0; i < 5; i++) await step(started.jobId);
      line.handler = null;
      const statusOf = async () =>
        (await prisma.surveyRecipient.findMany({ where: { survey_id: survey.id }, orderBy: { applicant_id: "asc" } })).map((r) => r.status);
      const afterStop = { job: (await getJob(started.jobId)).status, ledger: await statusOf() };
      // 届いたか分からない相手は、新しい送信の対象にしない
      currentStaff = await createStaff("recruiter");
      const g = new FormData();
      g.set("idempotency_key", crypto.randomUUID());
      g.set("tag_id", a.tag.id);
      const blocked = await surveyActions.startSurveySend(survey.id, g);
      // 1 人は届いていたと確かめる → 受付済み。もう 1 人は送り直す → 送れたら受付済み
      const [x, y] = await prisma.jobRecipient.findMany({ where: { job_id: started.jobId }, orderBy: { id: "asc" } });
      const delivered = await act(actions.resolveUnknownRecipient, staff, { job_id: started.jobId, recipient_id: x.id, op: "mark_delivered" });
      const resend = await act(actions.resolveUnknownRecipient, staff, { job_id: started.jobId, recipient_id: y.id, op: "resend_unknown" });
      const resume = await act(actions.resumeBroadcast, staff, { job_id: started.jobId });
      line.requests = [];
      await step(started.jobId);
      return {
        afterStop,
        blocked: blocked.ok ? "ok" : blocked.error,
        delivered,
        resend,
        resume,
        resent: line.requests.length,
        job: (await getJob(started.jobId)).status,
        ledger: await statusOf(),
      };
    },

    /** アンケートのタイトルに {{last_name}} があっても差し込まず、文字のまま multicast で送る（ADR-0003） */
    async surveyPlaceholder() {
      line.reset();
      enqueued.length = 0;
      const a = await audience(3);
      const title = `${prefix}{{last_name}}さん向け`;
      const survey = await prisma.survey.create({ data: { title, questions: [], status: "published" } });
      currentStaff = await createStaff("admin");
      const f = new FormData();
      f.set("idempotency_key", crypto.randomUUID());
      f.set("tag_id", a.tag.id);
      const started = await surveyActions.startSurveySend(survey.id, f);
      if (!started.ok) throw new Error(started.error);
      for (let i = 0; i < 3 && ["queued", "running"].includes((await getJob(started.jobId)).status); i++) await step(started.jobId);
      const recipients = await prisma.jobRecipient.findMany({ where: { job_id: started.jobId }, select: { content: true } });
      return {
        status: (await getJob(started.jobId)).status,
        paths: line.requests.map((r) => r.path),
        literal: line.requests.every((r) => r.text.startsWith(`アンケート「${title}」`)),
        filled: recipients.filter((r) => r.content !== null && !r.content.includes("{{last_name}}")).length,
      };
    },

    /**
     * リマインドの確保の印はジョブの ID で見分ける: 前のジョブの後始末（取り消しの後の掃除・失敗の解放・送り直し）が、
     * 後から作った別のリマインドのジョブの reminded_at を消さない。自分の印は消す
     */
    async surveyRemindMarks() {
      const { releaseSurveyRecipients, prepareSurveyResend } = await import("../src/lib/jobs/survey-job");
      const marks = async (k: Awaited<ReturnType<typeof surveyKit>>, jobId: string) =>
        (await k.ledger()).map((r) => (r?.reminded_at === null ? "none" : r?.reminded_job_id === jobId ? "own" : "other"));

      // 1. A を送る前に取り消す → B が送る → A の後始末
      const k = await surveyKit(3);
      await k.sentLedger();
      const a = await k.started("survey_remind");
      line.quota = { status: 200, body: { type: "limited", value: 0 } };
      await step(a.id);
      const aPaused = await rowsBy(a.id);
      await act(actions.cancelBroadcast, a.staff, { job_id: a.id });
      line.quota = { status: 200, body: { type: "none" } };
      const b = await k.started("survey_remind");
      await step(b.id);
      const before = (await k.ledger()).map((r) => r!.reminded_at?.getTime());
      await runSweep();
      const aSwept = await rowsBy(a.id);
      // 失敗の解放と送り直しの準備を、A として直接呼んでも消えない
      const jobA = await getJob(a.id);
      await releaseSurveyRecipients(prisma, jobA, k.ids);
      for (const id of k.ids) await prepareSurveyResend(prisma, jobA, id);
      const kept = (await k.ledger()).map((r) => r!.reminded_at?.getTime());
      const afterA = await marks(k, b.id);
      line.requests = [];
      const again = await k.start("survey_remind");
      const cancelled = {
        aPaused,
        aSwept,
        afterA,
        unchanged: before.every((t, i) => t !== undefined && t === kept[i]),
        again: again.result.ok ? "ok" : again.result.error,
        requests: line.requests.length,
      };

      // 2. C が届いたか分からないまま失敗 → 1 時間後に D が 1 人目にだけ送る → C の送り直し
      const m = await surveyKit(2);
      await m.sentLedger();
      const c = await m.started("survey_remind");
      line.handler = () => ({ status: 500 });
      for (let i = 0; i < 5; i++) await step(c.id);
      line.handler = null;
      const unknownMarks = await marks(m, c.id);
      await prisma.surveyRecipient.updateMany({
        where: { survey_id: m.survey.id, applicant_id: m.ids[0] },
        data: { reminded_at: new Date(Date.now() - 61 * 60_000) },
      });
      const d = await m.started("survey_remind");
      line.requests = [];
      await step(d.id);
      const dSent = line.requests.flatMap((r) => r.to.map((t) => t.replace(m.lineId, "")));
      const dAt = (await m.ledger())[0]!.reminded_at!.getTime();
      const redirects: string[] = [];
      for (const id of m.ids) {
        const row = await prisma.jobRecipient.findFirstOrThrow({ where: { job_id: c.id, applicant_id: id } });
        redirects.push(await act(actions.resolveUnknownRecipient, c.staff, { job_id: c.id, recipient_id: row.id, op: "resend_unknown" }));
      }
      const prepared = await marks(m, d.id);
      const dKept = (await m.ledger())[0]!.reminded_at?.getTime() === dAt;
      await act(actions.resumeBroadcast, c.staff, { job_id: c.id });
      line.requests = [];
      await step(c.id);
      const resent = {
        unknownMarks,
        dSent,
        redirects,
        prepared,
        dKept,
        sentByC: line.requests.flatMap((r) => r.to.map((t) => t.replace(m.lineId, ""))),
        rows: await rowsBy(c.id),
      };

      // 3. 自分の印は消す: 止めたとき、まだ送っていない相手（skipped）の印は消え、届いたか分からない相手の印は残る
      const n = await surveyKit(2);
      await n.sentLedger();
      const e = await n.started("survey_remind");
      line.handler = () => ({ status: 500 });
      await step(e.id);
      line.handler = null;
      await prisma.jobRecipient.updateMany({ where: { job_id: e.id, applicant_id: n.ids[0] }, data: { first_attempted_at: null } });
      await act(actions.cancelBroadcast, e.staff, { job_id: e.id });
      await stopRecipients(e.id, "cancelled");
      const own = { marks: await marks(n, e.id), rows: await rowsBy(e.id) };

      return { cancelled, resent, own };
    },

    /**
     * 占有を失った古い呼び出しは、送信先の行を確保できないので台帳に触れない（新しい呼び出しが送っている最中の行を消さない）。
     * ほかの送信が先に確保した相手は、送らずに対象外にする
     */
    async surveyClaim() {
      const takeover = async (type: "survey_send" | "survey_remind") => {
        const k = await surveyKit(3);
        if (type === "survey_remind") await k.sentLedger();
        const job = await k.started(type);
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let entered!: () => void;
        const sending = new Promise<void>((r) => (entered = r));
        line.handler = async () => {
          entered();
          await gate;
        };
        let newer!: Promise<string>;
        beforeNextTransaction(async () => {
          await prisma.backgroundJob.update({ where: { id: job.id }, data: { lease_until: new Date(Date.now() - 1000) } });
          newer = step(job.id);
          await sending;
        });
        const older = await step(job.id);
        const state = async () =>
          (await k.ledger()).map((r) =>
            r === null ? "missing" : type === "survey_send" ? r.status : r.reminded_job_id === job.id && r.reminded_at ? "marked" : "unmarked"
          );
        const during = await state();
        release();
        const results = [older, await newer];
        return { results, during, after: await state(), requests: line.requests.length, maxDelivered: maxDelivered(), rows: await rowsBy(job.id) };
      };
      const send = await takeover("survey_send");
      const remind = await takeover("survey_remind");

      // 対象の確認の後、確保の前に、ほかの送信が 1 人目の台帳を作った
      const k = await surveyKit(3);
      const job = await k.started("survey_send");
      beforeNextTransaction(async () => {
        await prisma.surveyRecipient.create({ data: { survey_id: k.survey.id, applicant_id: k.ids[0], status: "sending" } });
      });
      line.handler = () => ({ status: 500 });
      await step(job.id);
      const sizes1 = (await prisma.jobRecipient.findMany({ where: { job_id: job.id, status: "sending" } })).map((r) => r.batch_size);
      line.handler = null;
      await step(job.id);
      const taken = {
        sizes1,
        sizes: line.requests.map((r) => r.to.length),
        rows: await rowsBy(job.id),
        status: (await getJob(job.id)).status,
        skipped: (await getJob(job.id)).skipped,
        others: (await k.ledger()).map((r) => `${r!.status}:${r!.job_id === job.id ? "own" : "other"}`),
      };
      return { send, remind, taken };
    },

    /** 終わったジョブの送り直しは、同じアンケート・同じ種類の別のジョブが動いていれば断る */
    async surveyOtherRunning() {
      const pause = async (id: string) => {
        line.quota = { status: 200, body: { type: "limited", value: 0 } };
        await step(id);
        line.quota = { status: 200, body: { type: "none" } };
      };
      const state = async (id: string) => {
        const job = await getJob(id);
        return { status: job.status, rows: await rowsBy(id) };
      };
      const badRequest = (bad: string) => (req: Omit<Sent, "status">) => (req.to.includes(bad) ? { status: 400, body: {} } : undefined);

      // 失敗した相手へのやり直し（送信）
      const k = await surveyKit(3);
      const first = await k.started("survey_send");
      line.handler = badRequest(`${k.lineId}1`);
      await step(first.id);
      line.handler = null;
      const second = await k.started("survey_send");
      await pause(second.id);
      const retryRefused = await act(actions.retryFailedRecipients, first.staff, { job_id: first.id });
      const retryUnchanged = await state(first.id);
      await act(actions.cancelBroadcast, second.staff, { job_id: second.id });
      const retryAfter = await act(actions.retryFailedRecipients, first.staff, { job_id: first.id });
      await step(first.id);
      const retry = { refused: retryRefused, unchanged: retryUnchanged, after: retryAfter, done: await state(first.id) };

      // 要確認の送り直し（送信）。「届いていた」は送らないので、動いていても扱える
      const m = await surveyKit(2);
      const lost = await m.started("survey_send");
      line.handler = () => ({ status: 500 });
      for (let i = 0; i < 5; i++) await step(lost.id);
      line.handler = null;
      // 新しい相手が 1 人増えたので、次の送信のジョブを作れる
      const added = await prisma.applicant.create({
        data: { last_name: "架空", first_name: "追加", email: `${m.mail}added@example.com`, line_user_id: `${m.lineId}added` },
      });
      await prisma.applicantTag.create({ data: { applicant_id: added.id, tag_id: m.tag.id } });
      const other = await m.started("survey_send");
      await pause(other.id);
      const [x, y] = await prisma.jobRecipient.findMany({ where: { job_id: lost.id }, orderBy: { id: "asc" } });
      const resendRefused = await act(actions.resolveUnknownRecipient, lost.staff, { job_id: lost.id, recipient_id: x.id, op: "resend_unknown" });
      const resendUnchanged = await state(lost.id);
      const delivered = await act(actions.resolveUnknownRecipient, lost.staff, { job_id: lost.id, recipient_id: y.id, op: "mark_delivered" });
      await act(actions.cancelBroadcast, other.staff, { job_id: other.id });
      const resendAfter = await act(actions.resolveUnknownRecipient, lost.staff, { job_id: lost.id, recipient_id: x.id, op: "resend_unknown" });
      const resend = { refused: resendRefused, unchanged: resendUnchanged, delivered, after: resendAfter, done: await state(lost.id) };

      // リマインド: 送信が動いていても断らない（種類が違う）。別のリマインドが動いていれば断る
      const r = await surveyKit(2);
      await r.sentLedger();
      const remind = await r.started("survey_remind");
      line.handler = badRequest(`${r.lineId}1`);
      await step(remind.id);
      line.handler = null;
      const extra = await prisma.applicant.create({
        data: { last_name: "架空", first_name: "追加", email: `${r.mail}added@example.com`, line_user_id: `${r.lineId}added` },
      });
      await prisma.applicantTag.create({ data: { applicant_id: extra.id, tag_id: r.tag.id } });
      const sending = await r.started("survey_send");
      await pause(sending.id);
      const withSend = await act(actions.retryFailedRecipients, remind.staff, { job_id: remind.id });
      line.handler = badRequest(`${r.lineId}1`);
      await step(remind.id);
      line.handler = null;
      const remind2 = await r.started("survey_remind");
      await pause(remind2.id);
      const withRemind = await act(actions.retryFailedRecipients, remind.staff, { job_id: remind.id });
      return { retry, resend, remind: { withSend, withRemind, state: await state(remind.id) } };
    },

    /** 削除・下書きに戻す操作は、ジョブの作成と同じロックを待ってから確かめる */
    async surveyLocked() {
      const { lockActiveSurveyJob } = await import("../src/lib/jobs/survey-job");
      const admin = await createStaff("admin");
      const run = async (action: (id: string) => Promise<unknown>) => {
        const survey = await prisma.survey.create({ data: { title: `${prefix}survey-l${seq++}`, questions: [], status: "published" } });
        currentStaff = admin;
        let pending!: Promise<unknown>;
        let settledWhileLocked = false;
        await prisma.$transaction(async (tx) => {
          await lockActiveSurveyJob(tx, "survey_send", survey.id);
          pending = action(survey.id).then((v) => ((settledWhileLocked = true), v));
          await new Promise((r) => setTimeout(r, 700));
          if (settledWhileLocked) return;
          // ロックを持ったままジョブを作る（作成の処理と同じ順）
          await tx.backgroundJob.create({
            data: {
              type: "survey_send",
              created_by: admin.id,
              idempotency_key: crypto.randomUUID(),
              params: { surveyId: survey.id, text: "架空", tagId: null },
              scope: { positionType: null },
              target_id: survey.id,
            },
          });
        });
        const waited = !settledWhileLocked;
        const result = (await pending) ?? null;
        const after = await prisma.survey.findUnique({ where: { id: survey.id }, select: { status: true } });
        return { waited, result, status: after?.status ?? "deleted" };
      };
      return { remove: await run(surveyActions.deleteSurvey), unpublish: await run(surveyActions.unpublishSurvey) };
    },

    /** 件数の多いアンケートの計測（手で実行する） */
    async surveyPerf() {
      const n = input.recipients ?? 40_000;
      const time = async <T>(f: () => Promise<T>) => {
        const at = performance.now();
        const value = await f();
        return { ms: Math.round(performance.now() - at), value };
      };
      line.reset();
      const k = await surveyKit(0);
      const big = await audience(n);
      await prisma.$executeRawUnsafe(`ANALYZE`);
      const create = async (type: "survey_send" | "survey_remind") => {
        currentStaff = await createStaff("admin");
        const f = new FormData();
        f.set("idempotency_key", crypto.randomUUID());
        if (type === "survey_send") f.set("tag_id", big.tag.id);
        const action = type === "survey_send" ? surveyActions.startSurveySend : surveyActions.startSurveyRemind;
        const t = await time(() => action(k.survey.id, f));
        if (!t.value.ok) throw new Error(t.value.error);
        return { ms: t.ms, id: t.value.jobId };
      };
      const runToEnd = async (id: string) => {
        const steps: number[] = [];
        while ((await getJob(id)).status !== "completed") steps.push((await time(() => step(id))).ms);
        return steps;
      };
      const screens = async () => {
        const visible = { survey_id: k.survey.id, status: "sent" as const };
        return {
          sentCountMs: (await time(() => prisma.surveyRecipient.count({ where: visible }))).ms,
          unrespondedMs: (
            await time(() => prisma.surveyRecipient.count({ where: { ...visible, applicant: { survey_responses: { none: { survey_id: k.survey.id } } } } }))
          ).ms,
          activeJobMs: (
            await time(() => prisma.backgroundJob.findFirst({ where: { target_id: k.survey.id, status: { in: ["queued", "running", "paused"] } } }))
          ).ms,
        };
      };
      const send = await create("survey_send");
      const sendSteps = await runToEnd(send.id);
      await prisma.surveyRecipient.updateMany({ where: { survey_id: k.survey.id }, data: { sent_at: new Date(Date.now() - 7_200_000) } });
      await prisma.$executeRawUnsafe(`ANALYZE`);
      const screen = await screens();
      const remind = await create("survey_remind");
      const remindSteps = await runToEnd(remind.id);
      // 取り消し・失敗の後の台帳の後始末（全員が失敗だったとして）
      await prisma.jobRecipient.updateMany({ where: { job_id: remind.id }, data: { status: "failed" } });
      await prisma.$executeRawUnsafe(`ANALYZE`);
      const stop = await time(() => stopRecipients(remind.id, "stopped"));
      return { n, createSendMs: send.ms, sendSteps, screen, createRemindMs: remind.ms, remindSteps, stopMs: stop.ms };
    },

    async cleanup() {
      const staff = { email: { startsWith: prefix } };
      await prisma.survey.deleteMany({ where: { title: { startsWith: prefix } } });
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
