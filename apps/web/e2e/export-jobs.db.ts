// e2e/export-jobs.spec.ts 用。実際の DB で占有・同じ操作の ID・掃除役を動かし、結果を JSON で標準出力に返す。
// 実行: EXPORT_JOBS_DB='{"run":"x","mode":"claim"}' npx tsx --conditions=react-server e2e/export-jobs.db.ts
// mode=perf-* は手で実行する（件数の多いデータの計測。行を大量に作るので、ほかのテストと同時に流さない）。
// 書き込み先は E2E 用の DB（e2e/database-url.ts）と Storage エミュレーターだけ。データはすべて架空。
import { E2E_DATABASE_URL } from "./database-url";

process.env.DATABASE_URL = E2E_DATABASE_URL;

const stub = (request: string, exports: object) => {
  const id = require.resolve(request);
  require.cache[id] = { id, filename: id, loaded: true, exports } as unknown as NodeJS.Module;
};
stub("next/headers", { headers: async () => new Headers() });

type Input = {
  run: string;
  mode: "claim" | "samekey" | "sweeper" | "maintenance" | "deletion" | "resurrect" | "ui-seed" | "ui-state" | "cleanup" | "perf-seed" | "perf" | "perf-cleanup";
  key?: string;
  role?: "recruiter" | "viewer";
  access?: "both" | "sogo";
  applicants?: number;
};
const input = JSON.parse(process.env.EXPORT_JOBS_DB!) as Input;
const prefix = `e2e-jobs-${input.run}-`;

// 掃除役・作成の確認では、キューに積んだ内容を控えるだけにする
const enqueued: { jobId: string; seq: number; attempt: number; nonce?: number }[] = [];
// 占有の確認では、ファイルは作らずに回数と行数だけを数える（perf は本物の Storage エミュレーターに書く）
let writes = 0;
let duringWrite: (path: string) => Promise<void> = async () => {};
const files = new Set<string>();
if (!input.mode.startsWith("perf")) {
  stub("../src/lib/jobs/queue", { enqueueJobStep: async (t: (typeof enqueued)[number]) => void enqueued.push(t) });
  class ExportStorageNotConfigured extends Error {}
  stub("../src/lib/jobs/export-storage", {
    ExportStorageNotConfigured,
    exportObjectPath: (id: string) => `exports/${id}.csv`,
    writeExportCsv: async (path: string, _headers: unknown, batches: AsyncGenerator<unknown[]>) => {
      writes++;
      let rows = 0;
      for await (const batch of batches) rows += batch.length;
      await new Promise((r) => setTimeout(r, 300));
      await duringWrite(path);
      files.add(path);
      return rows;
    },
    deleteExportCsv: async (path: string) => void files.delete(path),
    openExportCsv: async () => null,
  });
}

const logs: string[] = [];
console.log = (line: unknown) => void logs.push(String(line));

