import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { auditLogData } from "@/lib/audit-log";
import { withRateLimit } from "@/lib/rate-limit";
import { logPermissionDenied, logSecurityEvent } from "@/lib/security-log";
import { recountBroadcast, stopRecipients } from "@/lib/jobs/broadcast-job";
import { enqueueJobStep } from "@/lib/jobs/queue";
import { cancelBroadcast, pauseBroadcast, resolveUnknownRecipient, resumeBroadcast, retryFailedRecipients } from "./actions";

vi.mock("@/lib/prisma", () => ({ prisma: mockDeep<PrismaClient>() }));
vi.mock("@/lib/auth", () => ({ getCurrentStaff: vi.fn() }));
vi.mock("@/lib/audit-log", () => ({ auditLogData: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ RATE_RULES: { lineBroadcast: {} }, withRateLimit: vi.fn() }));
vi.mock("@/lib/security-log", () => ({ logSecurityEvent: vi.fn(), logPermissionDenied: vi.fn() }));
vi.mock("@/lib/jobs/broadcast-job", () => ({ recountBroadcast: vi.fn(), stopRecipients: vi.fn() }));
vi.mock("@/lib/jobs/queue", () => ({ enqueueJobStep: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
}));

const db = prisma as unknown as DeepMockProxy<PrismaClient>;
const JOB = "11111111-1111-4111-8111-111111111111";
const ROW = "22222222-2222-4222-8222-222222222222";
const staff = (role = "admin", access = "both", id = "me") => ({ id, role, position_type_access: access }) as never;
const updatedAt = new Date("2026-12-30T00:00:00Z");
const job = (status: string, extra: object = {}) =>
  ({ id: JOB, type: "line_broadcast", status, created_by: "me", scope: { positionType: null }, prepare_cursor: { done: true, quotaChecked: true }, updated_at: updatedAt, ...extra }) as never;
const form = (extra: Record<string, string> = {}) => {
  const f = new FormData();
  for (const [k, v] of Object.entries({ job_id: JOB, ...extra })) f.set(k, v);
  return f;
};
const to = (suffix: string) => `redirect:/jobs/${JOB}${suffix}`;
const actions = [pauseBroadcast, resumeBroadcast, cancelBroadcast, retryFailedRecipients, resolveUnknownRecipient];
const nothingWritten = () => {
  expect(db.backgroundJob.updateMany).not.toHaveBeenCalled();
  expect(db.jobRecipient.updateMany).not.toHaveBeenCalled();
  expect(enqueueJobStep).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  mockReset(db);
  vi.mocked(getCurrentStaff).mockResolvedValue(staff());
  vi.mocked(auditLogData).mockImplementation(async (p) => p as never);
  vi.mocked(enqueueJobStep).mockResolvedValue(undefined);
  db.$transaction.mockImplementation((async (fn: (tx: unknown) => unknown) => fn(db)) as never);
  db.backgroundJob.findUnique.mockResolvedValue(job("running"));
  db.backgroundJob.updateMany.mockResolvedValue({ count: 1 });
  db.jobRecipient.updateMany.mockResolvedValue({ count: 2 });
  db.lineBroadcast.findUnique.mockResolvedValue({ id: "bc-1", template_text: "元の本文" } as never);
  vi.mocked(withRateLimit).mockImplementation(async (_s, _r, run, audit) => {
    const value = await run(db as never);
    audit(value);
    return { ok: true, value };
  });
});

describe.each(actions.map((a) => [a.name, a] as const))("%s の権限", (_, action) => {
  it("未ログインはログインへ", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    await expect(action(form())).rejects.toThrow("redirect:/login");
    nothingWritten();
  });

  it("ID の形が違う・存在しないジョブは一覧へ", async () => {
    await expect(action(form({ job_id: "x" }))).rejects.toThrow("redirect:/jobs");
    db.backgroundJob.findUnique.mockResolvedValue(null);
    await expect(action(form())).rejects.toThrow("redirect:/jobs");
    nothingWritten();
  });

  it.each([
    ["面接官", staff("interviewer")],
    ["閲覧のみ", staff("viewer")],
    ["区分が限られる他人", staff("recruiter", "sogo", "other")],
  ])("%s は断って記録する", async (_, who) => {
    vi.mocked(getCurrentStaff).mockResolvedValue(who);
    await expect(action(form())).rejects.toThrow(/^redirect:\/jobs$/);
    expect(logPermissionDenied).toHaveBeenCalledWith(expect.objectContaining({ reason: "not_owner" }));
    nothingWritten();
  });

  it("本人でも、今の範囲がジョブの範囲を含まなければ scope_mismatch", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(staff("recruiter", "sogo"));
    await expect(action(form())).rejects.toThrow(to("?op_error=scope_mismatch"));
    nothingWritten();
  });
});

