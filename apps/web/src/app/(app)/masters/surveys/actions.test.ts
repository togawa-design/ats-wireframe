import { describe, expect, it, vi, beforeEach } from "vitest";
import { mockDeep, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { createSurveyJob } from "@/lib/jobs/create";
import { logPermissionDenied } from "@/lib/security-log";
import {
  createSurvey,
  deleteSurvey,
  publishSurvey,
  unpublishSurvey,
  startSurveySend,
  startSurveyRemind,
} from "./actions";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/auth", () => ({
  getCurrentStaff: vi.fn(),
}));
vi.mock("@/lib/jobs/create", () => ({ createSurveyJob: vi.fn() }));
vi.mock("@/lib/line/client", () => ({
  describeLineSendError: vi.fn((e: unknown) => (e instanceof Error ? e.message : "LINE送信に失敗しました")),
}));
vi.mock("@/lib/audit-log", () => ({
  recordAuditLog: vi.fn(),
}));
vi.mock("@/lib/rate-limit", async () => (await import("@/lib/rate-limit.mock")).rateLimitMock());
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/security-log", () => ({ logSecurityEvent: vi.fn(), logPermissionDenied: vi.fn() }));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;
const mockStaff = { id: "staff-1", role: "admin" } as never;

function questionForm(fields: Record<string, string>) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return form;
}

beforeEach(() => {
  vi.clearAllMocks();
  // トランザクションは、同じ偽の prisma で中の処理を呼ぶ
  prismaMock.$transaction.mockImplementation(((fn: (tx: unknown) => unknown) => fn(prismaMock)) as never);
  vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
  process.env.NEXT_PUBLIC_SURVEY_LIFF_ID = "liff-123";
});

describe("createSurvey", () => {
  it("タイトルが無ければエラーになる", async () => {
    const result = await createSurvey(
      questionForm({ title: "", question_count: "1", question_type_0: "text", question_label_0: "質問1" })
    );
    expect(result).toEqual({ ok: false, error: "タイトルを入力してください" });
  });

  it("質問が0件だとエラーになる", async () => {
    const result = await createSurvey(questionForm({ title: "満足度調査", question_count: "0" }));
    expect(result).toEqual({ ok: false, error: "質問を1つ以上追加してください" });
  });

  it("選択式の質問で選択肢が1つ以下だとエラーになる", async () => {
    const result = await createSurvey(
      questionForm({
        title: "満足度調査",
        question_count: "1",
        question_type_0: "single_choice",
        question_label_0: "満足度は?",
        question_options_0: "満足",
      })
    );
    expect(result).toEqual({ ok: false, error: "質問1の選択肢を2つ以上入力してください" });
  });

  it("正しい入力で作成できる", async () => {
    const result = await createSurvey(
      questionForm({
        title: "満足度調査",
        description: "説明文",
        question_count: "2",
        question_type_0: "text",
        question_label_0: "感想を教えてください",
        question_type_1: "single_choice",
        question_label_1: "満足度は?",
        question_options_1: "満足\n不満",
      })
    );
    expect(result).toEqual({ ok: true });
    expect(prismaMock.survey.create).toHaveBeenCalledWith({
      data: {
        title: "満足度調査",
        description: "説明文",
        questions: [
          { id: "q1", type: "text", label: "感想を教えてください" },
          { id: "q2", type: "single_choice", label: "満足度は?", options: ["満足", "不満"] },
        ],
        status: "draft",
      },
    });
  });
});

describe("deleteSurvey", () => {
  it("削除する", async () => {
    prismaMock.backgroundJob.findFirst.mockResolvedValue(null);
    await deleteSurvey("survey-1");
    expect(prismaMock.survey.delete).toHaveBeenCalledWith({ where: { id: "survey-1" } });
  });

  it("送信・リマインドのジョブが動いている間は削除しない", async () => {
    prismaMock.backgroundJob.findFirst.mockResolvedValue({ id: "job-1" } as never);
    await deleteSurvey("survey-1");
    expect(prismaMock.survey.delete).not.toHaveBeenCalled();
    // ジョブの作成と同じロックを取ってから確かめる
    expect(prismaMock.$executeRaw).toHaveBeenCalled();
    expect(prismaMock.backgroundJob.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { type: { in: ["survey_send", "survey_remind"] }, target_id: "survey-1", status: { in: ["queued", "running", "paused"] } },
      })
    );
  });
});