async function main() {
  const { prisma } = await import("../src/lib/prisma");

  let seq = 0;
  const createStaff = (role: "admin" | "recruiter" | "viewer" = "recruiter", access: "both" | "sogo" = "both", name = `${seq++}`) =>
    prisma.staff.create({
      data: { name: `架空${name}`.slice(0, 50), email: `${prefix}${name}@fujiarte.local`, google_id: `pending:${prefix}${name}`, role, position_type_access: access },
    });
  const createJob = (staffId: string, data: object = {}) =>
    prisma.backgroundJob.create({
      data: { type: "export_applicants", created_by: staffId, idempotency_key: crypto.randomUUID(), scope: { positionType: null }, ...data },
    });
  const get = (id: string) => prisma.backgroundJob.findUniqueOrThrow({ where: { id } });

  async function cleanup() {
    const staff = { email: { startsWith: prefix } };
    await prisma.backgroundJob.deleteMany({ where: { creator: staff } });
    await prisma.auditLog.deleteMany({ where: { staff } });
    await prisma.selection.deleteMany({ where: { applicant: { email: { startsWith: prefix } } } });
    await prisma.applicant.deleteMany({ where: { email: { startsWith: prefix } } });
    await prisma.selectionStage.deleteMany({ where: { flow: { name: { startsWith: prefix } } } });
    await prisma.selectionFlow.deleteMany({ where: { name: { startsWith: prefix } } });
    await prisma.staff.deleteMany({ where: staff });
  }

  /** 内定のステージを持つ専用のフロー（既定のフローは変えない） */
  async function offerStage() {
    const flow = await prisma.selectionFlow.create({
      data: { name: `${prefix}flow`, is_default: false, is_active: true, stages: { create: [{ name: "内定", order: 1, stage_type: "offer" }] } },
      include: { stages: true },
    });
    return { flowId: flow.id, stageId: flow.stages[0].id };
  }

  /** 架空の応募者 n 人（半分は内定）。登録日は 1997 年で、内定者の書き出しを期間で絞れるようにする */
  async function seedApplicants(n: number) {
    const { flowId, stageId } = await offerStage();
    await prisma.$executeRawUnsafe(`
      INSERT INTO "Applicant" (last_name, first_name, email, position_type, created_at, updated_at)
      SELECT '架空', CASE WHEN i = 1 THEN '=1+1,"行"' ELSE 'j' || i END, '${prefix}a' || lpad(i::text, 7, '0') || '@example.com',
             (CASE i % 3 WHEN 0 THEN 'sogo' WHEN 1 THEN 'gino' END)::"position_type",
             timestamp '1997-06-01' + i * interval '1 second', now()
      FROM generate_series(1, ${n}) i`);
    await prisma.$executeRawUnsafe(`
      INSERT INTO "Selection" (applicant_id, flow_id, current_stage_id, created_at)
      SELECT id, '${flowId}'::uuid, '${stageId}'::uuid, created_at FROM "Applicant" WHERE email LIKE '${prefix}a%'`);
  }

  async function claim() {
    const { runJobStep } = await import("../src/lib/jobs/runner");
    const staff = await createStaff("admin");
    const rounds = [];
    for (let i = 0; i < 3; i++) {
      const job = await createJob(staff.id);
      writes = 0;
      const results = await Promise.all([runJobStep(job.id, 0), runJobStep(job.id, 0), runJobStep(job.id, 0), runJobStep(job.id, 0)]);
      const after = await get(job.id);
      // 終わった後の重複した配信（同じ通し番号・次の通し番号）
      const late = [await runJobStep(job.id, 0), await runJobStep(job.id, 1)];
      rounds.push({ results: results.sort(), writes, late, status: after.status, next_seq: after.next_seq, lease: after.lease_token });
    }
    // 占有が切れたジョブは取り直せる。占有中は busy
    const expired = await createJob(staff.id, { status: "running", lease_token: crypto.randomUUID(), lease_until: new Date(Date.now() - 1000) });
    const held = await createJob(staff.id, { status: "running", lease_token: crypto.randomUUID(), lease_until: new Date(Date.now() + 60_000) });
    writes = 0;
    return { rounds, expired: await runJobStep(expired.id, 0), held: await runJobStep(held.id, 0), writes };
  }

  async function samekey() {
    const { createExportJob } = await import("../src/lib/jobs/create");
    const { EXPORT_DEFINITIONS } = await import("../src/lib/export/definitions");
    const staff = await createStaff("recruiter");
    const key = crypto.randomUUID();
    const scope = { positionType: null };
    const results = await Promise.all(
      Array.from({ length: 8 }, () => createExportJob(staff, EXPORT_DEFINITIONS.applicants, scope, {}, key))
    );
    const other = await createExportJob(staff, EXPORT_DEFINITIONS.offers, scope, {}, key);
    const counts = async () => ({
      jobs: await prisma.backgroundJob.count({ where: { created_by: staff.id } }),
      audits: await prisma.auditLog.count({ where: { staff_id: staff.id, action: "export" } }),
    });
    const same = { ok: results.every((r) => r.ok), ids: new Set(results.map((r) => (r.ok ? r.jobId : r.reason))).size, ...(await counts()), enqueued: enqueued.length };
    // 回数の制限: 違う ID を同時に出しても 10 件まで
    const limited = await createStaff("recruiter");
    const many = await Promise.all(
      Array.from({ length: 15 }, () => createExportJob(limited, EXPORT_DEFINITIONS.applicants, scope, {}, crypto.randomUUID()))
    );
    return {
      same,
      other,
      many: { ok: many.filter((r) => r.ok).length, jobs: await prisma.backgroundJob.count({ where: { created_by: limited.id } }) },
    };
  }

  async function sweeper() {
    const { runSweep } = await import("../src/lib/jobs/sweeper");
    const staff = await createStaff("admin");
    const old = new Date(Date.now() - 6 * 60_000);
    const past = new Date(Date.now() - 1000);
    const future = new Date(Date.now() + 60_000);
    const file = (name: string) => {
      files.add(name);
      return name;
    };
    const jobs = {
      queued: await createJob(staff.id, { updated_at: old }),
      expiredLease: await createJob(staff.id, { status: "running", lease_until: past, updated_at: old, attempts: 1, next_seq: 3 }),
      fresh: await createJob(staff.id, { updated_at: new Date(Date.now() - 60_000) }),
      leased: await createJob(staff.id, { status: "running", lease_until: future, updated_at: old }),
      exhausted: await createJob(staff.id, { status: "running", lease_until: past, updated_at: old, attempts: 4 }),
      // 順番待ちは回数に数えないが、作成から 24 時間を超えたら止める
      waitedTooLong: await createJob(staff.id, { updated_at: old, created_at: new Date(Date.now() - 25 * 60 * 60_000) }),
      expiredFile: await createJob(staff.id, { status: "completed", file_path: file(`${prefix}f1`), expires_at: past }),
      keptFile: await createJob(staff.id, { status: "completed", file_path: file(`${prefix}f2`), expires_at: future }),
      failedFile: await createJob(staff.id, { status: "failed", file_path: file(`${prefix}f3`) }),
    };
    const results = await Promise.all([runSweep(), runSweep()]);
    const state: Record<string, object> = {};
    for (const [name, job] of Object.entries(jobs)) {
      const now = await get(job.id);
      state[name] = {
        status: now.status,
        attempts: now.attempts,
        enqueued: enqueued.filter((e) => e.jobId === job.id).map((e) => `${e.seq}-${e.attempt}`),
        file: now.file_path !== null,
      };
    }
    return { state, resumed: results[0].resumed + results[1].resumed, failed: results[0].failed + results[1].failed, files: files.size };
  }

  /** メンテナンスを切った後の掃除役（ADR-0004 の 5 節）。32 時間の停止が 30 秒前に終わった形にする */
  async function maintenance() {
    const { runSweep } = await import("../src/lib/jobs/sweeper");
    const staff = await createStaff("admin");
    const ago = (ms: number) => new Date(Date.now() - ms);
    const M = 60_000;
    const H = 60 * M;
    const windows = [{ startedAt: ago(32 * H).toISOString(), endedAt: ago(30_000).toISOString() }];
    const jobs = {
      // 停止中に止まったもの。回数が上限の手前でも失敗にしない
      running: await createJob(staff.id, { status: "running", lease_until: ago(31 * H), updated_at: ago(31 * H), attempts: 4, next_seq: 3 }),
      // STALL_MS（5 分）より新しくても、終了より前なら待たずに拾う
      queuedRecent: await createJob(staff.id, { updated_at: ago(2 * M), created_at: ago(2 * M) }),
      // 40 時間前に作成 → 停止を除くと 8 時間
      queued40h: await createJob(staff.id, { updated_at: ago(31 * H), created_at: ago(40 * H) }),
      // 60 時間前に作成 → 停止を除いても 28 時間
      queued60h: await createJob(staff.id, { updated_at: ago(31 * H), created_at: ago(60 * H) }),
      afterEnd: await createJob(staff.id, { status: "running", lease_until: ago(1000), updated_at: ago(10_000), attempts: 1 }),
      leased: await createJob(staff.id, { status: "running", lease_until: new Date(Date.now() + M), updated_at: ago(31 * H), attempts: 1 }),
      paused: await createJob(staff.id, { status: "paused", updated_at: ago(31 * H), created_at: ago(40 * H), attempts: 2 }),
    };
    // 1 回の上限（100 件）を超える件数。全部が回数の上限の手前
    const BULK = 250;
    await prisma.backgroundJob.createMany({
      data: Array.from({ length: BULK }, (_, i) => ({
        type: "export_applicants" as const,
        created_by: staff.id,
        idempotency_key: crypto.randomUUID(),
        status: "running" as const,
        attempts: 4,
        lease_until: ago(20 * H),
        updated_at: ago(20 * H - i),
      })),
    });
    const named = new Set(Object.values(jobs).map((j) => j.id));
    const pending = () =>
      prisma.backgroundJob.count({ where: { created_by: staff.id, updated_at: { lt: new Date(windows[0].endedAt) }, status: { in: ["queued", "running"] }, lease_until: { lt: new Date() } } });
    const sweepMs: number[] = [];
    let failed = 0;
    for (let i = 0; i < 10 && (i === 0 || (await pending()) > 0); i++) {
      const t = performance.now();
      failed += (await runSweep(new Date(), windows)).failed;
      sweepMs.push(Math.round(performance.now() - t));
    }
    const state: Record<string, object> = {};
    for (const [name, job] of Object.entries(jobs)) {
      const after = await get(job.id);
      const tasks = enqueued.filter((e) => e.jobId === job.id);
      state[name] = {
        status: after.status,
        attempts: after.attempts,
        enqueued: tasks.map((e) => `${e.seq}-${e.attempt}${e.nonce ? "-nonce" : ""}`),
      };
    }
    const bulk = await prisma.backgroundJob.findMany({ where: { created_by: staff.id, id: { notIn: [...named] } } });
    const perJob = bulk.map((j) => enqueued.filter((e) => e.jobId === j.id).length);
    return {
      state,
      failed,
      bulk: {
        n: bulk.length,
        attempts: [...new Set(bulk.map((j) => j.attempts))],
        status: [...new Set(bulk.map((j) => j.status))],
        enqueuedPerJob: [...new Set(perJob)],
      },
      sweeps: sweepMs.length,
      maxSweepMs: Math.max(...sweepMs),
    };
  }

  /** 作成中の応募者の削除: 作り直し、後片付けは作成中の行を触らない。完了後の削除はファイルを消し、ダウンロードの判定で拒否する */
  async function deletion() {
    const { runJobStep } = await import("../src/lib/jobs/runner");
    const { purgeExportFiles } = await import("../src/lib/jobs/sweeper");
    const { exportInvalidatedByDeletion } = await import("../src/lib/jobs/export-validity");
    const staff = await createStaff("admin");
    const audit = () =>
      prisma.auditLog.create({ data: { staff_id: staff.id, action: "delete_applicant", target_type: "Applicant", ip_address: "unknown" } });
    const run = async (deletions: number) => {
      const job = await createJob(staff.id);
      writes = 0;
      let during: (string | null)[] = [];
      duringWrite = async () => {
        if (writes > deletions) return;
        await audit();
        await purgeExportFiles();
        during.push((await get(job.id)).file_path);
      };
      await runJobStep(job.id, 0);
      duringWrite = async () => {};
      const after = await get(job.id);
      const out = {
        writes,
        status: after.status,
        reason: after.pause_reason,
        path: after.file_path !== null,
        pathKeptDuringRunning: during.every((p) => p !== null),
        file: files.has(`exports/${job.id}.csv`),
        invalidated: after.status === "completed" ? await exportInvalidatedByDeletion(after.started_at) : null,
      };
      during = [];
      return { out, job };
    };
    const once = await run(1);
    const always = await run(99);
    // 完了の後の削除
    const done = await run(0);
    const before = await exportInvalidatedByDeletion((await get(done.job.id)).started_at);
    await audit();
    const afterDelete = await exportInvalidatedByDeletion((await get(done.job.id)).started_at);
    await purgeExportFiles();
    return {
      once: once.out,
      always: always.out,
      completed: {
        before,
        afterDelete,
        path: (await get(done.job.id)).file_path,
        file: files.has(`exports/${done.job.id}.csv`),
      },
    };
  }

  /** 調査用: 占有の期限が切れた後に掃除役が failed にしたジョブを、古い呼び出しが上書きするか */
  async function resurrect() {
    const { runJobStep } = await import("../src/lib/jobs/runner");
    const { runSweep } = await import("../src/lib/jobs/sweeper");
    const staff = await createStaff("admin");
    const job = await createJob(staff.id, { attempts: 4 });
    let swept = "";
    duringWrite = async () => {
      const old = new Date(Date.now() - 20 * 60_000);
      await prisma.backgroundJob.update({ where: { id: job.id }, data: { lease_until: old, updated_at: old } });
      await runSweep();
      swept = (await get(job.id)).status;
    };
    const result = await runJobStep(job.id, 0);
    return { swept, result, final: (await get(job.id)).status };
  }

  async function uiSeed() {
    const out: Record<string, string> = {};
    for (const [key, role, access] of [
      ["owner", "recruiter", "both"],
      ["other", "recruiter", "both"],
      ["sogo", "recruiter", "sogo"],
      ["limit", "recruiter", "both"],
    ] as const) {
      out[key] = (await createStaff(role, access, key)).email;
    }
    const limit = await prisma.staff.findUniqueOrThrow({ where: { email: out.limit } });
    await prisma.auditLog.createMany({
      data: Array.from({ length: 10 }, () => ({ staff_id: limit.id, action: "export" as const, target_type: "applicants", ip_address: "unknown" })),
    });
    await seedApplicants(input.applicants ?? 12);
    return { emails: out, prefix };
  }

  async function uiState() {
    const staff = await prisma.staff.findUniqueOrThrow({ where: { email: `${prefix}${input.key}@fujiarte.local` } });
    const jobs = await prisma.backgroundJob.findMany({ where: { created_by: staff.id }, orderBy: { created_at: "asc" } });
    return {
      jobs: jobs.map((j) => ({ id: j.id, type: j.type, status: j.status, total: j.total, path: j.file_path, params: j.params })),
      audits: (await prisma.auditLog.findMany({ where: { staff_id: staff.id, action: "export" } })).map(
        (a) => (a.after_value as { kind?: string } | null)?.kind ?? "sync"
      ),
    };
  }

  // ---- 件数の多いデータの計測（手で実行） ----
  async function perfSeed() {
    await createStaff("admin", "both", "perf");
    await createStaff("recruiter", "sogo", "perfsogo");
    await seedApplicants(input.applicants ?? 10_000);
    await prisma.$executeRawUnsafe(`ANALYZE "Applicant", "Selection", "AuditLog"`);
    return { applicants: await prisma.applicant.count() };
  }

  async function perf() {
    // 投入は失敗させる（create より先に差し替える。裏の処理が作成の計測に混ざらないように）
    stub("../src/lib/jobs/queue", {
      enqueueJobStep: async () => {
        throw new Error("計測では積まない");
      },
    });
    const { createExportJob } = await import("../src/lib/jobs/create");
    const { runJobStep } = await import("../src/lib/jobs/runner");
    const { EXPORT_DEFINITIONS } = await import("../src/lib/export/definitions");
    const stats = (ms: number[]) => {
      ms.sort((a, b) => a - b);
      return { p50: Math.round(ms[9]), p95: Math.round(ms[18]), max: Math.round(ms[19]) };
    };
    const out: Record<string, object> = { applicants: { n: await prisma.applicant.count() } };
    for (const access of ["both", "sogo"] as const) {
      for (const kind of ["applicants", "offers"] as const) {
        const count: number[] = [];
        const create: number[] = [];
        const scope = { positionType: access === "sogo" ? ("sogo" as const) : null };
        for (let i = 0; i < 20; i++) {
          const staff = await createStaff("recruiter", access);
          const t = performance.now();
          // 画面と同じ: 既定のしきい 5 万＋1 まで数えてから、ジョブを作る。キューへの投入（本番は Cloud Tasks）は含まない
          await EXPORT_DEFINITIONS[kind].count(scope, {}, 50_001);
          count.push(performance.now() - t);
          await createExportJob(staff, EXPORT_DEFINITIONS[kind], scope, {}, crypto.randomUUID());
          create.push(performance.now() - t);
          await prisma.backgroundJob.deleteMany({ where: { created_by: staff.id } });
        }
        out[`${kind}-${access}`] = { count: stats(count), countAndCreate: stats(create) };
      }
    }
    const admin = await prisma.staff.findUniqueOrThrow({ where: { email: `${prefix}perf@fujiarte.local` } });
    for (const type of ["export_applicants", "export_offers"] as const) {
      const job = await createJob(admin.id, { type });
      const t = performance.now();
      const result = await runJobStep(job.id, 0);
      const after = await get(job.id);
      out[`background-${type}`] = { ms: Math.round(performance.now() - t), result, rows: after.total, rssMb: Math.round(process.memoryUsage().rss / 1e6) };
    }
    return out;
  }

  try {
    switch (input.mode) {
      case "cleanup":
      case "perf-cleanup":
        await cleanup();
        return { done: true };
      case "claim":
        return await claim();
      case "samekey":
        return await samekey();
      case "sweeper":
        return await sweeper();
      case "maintenance":
        return await maintenance();
      case "deletion":
        return await deletion();
      case "resurrect":
        return await resurrect();
      case "ui-seed":
        return await uiSeed();
      case "ui-state":
        return await uiState();
      case "perf-seed":
        return await perfSeed();
      case "perf":
        return await perf();
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().then(
  (out) => process.stdout.write(JSON.stringify(out)),
  (e) => {
    process.stderr.write(String(e?.stack ?? e));
    process.exit(1);
  }
);
