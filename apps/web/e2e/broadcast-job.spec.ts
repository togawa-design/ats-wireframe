import { exec } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { test, expect } from "@playwright/test";

// 一斉送信のジョブ（ADR-0003「LINE の送り方」「二重に送らないこと」「失敗したときの扱い」）を実際の DB で確かめる。
// 本体は e2e/broadcast-job.db.ts。LINE は 127.0.0.1 の偽の API で、本物には届かない。データはすべて架空。

const run = `${Date.now()}`;

// 1 件ごとに tsx を 2 回（本体と後片付け）起動するので、既定の 30 秒より長くする
test.describe.configure({ timeout: 90_000 });

type Snapshot = {
  status: string;
  reason: string | null;
  total: number;
  succeeded: number;
  failed: number;
  unknown: number;
  skipped: number;
  attempts: number;
  leased: boolean;
  recipientCount: number;
  sentCount: number;
  messages: number;
  rows: Record<string, number>;
};
type Step = { result: string; job: Snapshot };
type Log = { event: string; severity: string; reason: string | null };

async function runDb<T>(mode: string, runId = `${run}${mode}`): Promise<T> {
  const { stdout } = await promisify(exec)("npx tsx --conditions=react-server e2e/broadcast-job.db.ts", {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, BROADCAST_DB: JSON.stringify({ run: runId, mode }) },
    maxBuffer: 10 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

/** 後片付けは、その実行の接頭辞で行う */
const scenario = (name: string, mode: string, check: (out: never) => void) =>
  test(name, async () => {
    try {
      check((await runDb(mode)) as never);
    } finally {
      await runDb("cleanup", `${run}${mode}`);
    }
  });

const allSent = (n: number) => ({
  status: "completed",
  total: n,
  succeeded: n,
  failed: 0,
  unknown: 0,
  skipped: 0,
  leased: false,
  recipientCount: n,
  sentCount: n,
  messages: n,
  rows: { sent: n },
});

scenario("差し込みなしは 500 人までの multicast。送る前にキーと宛先を DB に書き、終わりのログを出す", "multicast", (out: {
  result: string;
  again: string;
  sizes: number[];
  keys: number;
  delivered: number;
  maxDelivered: number;
  before: object[];
  job: Snapshot;
  events: Log[];
}) => {
  expect(out.result).toBe("done");
  expect(out.again).toBe("skipped");
  expect(out.sizes).toEqual([500, 500, 201]);
  expect(out.keys).toBe(3);
  expect([out.delivered, out.maxDelivered]).toEqual([1201, 1]);
  expect(out.before).toEqual([500, 500, 201].map((n) => ({ sending: n, sameTo: true, noContent: true, ageMs: true })));
  expect(out.job).toMatchObject(allSent(1201));
  expect(out.events.map((e) => e.event)).toContain("job.finished");
  expect(out.events).toContainEqual({ event: "line.sent", severity: "INFO", reason: null });
});

scenario("差し込みありは 1 人ずつの push。本文を埋めて、同時は 10 まで", "push", (out: {
  result: string;
  paths: string[];
  requests: number;
  keys: number;
  filled: boolean;
  maxInFlight: number;
  history: boolean;
  job: Snapshot;
}) => {
  expect(out).toMatchObject({ result: "done", paths: ["push"], requests: 25, keys: 25, filled: true, history: true });
  expect(out.maxInFlight).toBeLessThanOrEqual(10);
  expect(out.job).toMatchObject(allSent(25));
});

scenario("当月の残りが足りなければ 1 通も送らず一時停止。ちょうどなら送る", "quota", (out: Record<
  "short" | "exact" | "over" | "auth" | "down",
  Step & { sent: number; events: Log[] }
>) => {
  for (const name of ["short", "over"] as const) {
    expect(out[name].sent).toBe(0);
    expect(out[name].job).toMatchObject({ status: "paused", reason: "quota_exceeded", leased: false, rows: { pending: 3 } });
    expect(out[name].events).toEqual([{ event: "job.paused", severity: "WARNING", reason: "quota_exceeded" }]);
  }
  expect(out.exact.sent).toBe(3);
  expect(out.auth.job).toMatchObject({ status: "paused", reason: "line_auth_error" });
  expect(out.down).toMatchObject({ result: "retry", sent: 0 });
  expect(out.down.job).toMatchObject({ status: "running", attempts: 1, rows: { pending: 3 } });
});

scenario("429（レート・当月の上限）・401・403・トークン無しは、相手を失敗にせず未送信に戻す", "stops", (out: Record<
  "rate" | "monthly" | "unauthorized" | "forbidden" | "ratePush",
  Step & { cleared: number; events: Log[]; next: (Step & { delivered: number }) | null }
> & { noToken: Step & { requests: number } }) => {
  for (const name of ["rate", "ratePush"] as const) {
    expect(out[name].result).toBe("retry");
    expect(out[name].job).toMatchObject({ status: "running", attempts: 1, rows: { pending: 3 }, failed: 0 });
    expect(out[name].cleared).toBe(3);
    expect(out[name].next).toMatchObject({ result: "done", delivered: 3 });
    expect(out[name].next!.job).toMatchObject({ ...allSent(3), attempts: 0 });
  }
  expect(out.monthly.job).toMatchObject({ status: "paused", reason: "quota_exceeded", rows: { pending: 3 } });
  expect(out.monthly.events).toEqual([{ event: "job.paused", severity: "WARNING", reason: "quota_exceeded" }]);
  for (const name of ["unauthorized", "forbidden"] as const) {
    expect(out[name].job).toMatchObject({ status: "paused", reason: "line_auth_error", failed: 0, rows: { pending: 3 } });
    expect(out[name].events).toEqual([{ event: "job.paused", severity: "ERROR", reason: "line_auth_error" }]);
  }
  expect(out.noToken.requests).toBe(0);
  expect(out.noToken.job).toMatchObject({ status: "paused", reason: "line_not_configured", rows: { pending: 3 } });
});

scenario("500 は同じキー・宛先・本文で送り直し、409 は成功にする（1 人だけの multicast も）", "transient", (out: Record<
  "lost" | "notDelivered" | "single",
  { first: Step; result: string; sameRequest: boolean; paths: string[]; statuses: number[]; delivered: number; maxDelivered: number; job: Snapshot }
>) => {
  for (const [name, n, second] of [["lost", 3, 409], ["notDelivered", 3, 200], ["single", 1, 200]] as const) {
    expect(out[name].first.job).toMatchObject({ rows: { sending: n }, attempts: 1, succeeded: 0 });
    expect(out[name]).toMatchObject({
      result: "done",
      sameRequest: true,
      paths: ["multicast", "multicast"],
      statuses: [500, second],
      delivered: n,
      maxDelivered: 1,
    });
    expect(out[name].job).toMatchObject(allSent(n));
  }
});

scenario("失敗が 5 回続いたら止める。送ったかもしれない人は要確認、まだの人は送らない", "exhausted", (out: {
  results: string[];
  keys: number;
  job: Snapshot;
}) => {
  expect(out.results).toEqual(["retry", "retry", "retry", "retry", "skipped"]);
  expect(out.keys).toBe(1);
  expect(out.job).toMatchObject({
    status: "failed",
    reason: "too_many_attempts",
    unknown: 500,
    skipped: 100,
    rows: { "unknown:stopped": 500, "skipped:stopped": 100 },
  });
});

scenario("multicast の 400 は 1 人ずつの push に分け、不正な 1 人だけ失敗にする", "badRequest", (out: {
  result: string;
  pushes: number;
  newKeys: number;
  job: Snapshot;
  single: { paths: string[]; job: Snapshot };
}) => {
  expect(out).toMatchObject({ result: "done", pushes: 12, newKeys: 12 });
  expect(out.job).toMatchObject({ status: "completed", succeeded: 11, failed: 1, sentCount: 11, messages: 11 });
  expect(out.single.paths).toEqual(["multicast"]);
  expect(out.single.job).toMatchObject({ status: "completed", failed: 1, rows: { "failed:rejected": 1 } });
});

scenario("まとまりの人数が変わった・23 時間を超えた行は、送らずに要確認", "unknown", (out: Record<
  "changed" | "late" | "inTime",
  Step & { requests: number }
>) => {
  expect(out.changed.requests).toBe(0);
  expect(out.changed.job).toMatchObject({ status: "completed", unknown: 2, rows: { "unknown:batch_changed": 2 } });
  expect(out.late.requests).toBe(0);
  expect(out.late.job).toMatchObject({ status: "completed", unknown: 3, rows: { "unknown:expired": 3 } });
  expect(out.inTime.requests).toBe(1);
  expect(out.inTime.job).toMatchObject(allSent(3));
});

scenario("送る直前に対象から外れた人は送らない。ジョブより後の応募者は入れない", "eligibility", (out: {
  delivered: string[];
  job: Snapshot;
}) => {
  expect(out.delivered).toEqual(["3", "4", "5"]);
  expect(out.job).toMatchObject({ status: "completed", total: 5, succeeded: 3, skipped: 2 });
});

scenario("作成者が無効・権限なし・範囲の変化なら送らずに止める", "creator", (out: Record<
  "inactive" | "viewer" | "scope",
  Step & { requests: number }
>) => {
  for (const [name, reason] of [["inactive", "creator_not_allowed"], ["viewer", "creator_not_allowed"], ["scope", "scope_changed"]] as const) {
    expect(out[name].requests).toBe(0);
    expect(out[name].job).toMatchObject({ status: "failed", reason });
  }
});

scenario("送信中に一時停止したら次のまとまりは送らず、再開で続きだけ送る", "lostLease", (out: {
  result: string;
  paused: Snapshot;
  resumed: string;
  sizes: number[];
  maxDelivered: number;
  job: Snapshot;
}) => {
  expect(out.result).toBe("skipped");
  expect(out.paused).toMatchObject({ status: "paused", succeeded: 500, rows: { sent: 500, pending: 100 } });
  expect(out).toMatchObject({ resumed: "done", sizes: [500, 100], maxDelivered: 1 });
  expect(out.job).toMatchObject(allSent(600));
});

scenario("同時に呼ばれても、占有が切れて引き継いでも、同じ相手に 2 回届かず二重に数えない", "concurrent", (out: Record<
  "same" | "multicast" | "push",
  { results: string[]; delivered: number; maxDelivered: number; job: Snapshot }
>) => {
  expect(out.same.results).toEqual(["busy", "done"]);
  for (const [name, n] of [["same", 1100], ["multicast", 700], ["push", 25]] as const) {
    expect(out[name]).toMatchObject({ delivered: n, maxDelivered: 1 });
    expect(out[name].job).toMatchObject(allSent(n));
  }
});

scenario("50 秒の目安を超えたら次の番号を積んで終え、続きから送る", "budget", (out: {
  first: Step & { sent: number; enqueued: number; next: number };
  second: string;
  sizes: number[];
  maxDelivered: number;
  job: Snapshot;
}) => {
  expect(out.first).toMatchObject({ result: "done", sent: 500, enqueued: 1, next: 1 });
  expect(out.first.job).toMatchObject({ status: "running", leased: false, rows: { sent: 500, pending: 600 } });
  expect(out).toMatchObject({ second: "done", sizes: [500, 500, 100], maxDelivered: 1 });
  expect(out.job).toMatchObject(allSent(1100));
});

scenario("応募者の削除・30 日の明細の削除の後に数え直しても、受付数は減らない", "recount", (out: {
  afterDelete: Snapshot;
  day29: number;
  after: Snapshot;
}) => {
  expect(out.afterDelete).toMatchObject({ succeeded: 5, sentCount: 5, rows: { sent: 4 } });
  expect(out.day29).toBe(4);
  expect(out.after).toMatchObject({ total: 5, succeeded: 5, sentCount: 5, recipientCount: 5, rows: {} });
});

scenario("止めたとき、1 人ずつに分けてまだ送っていない相手は要確認にせず「止めた」にする", "stopSplit", (out: { job: Snapshot }) => {
  expect(out.job).toMatchObject({ unknown: 2, skipped: 1, rows: { "unknown:stopped": 2, "skipped:cancelled": 1 } });
});

scenario("掃除役: 一時停止中の 23 時間は要確認、30 日を超えた一時停止は取り消す", "sweeper", (out: Record<"stale" | "old", Snapshot>) => {
  expect(out.stale).toMatchObject({ status: "paused", unknown: 500, rows: { "unknown:expired": 500, pending: 100 } });
  expect(out.old).toMatchObject({
    status: "cancelled",
    reason: "paused_too_long",
    unknown: 500,
    skipped: 100,
    rows: { "unknown:stopped": 500, "skipped:cancelled": 100 },
  });
});

scenario("失敗した相手のやり直しは新しいキー。要確認の送り直しは再開を押すまで送らない", "operations", (out: {
  retried: { redirect: string; result: string; newKey: boolean; job: Snapshot };
  unknown: { beforeResume: { requests: number; job: Snapshot }; sentTo: number[]; job: Snapshot };
}) => {
  expect(out.retried).toMatchObject({ redirect: "?op_done=retry_failed", result: "done", newKey: true });
  expect(out.retried.job).toMatchObject(allSent(4));
  expect(out.unknown.beforeResume.requests).toBe(0);
  expect(out.unknown.beforeResume.job).toMatchObject({ status: "paused", reason: "resend_ready", succeeded: 1, unknown: 0 });
  expect(out.unknown.sentTo).toEqual([1]);
  expect(out.unknown.job).toMatchObject({ status: "completed", succeeded: 2, sentCount: 2, messages: 2 });
});

type Created = { outcomes: string[]; jobs: number; broadcasts: number; audits: number; sameJob: boolean };

test.describe("同時の作成", () => {
  let out: Record<"adminDifferentKeys" | "recruiterDifferentKeys" | "adminConfirmed" | "recruiterSameKey", Created>;
  test.beforeAll(async () => {
    out = await runDb("create");
  });
  test.afterAll(async () => {
    await runDb("cleanup", `${run}create`);
  });

  test("同じ本文の同時の要求は、重複の確認をすり抜けない", () => {
    expect(out.adminDifferentKeys).toMatchObject({ jobs: 1, broadcasts: 1, audits: 1 });
    expect(out.adminDifferentKeys.outcomes.filter((o) => o === "duplicate")).toHaveLength(7);
    expect(out.recruiterDifferentKeys).toMatchObject({ jobs: 1, broadcasts: 1, audits: 1 });
    expect(out.recruiterDifferentKeys.outcomes.filter((o) => o === "duplicate")).toHaveLength(4);
  });

  test("確認して送る場合も、回数の上限（管理者 3 回/分）を超えない", () => {
    expect(out.adminConfirmed).toMatchObject({ jobs: 3, broadcasts: 3, audits: 3 });
  });

  test("同じ操作の ID の同時の要求は、2 回目も同じジョブを返す（ADR-0003 の二重に送らないこと）", () => {
    expect(out.recruiterSameKey).toMatchObject({ outcomes: ["ok", "ok"], jobs: 1, sameJob: true });
  });
});

scenario("送信中に応募者が 1 人削除されても、LINE が受け付けたほかの人は受付済みになる", "deletedInFlight", (out: {
  delivered: number;
  job: Snapshot;
}) => {
  expect(out.delivered).toBe(5);
  expect(out.job).toMatchObject({ status: "completed", succeeded: 4, unknown: 0, messages: 4 });
});

scenario("送る前に応募者が削除されても、完了したジョブに「これから送る」人数が残らない", "deletedBeforeSend", (out: {
  job: Snapshot;
  remaining: number;
}) => {
  expect(out.job.status).toBe("completed");
  expect(out.remaining).toBe(0);
});

type SurveyCounts = { status: string; reason: string | null; total: number; succeeded: number; failed: number; skipped: number; unknown: number };

scenario("アンケートの送信・リマインドは、同時に押しても 1 つのジョブで、同じ相手に 2 回送らず、リマインドは 1 時間あける", "surveys", (out: {
  first: { ok: number; running: number; audits: number; job: SurveyCounts; ledger: Record<string, number>; maxDelivered: number; text: boolean; lineMessages: number };
  second: { job: SurveyCounts; ledger: Record<string, number>; delivered: string[] };
  none: { ok: boolean; error?: string };
  third: { ok: number; running: number; audits: number; job: SurveyCounts; skipped: Record<string, boolean>; remindText: boolean; failedCleared: boolean; sentKept: boolean };
  fourth: { job: SurveyCounts; delivered: string[] };
  unavailable: { unpublishBlocked: object; stillThere: boolean; job: SurveyCounts; requests: number; ledger: number; event: Log | null };
}) => {
  // 5 人が別々に押しても、ジョブは 1 つ（残り 4 人には動いているジョブを返す）。回数の制限の記録も 1 回
  expect(out.first).toMatchObject({ ok: 1, running: 4, audits: 1, maxDelivered: 1, text: true, lineMessages: 0 });
  // 20 人のうち 2 人は不正な宛先で失敗。台帳には受付済みの 18 人だけが残る
  expect(out.first.job).toMatchObject({ status: "completed", total: 20, succeeded: 18, failed: 2 });
  expect(out.first.ledger).toEqual({ sent: 18 });
  // 失敗した 2 人だけが次の送信の対象
  expect(out.second.job).toMatchObject({ status: "completed", total: 2, succeeded: 2 });
  expect(out.second.ledger).toEqual({ sent: 20 });
  expect(out.second.delivered).toHaveLength(2);
  expect(out.none.ok).toBe(false);
  // リマインドから 59 分・案内から 30 分・回答済みの 3 人を除く 17 人。うち 1 人は失敗
  expect(out.third).toMatchObject({ ok: 1, running: 4, audits: 1, remindText: true, failedCleared: true, sentKept: true });
  expect(out.third.job).toMatchObject({ status: "completed", total: 17, succeeded: 16, failed: 1 });
  expect(out.third.skipped).toEqual({ recent: true, old: true, sentRecently: true, answered: true });
  // 失敗した 1 人にだけ、すぐにやり直せる
  expect(out.fourth.job).toMatchObject({ status: "completed", total: 1, succeeded: 1 });
  expect(out.fourth.delivered).toHaveLength(1);
  // 動いている間は下書きに戻せず、削除もされない。それでも下書きにされたら、送らずに止める
  expect(out.unavailable).toMatchObject({
    unpublishBlocked: { ok: false },
    stillThere: true,
    requests: 0,
    ledger: 0,
    job: { status: "failed", reason: "survey_unavailable" },
    event: { event: "job.failed", severity: "WARNING", reason: "survey_unavailable" },
  });
});

scenario("アンケートの届いたか分からない相手は、台帳に残して次の送信の対象にせず、確かめたら受付済みにできる", "surveyUnknown", (out: {
  afterStop: { job: string; ledger: string[] };
  blocked: string;
  delivered: string;
  resend: string;
  resume: string;
  resent: number;
  job: string;
  ledger: string[];
}) => {
  expect(out.afterStop).toEqual({ job: "failed", ledger: ["unknown", "unknown"] });
  expect(out.blocked).toContain("送信できる相手がいません");
  expect([out.delivered, out.resend, out.resume]).toEqual(["?op_done=mark_delivered", "?op_done=resend_unknown", "?op_done=resume"]);
  expect(out.resent).toBe(1);
  expect(out.job).toBe("completed");
  expect(out.ledger).toEqual(["sent", "sent"]);
});

scenario("アンケートのタイトルに {{last_name}} があっても差し込まず、文字のまま multicast で送る", "surveyPlaceholder", (out: {
  status: string;
  paths: string[];
  literal: boolean;
  filled: number;
}) => {
  expect(out.status).toBe("completed");
  expect(out.paths).toEqual(["multicast"]);
  expect(out.literal).toBe(true);
  expect(out.filled).toBe(0);
});

scenario("前のリマインドのジョブの後始末は、後のジョブが書いた reminded_at を消さない（自分の印は消す）", "surveyRemindMarks", (out: {
  cancelled: { aPaused: object; aSwept: object; afterA: string[]; unchanged: boolean; again: string; requests: number };
  resent: {
    unknownMarks: string[];
    dSent: string[];
    redirects: string[];
    prepared: string[];
    dKept: boolean;
    sentByC: string[];
    rows: object;
  };
  own: { marks: string[]; rows: object };
}) => {
  expect(out.cancelled.aPaused).toEqual({ pending: 3 });
  expect(out.cancelled.aSwept).toEqual({ "skipped:cancelled": 3 });
  expect(out.cancelled).toMatchObject({ afterA: ["own", "own", "own"], unchanged: true, requests: 0 });
  expect(out.cancelled.again).toContain("リマインドできる相手がいません");
  expect(out.resent.unknownMarks).toEqual(["own", "own"]);
  expect(out.resent.dSent).toEqual(["1"]);
  expect(out.resent.redirects).toEqual(["?op_done=resend_unknown", "?op_done=resend_unknown"]);
  // 1 人目は D の印が残り、2 人目は C 自身の印なので消えて送り直せる
  expect(out.resent).toMatchObject({ prepared: ["own", "none"], dKept: true, sentByC: ["2"] });
  expect(out.resent.rows).toEqual({ sent: 1, "skipped:not_eligible": 1 });
  expect(out.own.rows).toEqual({ "skipped:cancelled": 1, "unknown:stopped": 1 });
  expect(out.own.marks).toEqual(["none", "own"]);
});

type Takeover = { results: string[]; during: string[]; after: string[]; requests: number; maxDelivered: number; rows: object };

scenario("占有を失った古い呼び出しは、新しい呼び出しが確保した台帳を消さない", "surveyClaim", (out: {
  send: Takeover;
  remind: Takeover;
  taken: { sizes1: number[]; sizes: number[]; rows: object; status: string; skipped: number; others: string[] };
}) => {
  for (const [name, during, after] of [["send", "sending", "sent"], ["remind", "marked", "marked"]] as const) {
    expect(out[name]).toMatchObject({ results: ["skipped", "done"], requests: 1, maxDelivered: 1 });
    expect(out[name].during).toEqual([during, during, during]);
    expect(out[name].after).toEqual([after, after, after]);
    expect(out[name].rows).toEqual({ sent: 3 });
  }
  // ほかの送信が確保した 1 人は送らず、まとまりの人数を 2 に書き直すので、同じキーで送り直せる
  expect(out.taken).toMatchObject({ sizes1: [2, 2], sizes: [2, 2], status: "completed", skipped: 1 });
  expect(out.taken.rows).toEqual({ sent: 2, "skipped:not_eligible": 1 });
  expect(out.taken.others).toEqual(["sending:other", "sent:own", "sent:own"]);
});

type Refusal = { refused: string; unchanged: { status: string; rows: object }; after: string; done: { status: string; rows: object } };

scenario("同じアンケート・同じ種類の別のジョブが動いていれば、やり直し・送り直しを断る", "surveyOtherRunning", (out: {
  retry: Refusal;
  resend: Refusal & { delivered: string };
  remind: { withSend: string; withRemind: string; state: { status: string; rows: object } };
}) => {
  expect(out.retry.refused).toBe("?op_error=survey_job_running");
  expect(out.retry.unchanged).toEqual({ status: "completed", rows: { sent: 2, "failed:rejected": 1 } });
  expect(out.retry.after).toBe("?op_done=retry_failed");
  expect(out.retry.done).toEqual({ status: "completed", rows: { sent: 3 } });
  expect(out.resend.refused).toBe("?op_error=survey_job_running");
  expect(out.resend.unchanged).toEqual({ status: "failed", rows: { "unknown:stopped": 2 } });
  expect(out.resend.delivered).toBe("?op_done=mark_delivered");
  expect(out.resend.after).toBe("?op_done=resend_unknown");
  expect(out.resend.done).toEqual({ status: "paused", rows: { pending: 1, "sent:marked_delivered": 1 } });
  expect(out.remind.withSend).toBe("?op_done=retry_failed");
  expect(out.remind.withRemind).toBe("?op_error=survey_job_running");
  expect(out.remind.state).toEqual({ status: "completed", rows: { sent: 1, "failed:rejected": 1 } });
});

scenario("アンケートの削除・下書きに戻す操作は、ジョブの作成のロックを待ってから確かめる", "surveyLocked", (out: Record<
  "remove" | "unpublish",
  { waited: boolean; result: { ok: boolean } | null; status: string }
>) => {
  expect(out.remove).toMatchObject({ waited: true, status: "published" });
  expect(out.unpublish).toMatchObject({ waited: true, status: "published", result: { ok: false } });
});

scenario("メンテナンスをまたいでも同じ相手に 2 回届かず、24 時間を超える停止でも失敗にならない。一時停止はそのまま", "maintenance", (out: {
  split: Step & { sentBefore: number; tasks: object[]; late: string; delivered: number; maxDelivered: number };
  short: Step & { tasks: number; swept: Snapshot; requests: number[]; maxDelivered: number };
  long: Step & { tasks: number; swept: Snapshot; requests: number[]; maxDelivered: number };
  paused: { kept: object; delivered: number; maxDelivered: number; job: Snapshot };
}) => {
  expect(out.split).toMatchObject({ sentBefore: 500, result: "done", late: "skipped", delivered: 1100, maxDelivered: 1 });
  expect(out.split.tasks).toEqual([{ sameSeq: true, attempt: 0, nonce: true }]);
  expect(out.split.job).toMatchObject(allSent(1100));
  // 短い停止は同じキーで送り直し、受け付け済み（409）を成功にする
  expect(out.short).toMatchObject({ tasks: 1, requests: [409], maxDelivered: 1, swept: { status: "running", attempts: 1 } });
  expect(out.short.job).toMatchObject(allSent(3));
  // キーの有効を超える停止は、送り直さず要確認にする
  expect(out.long).toMatchObject({ tasks: 1, requests: [], maxDelivered: 1, swept: { status: "running", attempts: 1 } });
  expect(out.long.job).toMatchObject({ status: "completed", unknown: 3, failed: 0, rows: { "unknown:expired": 3 } });
  expect(out.paused.kept).toEqual({ status: "paused", unchanged: true, tasks: 0, requests: 0 });
  expect(out.paused).toMatchObject({ delivered: 3, maxDelivered: 1 });
  expect(out.paused.job).toMatchObject(allSent(3));
});