describe("publishSurvey", () => {
  it("公開状態にする", async () => {
    const result = await publishSurvey("survey-1");
    expect(result).toEqual({ ok: true });
    expect(prismaMock.survey.update).toHaveBeenCalledWith({
      where: { id: "survey-1" },
      data: { status: "published" },
    });
  });
});

describe("unpublishSurvey", () => {
  it("送信済みの相手がいる場合は下書きに戻せない", async () => {
    prismaMock.backgroundJob.findFirst.mockResolvedValue(null);
    prismaMock.surveyRecipient.count.mockResolvedValue(3);
    const result = await unpublishSurvey("survey-1");
    expect(result).toEqual({ ok: false, error: "送信済みのため下書きには戻せません" });
    expect(prismaMock.survey.update).not.toHaveBeenCalled();
  });

  it("送信のジョブが動いている間は下書きに戻せない", async () => {
    prismaMock.surveyRecipient.count.mockResolvedValue(0);
    prismaMock.backgroundJob.findFirst.mockResolvedValue({ id: "job-1" } as never);
    const result = await unpublishSurvey("survey-1");
    expect(result).toEqual({ ok: false, error: "送信・リマインドのジョブが終わっていないため、下書きには戻せません" });
    expect(prismaMock.survey.update).not.toHaveBeenCalled();
  });

  it("送信済みの相手がいなければ下書きに戻せる", async () => {
    prismaMock.surveyRecipient.count.mockResolvedValue(0);
    prismaMock.backgroundJob.findFirst.mockResolvedValue(null);
    const result = await unpublishSurvey("survey-1");
    expect(result).toEqual({ ok: true });
    expect(prismaMock.survey.update).toHaveBeenCalledWith({
      where: { id: "survey-1" },
      data: { status: "draft" },
    });
  });
});

const SURVEY_ID = "11111111-1111-4111-8111-111111111111";
const TAG_ID = "22222222-2222-4222-8222-222222222222";
const KEY = "33333333-3333-4333-8333-333333333333";

function startForm(fields: Record<string, string> = {}) {
  return questionForm({ idempotency_key: KEY, ...fields });
}

