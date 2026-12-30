// e2e/send-safety.spec.ts 用。実際の DB で withRateLimit・送信履歴を直接動かし、結果を JSON で標準出力に返す。
// 実行: SEND_SAFETY_DB='{"run":"x","mode":"rate"}' npx tsx --conditions=react-server e2e/send-safety.db.ts
// mode=perf は手で実行する（件数の多いデータの計測。行を大量に作って消すので、ほかのテストと同時に流さない）。
// 書き込み先は E2E 用の DB（e2e/database-url.ts）だけ。データはすべて架空。
import { E2E_DATABASE_URL } from "./database-url";

process.env.DATABASE_URL = E2E_DATABASE_URL;

// withRateLimit はリクエストの中で headers() を読むので、ここでは差し替える
let forwardedFor: string | null = null;
const headersPath = require.resolve("next/headers");
require.cache[headersPath] = {
  id: headersPath,
  filename: headersPath,
  loaded: true,
  exports: { headers: async () => new Headers(forwardedFor === null ? {} : { "x-forwarded-for": forwardedFor }) },
} as unknown as NodeJS.Module;

// アンケートの送信・リマインドを直接呼ぶための差し替え。LINE には何も送らず、呼ばれた相手を控える
const stub = (request: string, exports: object) => {
  const id = require.resolve(request);
  require.cache[id] = { id, filename: id, loaded: true, exports } as unknown as NodeJS.Module;
};
let currentStaff: unknown = null;
const sent: string[] = [];
let failing = new Set<string>();
stub("../src/lib/auth", { getCurrentStaff: async () => currentStaff });
stub("../src/lib/line/client", {
  sendTextMessage: async (to: string) => {
    if (failing.has(to)) throw new Error("架空の送信の失敗");
    sent.push(to);
  },
  describeLineSendError: () => "失敗",
});
stub("next/cache", { revalidatePath: () => {} });
process.env.NEXT_PUBLIC_SURVEY_LIFF_ID = "e2e-liff";

// 構造化ログは標準出力に出るので、控えて、結果の JSON と混ざらないようにする
const logs: string[] = [];
console.log = (line: unknown) => void logs.push(String(line));