describe("一時停止・取り消し", () => {
  it("一時停止は占有を外して通し番号を進め、回数に数えない監査ログと job.operated", async () => {
    await expect(pauseBroadcast(form())).rejects.toThrow(to("?op_done=pause"));
    expect(db.backgroundJob.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: JOB, status: { in: ["queued", "running"] } },
      data: { status: "paused", pause_reason: "paused_by_user", next_seq: { increment: 1 }, lease_token: null },
    });
    expect(auditLogData).toHaveBeenCalledWith(expect.objectContaining({ targetType: "BackgroundJob", afterValue: { op: "pause" } }));
    expect(logSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "job.operated", reason: "pause" }));
    expect(withRateLimit).not.toHaveBeenCalled();
  });

  it("取り消しは状態だけを変えて job.cancelled。相手の後始末は掃除役に任せる（40 万人で数秒かかるため）。一時停止中からもできる", async () => {
    await expect(cancelBroadcast(form())).rejects.toThrow(to("?op_done=cancel"));
    expect(db.backgroundJob.updateMany.mock.calls[0][0].where).toEqual({ id: JOB, status: { in: ["queued", "running", "paused"] } });
    expect(stopRecipients).not.toHaveBeenCalled();
    expect(logSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "job.cancelled" }));
  });

  it.each([pauseBroadcast, cancelBroadcast])("状態が先に変わっていたら（0 件）not_allowed_now で、何も記録しない", async (action) => {
    db.backgroundJob.updateMany.mockResolvedValue({ count: 0 });
    await expect(action(form())).rejects.toThrow(to("?op_error=not_allowed_now"));
    expect(db.auditLog.create).not.toHaveBeenCalled();
    expect(stopRecipients).not.toHaveBeenCalled();
    expect(logSecurityEvent).not.toHaveBeenCalled();
  });
});

describe("再開", () => {
  beforeEach(() => {
    db.backgroundJob.findUnique.mockResolvedValue(job("paused"));
    db.backgroundJob.findUnique.mockResolvedValueOnce(job("paused")).mockResolvedValueOnce({ next_seq: 7 } as never);
  });

  it("通数を確かめ直す状態にして、回数の制限の中で順番待ちに戻し、積む", async () => {
    await expect(resumeBroadcast(form())).rejects.toThrow(to("?op_done=resume"));
    expect(db.backgroundJob.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: JOB, status: "paused", updated_at: updatedAt },
      data: { status: "queued", attempts: 0, paused_at: null, prepare_cursor: { done: true, quotaChecked: false } },
    });
    expect(withRateLimit).toHaveBeenCalled();
    expect(enqueueJobStep).toHaveBeenCalledWith({ jobId: JOB, seq: 7, attempt: 0, nonce: expect.any(Number) }, "line_broadcast");
  });

  it("回数の上限なら rate_limited で、積まない", async () => {
    vi.mocked(withRateLimit).mockResolvedValue({ ok: false });
    await expect(resumeBroadcast(form())).rejects.toThrow(to("?op_error=rate_limited"));
    nothingWritten();
  });

  it("積めなくても再開は受け付け、job.enqueue_failed を出す", async () => {
    vi.mocked(enqueueJobStep).mockRejectedValue(new Error("x"));
    await expect(resumeBroadcast(form())).rejects.toThrow(to("?op_done=resume"));
    expect(logSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "job.enqueue_failed", severity: "ERROR" }));
  });

  it.each(["queued", "running", "completed", "failed", "cancelled"])("%s からは再開できない", async (status) => {
    db.backgroundJob.findUnique.mockReset();
    db.backgroundJob.findUnique.mockResolvedValue(job(status));
    await expect(resumeBroadcast(form())).rejects.toThrow(to("?op_error=not_allowed_now"));
    expect(withRateLimit).not.toHaveBeenCalled();
    nothingWritten();
  });
});

describe("失敗した相手のやり直し", () => {
  beforeEach(() => {
    db.backgroundJob.findUnique.mockResolvedValueOnce(job("completed")).mockResolvedValueOnce({ next_seq: 4 } as never);
  });

  it("failed だけを、キーや宛先を消して未送信に戻し、積む", async () => {
    await expect(retryFailedRecipients(form())).rejects.toThrow(to("?op_done=retry_failed"));
    expect(db.jobRecipient.updateMany.mock.calls[0][0]).toEqual({
      where: { job_id: JOB, status: "failed" },
      data: { status: "pending", retry_key: null, batch_size: null, sent_to: null, content: null, first_attempted_at: null, error_code: null },
    });
    expect(recountBroadcast).toHaveBeenCalledWith(JOB);
    expect(enqueueJobStep).toHaveBeenCalled();
  });

  it("対象が 0 人（明細を消した後）なら、ジョブを変えない", async () => {
    db.jobRecipient.updateMany.mockResolvedValue({ count: 0 });
    await expect(retryFailedRecipients(form())).rejects.toThrow(to("?op_error=not_allowed_now"));
    expect(db.backgroundJob.updateMany).not.toHaveBeenCalled();
    expect(enqueueJobStep).not.toHaveBeenCalled();
  });

  it("ジョブの状態が先に変わったら、not_allowed_now で積まない", async () => {
    db.backgroundJob.updateMany.mockResolvedValue({ count: 0 });
    await expect(retryFailedRecipients(form())).rejects.toThrow(to("?op_error=not_allowed_now"));
    expect(enqueueJobStep).not.toHaveBeenCalled();
  });

  it.each(["queued", "running", "paused", "failed", "cancelled"])("%s ではできない", async (status) => {
    db.backgroundJob.findUnique.mockReset();
    db.backgroundJob.findUnique.mockResolvedValue(job(status));
    await expect(retryFailedRecipients(form())).rejects.toThrow(to("?op_error=not_allowed_now"));
    nothingWritten();
  });
});