describe("startSurveySend / startSurveyRemind（ジョブを作るだけで、ここでは送らない）", () => {
  beforeEach(() => {
    prismaMock.survey.findUnique.mockResolvedValue({ title: "満足度調査", status: "published" } as never);
    vi.mocked(createSurveyJob).mockResolvedValue({ ok: true, jobId: "job-1" });
  });

  it("送信は、作成時のタイトルと LIFF のリンクで本文を作り、タグと操作の ID を渡す", async () => {
    const result = await startSurveySend(SURVEY_ID, startForm({ tag_id: TAG_ID }));
    expect(result).toEqual({ ok: true, jobId: "job-1" });
    expect(createSurveyJob).toHaveBeenCalledWith(
      mockStaff,
      "survey_send",
      {
        surveyId: SURVEY_ID,
        text: `アンケート「満足度調査」にご協力ください。\nhttps://liff.line.me/liff-123?surveyId=${SURVEY_ID}`,
        tagId: TAG_ID,
      },
      KEY
    );
  });

  it("リマインドは【リマインド】の本文で、タグは使わない", async () => {
    const result = await startSurveyRemind(SURVEY_ID, startForm({ tag_id: TAG_ID }));
    expect(result).toEqual({ ok: true, jobId: "job-1" });
    expect(createSurveyJob).toHaveBeenCalledWith(
      mockStaff,
      "survey_remind",
      {
        surveyId: SURVEY_ID,
        text: `【リマインド】アンケート「満足度調査」にまだご回答いただいていません。\nhttps://liff.line.me/liff-123?surveyId=${SURVEY_ID}`,
        tagId: null,
      },
      KEY
    );
  });

  it("LINE を送れない権限なら、記録してジョブを作らない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-2", role: "interviewer" } as never);
    const result = await startSurveySend(SURVEY_ID, startForm());
    expect(result).toEqual({ ok: false, error: "LINE を送信する権限がありません" });
    expect(logPermissionDenied).toHaveBeenCalled();
    expect(createSurveyJob).not.toHaveBeenCalled();
  });

  it("アンケートが無ければエラー", async () => {
    prismaMock.survey.findUnique.mockResolvedValue(null);
    expect(await startSurveySend(SURVEY_ID, startForm())).toEqual({ ok: false, error: "アンケートが見つかりません" });
    expect(createSurveyJob).not.toHaveBeenCalled();
  });

  it("下書きは送信もリマインドもしない", async () => {
    prismaMock.survey.findUnique.mockResolvedValue({ title: "t", status: "draft" } as never);
    expect(await startSurveySend(SURVEY_ID, startForm())).toEqual({ ok: false, error: "公開してから送信してください" });
    expect(await startSurveyRemind(SURVEY_ID, startForm())).toEqual({ ok: false, error: "公開中のアンケートだけリマインドできます" });
    expect(createSurveyJob).not.toHaveBeenCalled();
  });

  it("LIFF ID が未設定ならエラー", async () => {
    delete process.env.NEXT_PUBLIC_SURVEY_LIFF_ID;
    const result = await startSurveySend(SURVEY_ID, startForm());
    expect(result).toEqual({ ok: false, error: "NEXT_PUBLIC_SURVEY_LIFF_ID が設定されていません" });
    expect(createSurveyJob).not.toHaveBeenCalled();
  });

  it("操作の ID・タグ・アンケートの ID の形が違えば作らない", async () => {
    expect((await startSurveySend(SURVEY_ID, questionForm({}))).ok).toBe(false);
    expect((await startSurveySend(SURVEY_ID, startForm({ tag_id: "x" }))).ok).toBe(false);
    expect((await startSurveySend("not-a-uuid", startForm())).ok).toBe(false);
    expect(createSurveyJob).not.toHaveBeenCalled();
  });

  it("同じアンケートの送信が動いていたら、そのジョブを返す", async () => {
    vi.mocked(createSurveyJob).mockResolvedValue({ ok: false, reason: "running", jobId: "job-9" });
    prismaMock.backgroundJob.findUnique.mockResolvedValue({ type: "survey_send", created_by: "staff-1" } as never);
    const result = await startSurveySend(SURVEY_ID, startForm());
    expect(result).toEqual({ ok: false, error: "このアンケートの送信が、まだ終わっていません", runningJobId: "job-9" });
  });

  it("動いているのが見られないジョブ（範囲の限られた人から見た、ほかの担当者のジョブ）なら、ID を返さない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-3", role: "recruiter", position_type_access: "sogo" } as never);
    vi.mocked(createSurveyJob).mockResolvedValue({ ok: false, reason: "running", jobId: "job-9" });
    prismaMock.backgroundJob.findUnique.mockResolvedValue({ type: "survey_send", created_by: "staff-1" } as never);
    const result = await startSurveySend(SURVEY_ID, startForm());
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty("runningJobId");
  });

  it("送れる相手がいない・回数の制限は、その旨を返す", async () => {
    vi.mocked(createSurveyJob).mockResolvedValue({ ok: false, reason: "no_recipients" });
    const none = await startSurveyRemind(SURVEY_ID, startForm());
    expect(none.ok).toBe(false);
    expect(!none.ok && none.error).toContain("リマインドできる相手がいません");
    vi.mocked(createSurveyJob).mockResolvedValue({ ok: false, reason: "rate_limited" });
    const limited = await startSurveySend(SURVEY_ID, startForm());
    expect(limited).toEqual({ ok: false, error: "短い間に続けて送信しています" });
  });
});
