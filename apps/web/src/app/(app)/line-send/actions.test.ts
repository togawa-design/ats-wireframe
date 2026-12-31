import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCurrentStaff } from "@/lib/auth";
import { createBroadcastJob } from "@/lib/jobs/create";
import { logPermissionDenied } from "@/lib/security-log";
import { startLineBroadcast } from "./actions";

vi.mock("@/lib/auth", () => ({ getCurrentStaff: vi.fn() }));
vi.mock("@/lib/jobs/create", () => ({ createBroadcastJob: vi.fn() }));
vi.mock("@/lib/security-log", () => ({ logPermissionDenied: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const KEY = "11111111-1111-4111-8111-111111111111";
const TAG = "22222222-2222-4222-8222-222222222222";
const JOB = "33333333-3333-4333-8333-333333333333";
const admin = { id: "staff-1", role: "admin" } as never;

function form(fields: Record<string, string>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

beforeEach(() => {
  vi.mocked(getCurrentStaff).mockReset();
  vi.mocked(createBroadcastJob).mockReset();
});

describe("startLineBroadcast", () => {
  it("未ログインなら断る（例外にしない）", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    expect(await startLineBroadcast(form({ text: "hi", idempotency_key: KEY }))).toEqual({ ok: false, error: "ログインが必要です" });
  });

  it("面接官は断り、権限の拒否を記録する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-2", role: "interviewer" } as never);
    const res = await startLineBroadcast(form({ text: "hi", idempotency_key: KEY }));
    expect(res.ok).toBe(false);
    expect(logPermissionDenied).toHaveBeenCalled();
    expect(createBroadcastJob).not.toHaveBeenCalled();
  });

  it("本文が空・長すぎる・タグや操作の ID の形が違うときは作らない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(admin);
    for (const fields of <Record<string, string>[]>[
      { text: "  ", idempotency_key: KEY },
      { text: "あ".repeat(2001), idempotency_key: KEY },
      { text: "hi", idempotency_key: KEY, tag_id: "x" },
      { text: "hi", idempotency_key: "x" },
    ]) {
      expect((await startLineBroadcast(form(fields))).ok).toBe(false);
    }
    expect(createBroadcastJob).not.toHaveBeenCalled();
  });

  it("ジョブを作り、ジョブの ID を返す（送信は裏で行う）", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(admin);
    vi.mocked(createBroadcastJob).mockResolvedValue({ ok: true, jobId: JOB });
    const res = await startLineBroadcast(form({ text: " {{last_name}} さん ", tag_id: TAG, idempotency_key: KEY }));
    expect(res).toEqual({ ok: true, jobId: JOB });
    expect(createBroadcastJob).toHaveBeenCalledWith(admin, { text: "{{last_name}} さん", tagId: TAG }, KEY, { confirmDuplicate: false });
  });

  it("確かめたうえでの二重の送信は confirmDuplicate で渡す", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(admin);
    vi.mocked(createBroadcastJob).mockResolvedValue({ ok: true, jobId: JOB });
    await startLineBroadcast(form({ text: "hi", idempotency_key: KEY, confirm_duplicate: "1" }));
    expect(createBroadcastJob).toHaveBeenCalledWith(admin, { text: "hi", tagId: null }, KEY, { confirmDuplicate: true });
  });

  it("終わっていない同じ一斉送信があれば、そのジョブを添えて断る", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(admin);
    vi.mocked(createBroadcastJob).mockResolvedValue({ ok: false, reason: "duplicate", jobId: JOB });
    const res = await startLineBroadcast(form({ text: "hi", idempotency_key: KEY }));
    expect(res).toMatchObject({ ok: false, duplicateJobId: JOB });
  });

  it("回数の制限・相手がいないときは理由の文を返す", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(admin);
    vi.mocked(createBroadcastJob).mockResolvedValue({ ok: false, reason: "rate_limited" });
    expect(await startLineBroadcast(form({ text: "hi", idempotency_key: KEY }))).toMatchObject({ ok: false, error: expect.stringContaining("1 分") });
    vi.mocked(createBroadcastJob).mockResolvedValue({ ok: false, reason: "no_recipients" });
    expect(await startLineBroadcast(form({ text: "hi", idempotency_key: KEY }))).toMatchObject({ ok: false, error: expect.stringContaining("送れる相手がいません") });
  });
});