describe("要確認の相手", () => {
  const row = { id: ROW, applicant_id: "a1", content: null };
  beforeEach(() => {
    db.backgroundJob.findUnique.mockResolvedValue(job("completed"));
    db.jobRecipient.findFirst.mockResolvedValue(row as never);
    db.jobRecipient.updateMany.mockResolvedValue({ count: 1 });
  });
  const deliver = () => resolveUnknownRecipient(form({ recipient_id: ROW, op: "mark_delivered" }));
  const resend = () => resolveUnknownRecipient(form({ recipient_id: ROW, op: "resend_unknown" }));

  it.each([
    [null, "元の本文"],
    ["差し込み後の本文", "差し込み後の本文"],
  ])("届いていた: 送らずに sent にして、履歴を残す（行の本文 %j）", async (content, expected) => {
    db.jobRecipient.findFirst.mockResolvedValue({ ...row, content } as never);
    await expect(deliver()).rejects.toThrow(to("?op_done=mark_delivered"));
    expect(db.jobRecipient.updateMany.mock.calls[0][0].data).toEqual({ status: "sent", error_code: "marked_delivered" });
    expect(db.lineMessage.createMany.mock.calls[0][0]).toMatchObject({ data: [{ applicant_id: "a1", content: expected }], skipDuplicates: true });
    expect(enqueueJobStep).not.toHaveBeenCalled();
  });

  it("一覧と同じ条件（要確認で、今も見てよい応募者）の行だけを扱う", async () => {
    db.jobRecipient.findFirst.mockResolvedValue(null);
    await expect(deliver()).rejects.toThrow(to("?op_error=not_allowed_now"));
    expect(db.jobRecipient.findFirst.mock.calls[0][0]!.where).toMatchObject({ id: ROW, job_id: JOB, status: "unknown", applicant: { AND: [] } });
    expect(db.jobRecipient.updateMany).not.toHaveBeenCalled();
  });

  it.each(["completed", "failed"])("送り直し（%s）: 未送信に戻し、ジョブを一時停止にする。送らない", async (status) => {
    db.backgroundJob.findUnique.mockResolvedValue(job(status));
    await expect(resend()).rejects.toThrow(to("?op_done=resend_unknown"));
    expect(db.backgroundJob.updateMany.mock.calls[0][0].data).toMatchObject({ status: "paused", pause_reason: "resend_ready", finished_at: null });
    expect(enqueueJobStep).not.toHaveBeenCalled();
    expect(withRateLimit).not.toHaveBeenCalled();
  });

  it("送り直し（一時停止中）: 一時停止の理由は変えず、取り消されていないかをトランザクションの中で確かめる", async () => {
    db.backgroundJob.findUnique.mockResolvedValue(job("paused"));
    await expect(resend()).rejects.toThrow(to("?op_done=resend_unknown"));
    expect(db.backgroundJob.updateMany).toHaveBeenCalledTimes(1);
    const call = db.backgroundJob.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: JOB, status: "paused" });
    expect(Object.keys(call.data)).toEqual(["pause_reason"]);
  });

  it("送り直し（一時停止中）: 読んだ後に取り消されていたら not_allowed_now で、何も残さない", async () => {
    db.backgroundJob.findUnique.mockResolvedValue(job("paused"));
    db.backgroundJob.updateMany.mockResolvedValue({ count: 0 });
    await expect(resend()).rejects.toThrow(to("?op_error=not_allowed_now"));
  });

  it.each(["queued", "running", "cancelled"])("送り直しは %s では受けない", async (status) => {
    db.backgroundJob.findUnique.mockResolvedValue(job(status));
    await expect(resend()).rejects.toThrow(to("?op_error=not_allowed_now"));
    nothingWritten();
  });

  it("行の ID の形が違えば not_allowed_now", async () => {
    await expect(resolveUnknownRecipient(form({ recipient_id: "x" }))).rejects.toThrow(to("?op_error=not_allowed_now"));
    nothingWritten();
  });
});