type Input = { run: string; mode: "rate" | "history" | "survey" | "cleanup" | "perf" | "perf-survey" | "ui-staff" | "ui-state"; recipients?: number; key?: string; access?: "both" | "sogo" };
const input = JSON.parse(process.env.SEND_SAFETY_DB!) as Input;
const prefix = `e2e-safety-${input.run}-`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { prisma } = await import("../src/lib/prisma");
  const { withRateLimit, RATE_RULES } = await import("../src/lib/rate-limit");
  const { getBroadcastHistory } = await import("../src/lib/line/broadcast-history");

  let seq = 0;
  const createStaff = (role: "admin" | "recruiter" | "interviewer", access: "both" | "sogo" | "gino" = "both") => {
    const key = `${prefix}${seq++}`;
    return prisma.staff.create({
      data: { name: key.slice(-60), email: `${key}@example.com`, google_id: `pending:${key}`, role, position_type_access: access },
    });
  };
  type Staff = Awaited<ReturnType<typeof createStaff>>;

  async function cleanup() {
    const staff = { email: { startsWith: prefix } };
    await prisma.lineMessage.deleteMany({ where: { applicant: { email: { startsWith: prefix } } } });
    await prisma.lineBroadcast.deleteMany({ where: { sender: staff } });
    await prisma.survey.deleteMany({ where: { title: { startsWith: prefix } } });
    await prisma.applicantTag.deleteMany({ where: { tag: { creator: staff } } });
    await prisma.tag.deleteMany({ where: { creator: staff } });
    await prisma.applicant.deleteMany({ where: { email: { startsWith: prefix } } });
    await prisma.auditLog.deleteMany({ where: { staff } });
    await prisma.staff.deleteMany({ where: staff });
  }

  const line = RATE_RULES.lineBroadcast;
  const exp = RATE_RULES.export;
  const lineAudit = () => ({ targetType: "LineBroadcast" });
  const expAudit = () => ({ targetType: "applicants" });
  const tryLine = async (s: Staff) => (await withRateLimit(s, line, async () => null, lineAudit)).ok;
  const tryExport = async (s: Staff) => (await withRateLimit(s, exp, async () => null, expAudit)).ok;
  const times = async (n: number, f: () => Promise<boolean>) => {
    const out: boolean[] = [];
    for (let i = 0; i < n; i++) out.push(await f());
    return out;
  };
  const audit = (s: Staff, action: "line_send" | "export" | "document_export", target_type: string, created_at = new Date()) =>
    prisma.auditLog.create({ data: { staff_id: s.id, action, target_type, created_at, ip_address: "unknown" } });
  const auditCount = (s: Staff) => prisma.auditLog.count({ where: { staff_id: s.id } });

  /** n 件を同時に出す。run を少し遅らせて、判定と記録の間が重なるようにする */
  async function concurrent(s: Staff, rule: typeof line | typeof exp | typeof RATE_RULES.lineDirect, n: number, targetType: string, delay = 50) {
    const settled = await Promise.allSettled(
      Array.from({ length: n }, () => withRateLimit(s, rule, () => sleep(delay), () => ({ targetType })))
    );
    return {
      passed: settled.filter((r) => r.status === "fulfilled" && r.value.ok).length,
      refused: settled.filter((r) => r.status === "fulfilled" && !r.value.ok).length,
      errors: settled.flatMap((r) => (r.status === "rejected" ? [String(r.reason?.code ?? r.reason?.message)] : [])),
    };
  }

  async function rate() {
    const recruiter = await createStaff("recruiter");
    const admin = await createStaff("admin");
    const sequence = {
      recruiterLine: await times(3, () => tryLine(recruiter)),
      adminLine: await times(5, () => tryLine(admin)),
      recruiterExport: await times(12, () => tryExport(recruiter)),
      adminExport: await times(11, () => tryExport(admin)),
    };
    const counts = { recruiter: await auditCount(recruiter), admin: await auditCount(admin) };

    // 数える対象: 書き出しは export のすべて。送信は target_type ごと。ほかの action は数えない
    const mixed = await createStaff("recruiter");
    for (let i = 0; i < 5; i++) await audit(mixed, "export", "applicants");
    for (let i = 0; i < 3; i++) await audit(mixed, "export", "offers");
    await audit(mixed, "export", "other");
    for (let i = 0; i < 20; i++) await audit(mixed, "document_export", "applicants");
    for (let i = 0; i < 20; i++) await audit(mixed, "line_send", "Applicant");
    const targets = { export: await times(2, () => tryExport(mixed)), line: await times(2, () => tryLine(mixed)) };
    const survey = await createStaff("recruiter");
    await audit(survey, "line_send", "Survey");
    const surveyCounts = await tryLine(survey);

    // 1 対 1 は 30 回/分で、一斉送信とは別に数える
    const direct = await createStaff("admin");
    const directAudit = () => ({ targetType: "Applicant" });
    const tryDirect = async () => (await withRateLimit(direct, RATE_RULES.lineDirect, async () => null, directAudit)).ok;
    for (let i = 0; i < 20; i++) await audit(direct, "line_send", "LineBroadcast");
    for (let i = 0; i < 29; i++) await audit(direct, "line_send", "Applicant");
    const directResult = [await tryDirect(), await tryDirect()];
    const direct2 = await createStaff("recruiter");
    for (let i = 0; i < 40; i++) await audit(direct2, "line_send", "Applicant");
    const broadcastAfterDirect = await tryLine(direct2);
    const direct3 = await createStaff("recruiter");
    for (let i = 0; i < 27; i++) await audit(direct3, "line_send", "Applicant");
    const directConcurrent = await concurrent(direct3, RATE_RULES.lineDirect, 8, "Applicant", 20);

    // 時間の窓の境目（Date.now を固定する）
    const windows: Record<string, boolean> = {};
    const realNow = Date.now;
    const at = realNow();
    for (const [name, ms, fill, rule, action, targetType] of [
      ["line", 60_000, 1, line, "line_send", "Survey"],
      ["export", 3_600_000, 10, exp, "export", "offers"],
    ] as const) {
      for (const [label, age] of [["inside", ms - 1], ["edge", ms], ["outside", ms + 1]] as const) {
        const s = await createStaff("recruiter");
        for (let i = 0; i < fill; i++) await audit(s, action, targetType, new Date(at - age));
        Date.now = () => at;
        try {
          windows[`${name}:${label}`] = (await withRateLimit(s, rule, async () => null, () => ({ targetType }))).ok;
        } finally {
          Date.now = realNow;
        }
      }
    }

    // 同時の要求
    const c1 = await createStaff("recruiter");
    const c2 = await createStaff("admin");
    const c3 = await createStaff("recruiter");
    for (let i = 0; i < 8; i++) await audit(c3, "export", "applicants");
    const c4 = await createStaff("recruiter");
    const concurrency = {
      recruiterLine: await concurrent(c1, line, 5, "LineBroadcast"),
      adminLine: await concurrent(c2, line, 10, "Survey"),
      export: await concurrent(c3, exp, 5, "offers"),
      // 接続の上限（10）を超える数
      many: await concurrent(c4, line, 30, "LineBroadcast"),
    };
    const concurrencyCounts = [await auditCount(c1), await auditCount(c2), await auditCount(c3), await auditCount(c4)];

    // 担当者は混ざらない
    const busy = await createStaff("recruiter");
    const other = await createStaff("recruiter");
    await tryLine(busy);
    const isolation = [await tryLine(busy), await tryLine(other)];
    const pair = await Promise.all([createStaff("recruiter"), createStaff("recruiter")]);
    const isolationConcurrent = await Promise.all(pair.map(tryLine));

    // ロールバック
    const rb = await createStaff("recruiter");
    const newBroadcast = (tx: Parameters<Parameters<typeof withRateLimit>[2]>[0]) =>
      tx.lineBroadcast.create({ data: { template_text: "架空", recipient_count: 1, sent_count: 0, sent_by: rb.id } });
    const rollback = { runThrew: false, auditThrew: false, broadcasts: -1, audits: -1, after: false };
    await withRateLimit(rb, line, async (tx) => {
      await newBroadcast(tx);
      throw new Error("boom");
    }, lineAudit).catch(() => (rollback.runThrew = true));
    // 監査ログの書き込みの失敗（target_type は 50 文字まで）
    await withRateLimit(rb, line, newBroadcast, () => ({ targetType: "x".repeat(51) })).catch(() => (rollback.auditThrew = true));
    rollback.broadcasts = await prisma.lineBroadcast.count({ where: { sent_by: rb.id } });
    rollback.audits = await auditCount(rb);
    rollback.after = await tryLine(rb);

    // X-Forwarded-For が長い・IP でなくても、記録できる
    const ips: string[] = [];
    for (const value of ["2001:db8::1, 10.0.0.1", "x".repeat(300), `fe80::1%${"a".repeat(38)}`, "not-an-ip"]) {
      forwardedFor = value;
      const s = await createStaff("recruiter");
      await tryLine(s);
      ips.push((await prisma.auditLog.findFirstOrThrow({ where: { staff_id: s.id } })).ip_address);
    }
    forwardedFor = null;

    // 件数の列: SmallInt の上限を超える値
    const big = await createStaff("admin");
    const bigResult = await withRateLimit(
      big,
      line,
      (tx) => tx.lineBroadcast.create({ data: { template_text: "架空", recipient_count: 40_000, sent_count: 0, sent_by: big.id } }),
      (b) => ({ targetType: "LineBroadcast", targetId: b.id, afterValue: { recipient_count: 40_000 } })
    );
    let bigCounts: number[] = [];
    if (bigResult.ok) {
      const saved = await prisma.lineBroadcast.update({ where: { id: bigResult.value.id }, data: { sent_count: 40_000 } });
      bigCounts = [saved.recipient_count, saved.sent_count];
    }

    const limited = logs.map((l) => JSON.parse(l)).filter((l) => l.event === "rate.limited");
    return {
      directResult, broadcastAfterDirect, directConcurrent,
      sequence, counts, targets, surveyCounts, windows, concurrency, concurrencyCounts, isolation, isolationConcurrent, rollback, ips, bigCounts,
      log: {
        reasons: [...new Set(limited.map((l) => l.reason))].sort(),
        severity: [...new Set(limited.map((l) => l.severity))],
        rawStaffId: logs.some((l) => l.includes(recruiter.id)),
      },
    };
  }

  async function history() {
    const sender = await createStaff("recruiter");
    const sogo = await createStaff("recruiter", "sogo");
    const gino = await createStaff("recruiter", "gino");
    const interviewer = await createStaff("interviewer");
    const admin = await createStaff("admin");
    // 直近 50 件に入るように、先の日付にする
    const base = Date.UTC(2999, 0, 1);
    const sentAt = (i: number) => new Date(base + i * 86_400_000);
    const applicants = await prisma.applicant.createManyAndReturn({
      // アクセス日時: 各送信の前・ちょうど・1ms 後と、未アクセス
      data: [null, -1, 0, 1, 86_400_000, 86_400_001, 10 * 86_400_000, null].map((offset, i) => ({
        last_name: "架空",
        first_name: `n${i}`,
        email: `${prefix}a${i}@example.com`,
        mypage_last_accessed_at: offset === null ? null : new Date(base + offset),
      })),
    });
    const owners = [sender, sender, sogo, gino, interviewer];
    const broadcasts = [];
    for (const [i, owner] of owners.entries()) {
      broadcasts.push(
        await prisma.lineBroadcast.create({
          data: { template_text: `${prefix}b${i}`, recipient_count: 8, sent_count: 8, sent_by: owner.id, sent_at: sentAt(i) },
        })
      );
    }
    for (const [i, broadcast] of broadcasts.entries()) {
      // 4 番目は送信先なし
      const targets = i === 3 ? [] : applicants.slice(i);
      if (targets.length) {
        await prisma.lineMessage.createMany({
          data: targets.map((a) => ({ applicant_id: a.id, broadcast_id: broadcast.id, direction: "outbound" as const })),
        });
      }
    }
    // 1 回の一斉送信で同じ人に 2 通は、DB が受け付けない（ADR-0003。linemsg_broadcast_applicant_key）
    const duplicateRejected = await prisma.lineMessage
      .create({ data: { applicant_id: applicants[6].id, broadcast_id: broadcasts[2].id, direction: "outbound" } })
      .then(
        () => false,
        (e: { code?: string }) => e.code === "P2002"
      );
    // 一斉送信でないメッセージは数えない（同じ人に何通あってもよい）
    await prisma.lineMessage.create({ data: { applicant_id: applicants[6].id, direction: "outbound" } });
    await prisma.lineMessage.create({ data: { applicant_id: applicants[6].id, direction: "outbound" } });

    // 以前の数え方（送信先の明細を読んで、アプリで比べる）
    const old = (
      await prisma.lineBroadcast.findMany({
        orderBy: { sent_at: "desc" },
        take: 50,
        include: { messages: { select: { applicant: { select: { mypage_last_accessed_at: true } } } } },
      })
    ).map((b) => [
      b.id,
      b.messages.filter((m) => m.applicant.mypage_last_accessed_at !== null && m.applicant.mypage_last_accessed_at > b.sent_at).length,
    ]);
    const all = await getBroadcastHistory(admin);
    const mine = (items: { templateText: string }[]) =>
      items.filter((h) => h.templateText.startsWith(prefix)).map((h) => h.templateText.slice(prefix.length));
    const visible: Record<string, string[]> = {};
    const foreign: Record<string, number> = {};
    for (const [name, s] of Object.entries({ admin, sender, sogo, gino, interviewer })) {
      const items = await getBroadcastHistory(s);
      visible[name] = mine(items);
      foreign[name] = items.length - visible[name].length;
    }
    return {
      duplicateRejected,
      old,
      current: all.map((h) => [h.id, h.openedCount]),
      opened: Object.fromEntries(all.filter((h) => h.templateText.startsWith(prefix)).map((h) => [h.templateText.slice(prefix.length), h.openedCount])),
      visible,
      foreign,
    };
  }

  /** 架空の応募者 n 人（LINE 連携済み）にタグを付けて、公開中のアンケートを作る */
  async function surveyFixture(n: number) {
    const owner = await createStaff("admin");
    const tag = await prisma.tag.create({ data: { name: `s${input.run}`.slice(-50), color: "#000000", created_by: owner.id } });
    await prisma.$executeRawUnsafe(`
      INSERT INTO "Applicant" (last_name, first_name, email, line_user_id, updated_at)
      SELECT '架空', 's' || i, '${prefix}s' || i || '@example.com', 'U${input.run}-' || i, now()
      FROM generate_series(1, ${n}) i`);
    await prisma.$executeRawUnsafe(`
      INSERT INTO "ApplicantTag" (applicant_id, tag_id)
      SELECT id, '${tag.id}'::uuid FROM "Applicant" WHERE email LIKE '${prefix}s%'`);
    const survey = await prisma.survey.create({ data: { title: `${prefix}survey`, questions: [], status: "published" } });
    const form = () => {
      const f = new FormData();
      f.set("tag_id", tag.id);
      return f;
    };
    return { owner, survey, form };
  }

  async function survey() {
    const { sendSurvey, remindSurvey } = await import("../src/app/(app)/masters/surveys/actions");
    const { survey, form } = await surveyFixture(20);
    const lineId = (i: number) => `U${input.run}-${i}`;

    /**
     * 全員が「送信先を読み終えて、確保する前」で止まるように、各担当者のロックを先に取ってから呼ぶ。
     * （同じ送信先の一覧を持った状態で、確保が並んで走る）
     */
    async function together<T>(call: () => Promise<T>) {
      let calls!: Promise<T>[];
      // 回数の制限（1 回/分）に当たらないように、毎回 5 人を新しく作る
      const staffs: Staff[] = [];
      for (let i = 0; i < 5; i++) staffs.push(await createStaff("recruiter"));
      await prisma.$transaction(async (tx) => {
        for (const s of staffs) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`rate:line_broadcast:${s.id}`}))`;
        calls = staffs.map((s) => {
          // getCurrentStaff は呼び出しの最初に同期で読まれる
          currentStaff = s;
          return call();
        });
        await sleep(1500);
      });
      return Promise.all(calls);
    }
    const audits = async (kind: string) =>
      (await prisma.auditLog.findMany({ where: { target_id: survey.id } }))
        .map((a) => a.after_value as { kind: string; recipient_count: number })
        .filter((v) => v.kind === kind)
        .map((v) => v.recipient_count)
        .sort((a, b) => a - b);
    const summary = async (results: Awaited<ReturnType<typeof sendSurvey>>[]) => ({
      ok: results.every((r) => r.ok),
      totals: results.map((r) => (r.ok ? r.total : -1)).sort((a, b) => a - b),
      sent: sent.length,
      unique: new Set(sent).size,
      recipients: await prisma.surveyRecipient.count({ where: { survey_id: survey.id } }),
    });

    // 1 人目と 2 人目は送信に失敗する
    failing = new Set([lineId(1), lineId(2)]);
    const first = await summary(await together(() => sendSurvey(survey.id, form())));
    const firstAudits = await audits("send");
    // 失敗した相手は確保が外れ、次の送信の対象になる
    failing = new Set();
    sent.length = 0;
    currentStaff = await createStaff("recruiter");
    const retry = await summary([await sendSurvey(survey.id, form())]);

    // リマインド: 59 分前は対象外、61 分前と未実施は対象
    const remindedAt = async (i: number, minutes: number) =>
      prisma.surveyRecipient.updateMany({
        where: { survey_id: survey.id, applicant: { line_user_id: lineId(i) } },
        data: { reminded_at: new Date(Date.now() - minutes * 60_000) },
      });
    // 案内は 2 時間前に送った扱いにし、4 人目だけ 30 分前（案内から 1 時間たっていないので対象外）
    await prisma.surveyRecipient.updateMany({
      where: { survey_id: survey.id },
      data: { sent_at: new Date(Date.now() - 120 * 60_000) },
    });
    await prisma.surveyRecipient.updateMany({
      where: { survey_id: survey.id, applicant: { line_user_id: lineId(4) } },
      data: { sent_at: new Date(Date.now() - 30 * 60_000) },
    });
    await remindedAt(1, 59);
    await remindedAt(2, 61);
    sent.length = 0;
    failing = new Set([lineId(3)]);
    const remind = await summary(await together(() => remindSurvey(survey.id)));
    const remindAudits = await audits("remind");
    const skipped = {
      recent: !sent.includes(lineId(1)),
      old: sent.includes(lineId(2)),
      sentRecently: !sent.includes(lineId(4)),
    };
    // 失敗した相手は reminded_at が元に戻るので、すぐの再実行でその相手にだけ送られる
    failing = new Set();
    sent.length = 0;
    currentStaff = await createStaff("recruiter");
    const again = await summary([await remindSurvey(survey.id)]);
    const failedRecipient = await prisma.surveyRecipient.findFirstOrThrow({
      where: { survey_id: survey.id, applicant: { line_user_id: lineId(3) } },
    });
    const sentLogs = logs
      .map((l) => JSON.parse(l))
      .filter((l) => l.event === "line.sent" && l.message.startsWith("アンケートの"));
    return {
      first, firstAudits, retry, remind, remindAudits, skipped, again,
      failedResent: sent.length === 1 && sent[0] === lineId(3) && failedRecipient.reminded_at !== null,
      partial: sentLogs.filter((l) => l.reason === "partial_failure" && l.severity === "WARNING").length,
      finished: sentLogs.length,
    };
  }

  /** 件数の多い送信先で、確保（制限のトランザクションの中）が時間内に終わるか */
  async function perfSurvey() {
    const n = input.recipients ?? 10_000;
    const { sendSurvey, remindSurvey } = await import("../src/app/(app)/masters/surveys/actions");
    const { survey, form } = await surveyFixture(n);
    const timed = async (f: () => Promise<unknown>) => {
      currentStaff = await createStaff("recruiter");
      sent.length = 0;
      const t = performance.now();
      try {
        const result = await f();
        return { ms: Math.round(performance.now() - t), result, sent: sent.length };
      } catch (e) {
        return { ms: Math.round(performance.now() - t), error: String((e as Error).message).slice(-400), sent: sent.length };
      }
    };
    const send = await timed(() => sendSurvey(survey.id, form()));
    // 送信が失敗しても、リマインドを同じ件数で測れるように、送信済みの記録を直接作る
    const before = await prisma.surveyRecipient.count({ where: { survey_id: survey.id } });
    if (before === 0) {
      await prisma.$executeRawUnsafe(`
        INSERT INTO "SurveyRecipient" (survey_id, applicant_id)
        SELECT '${survey.id}'::uuid, id FROM "Applicant" WHERE email LIKE '${prefix}s%'`);
    }
    return { recipients: n, send, recipientsAfterSend: before, remind: await timed(() => remindSurvey(survey.id)) };
  }

  /** 件数の多いデータ: 直近の 50 件の一斉送信が、それぞれ recipients 人に送った状態で計測する */
  async function perf() {
    const n = input.recipients ?? 10_000;
    const admin = await createStaff("admin");
    const restricted = await createStaff("recruiter", "sogo");
    await prisma.$executeRawUnsafe(`
      INSERT INTO "Applicant" (last_name, first_name, email, mypage_last_accessed_at, updated_at)
      SELECT '架空', 'p' || i, '${prefix}p' || i || '@example.com',
             CASE WHEN i % 2 = 0 THEN timestamp '2999-06-01' END, now()
      FROM generate_series(1, ${n}) i`);
    await prisma.$executeRawUnsafe(`
      INSERT INTO "LineBroadcast" (template_text, recipient_count, sent_count, sent_by, sent_at)
      SELECT '${prefix}perf' || i, ${n}, ${n},
             CASE WHEN i <= 25 THEN '${admin.id}'::uuid ELSE '${restricted.id}'::uuid END,
             timestamp '2999-01-01' + i * interval '1 day'
      FROM generate_series(1, 50) i`);
    await prisma.$executeRawUnsafe(`
      INSERT INTO "LineMessage" (applicant_id, broadcast_id, direction, content)
      SELECT a.id, b.id, 'outbound', '架空のメッセージ本文です。説明会のご案内です。'
      FROM "Applicant" a CROSS JOIN "LineBroadcast" b
      WHERE a.email LIKE '${prefix}p%' AND b.template_text LIKE '${prefix}perf%'`);
    // 監査ログ: この担当者の古い記録 10 万件
    for (let i = 0; i < 100; i++) {
      await prisma.auditLog.createMany({
        data: Array.from({ length: 1000 }, (_, j) => ({
          staff_id: admin.id, action: "export" as const, target_type: "applicants", ip_address: "unknown",
          created_at: new Date(Date.now() - 2 * 3_600_000 - (i * 1000 + j) * 1000),
        })),
      });
    }
    await prisma.$executeRawUnsafe(`ANALYZE "Applicant", "LineBroadcast", "LineMessage", "AuditLog"`);

    const measure = async (f: () => Promise<unknown>) => {
      const ms: number[] = [];
      for (let i = 0; i < 20; i++) {
        const t = performance.now();
        await f();
        ms.push(performance.now() - t);
      }
      ms.sort((a, b) => a - b);
      return { p50: Math.round(ms[9]), p95: Math.round(ms[18]), max: Math.round(ms[19]) };
    };
    const history = await getBroadcastHistory(admin);
    const ids = history.map((h) => h.id);
    const plan = await prisma.$queryRaw<{ "QUERY PLAN": string }[]>`
      EXPLAIN (ANALYZE, BUFFERS) SELECT m.broadcast_id, count(*)::int AS n
      FROM "LineMessage" m JOIN "LineBroadcast" b ON b.id = m.broadcast_id JOIN "Applicant" a ON a.id = m.applicant_id
      WHERE m.broadcast_id = ANY(${ids}::uuid[]) AND a.mypage_last_accessed_at > b.sent_at
      GROUP BY m.broadcast_id`;
    return {
      recipients: n,
      messages: n * 50,
      openedFirst: history[0].openedCount,
      historyAdmin: await measure(() => getBroadcastHistory(admin)),
      historyRestricted: await measure(() => getBroadcastHistory(restricted)),
      rateCheckWith100kAudit: await measure(() => tryExport(admin)),
      plan: plan.map((r) => r["QUERY PLAN"]),
    };
  }

  try {
    if (input.mode === "cleanup") return { done: true, ...(await cleanup()) };
    if (input.mode === "rate") return await rate();
    if (input.mode === "history") return await history();
    if (input.mode === "survey") return await survey();
    // 画面のテスト用の担当者を作る
    if (input.mode === "ui-staff") {
      const email = `${prefix}ui-${input.key}@fujiarte.local`;
      await prisma.staff.create({
        data: { name: `架空${input.key}`, email, google_id: `pending:${prefix}ui-${input.key}`, role: "recruiter", position_type_access: input.access ?? "both" },
      });
      return { email };
    }
    // 一斉送信の相手（架空。LINE の ID も架空で、E2E には本物のチャネルが無い）
    if (input.mode === "ui-line-target") {
      await prisma.applicant.create({
        data: { last_name: "架空", first_name: "送信先", email: `${prefix}line-target@example.com`, line_user_id: `U${input.run}target` },
      });
      return { done: true };
    }
    if (input.mode === "ui-state") {
      const staff = await prisma.staff.findUniqueOrThrow({ where: { email: `${prefix}ui-${input.key}@fujiarte.local` } });
      return {
        exports: await prisma.auditLog.count({ where: { staff_id: staff.id, action: "export" } }),
        lineSends: await prisma.auditLog.count({ where: { staff_id: staff.id, action: "line_send" } }),
        broadcasts: await prisma.lineBroadcast.count({ where: { sent_by: staff.id } }),
      };
    }
    try {
      return input.mode === "perf-survey" ? await perfSurvey() : await perf();
    } finally {
      await cleanup();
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
