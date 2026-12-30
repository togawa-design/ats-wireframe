import { describe, expect, it, vi, beforeEach } from "vitest";
import { mockDeep, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { sendTextMessage } from "@/lib/line/client";
import { recordAuditLog } from "@/lib/audit-log";
import { logSecurityEvent } from "@/lib/security-log";
import {
  createSurvey,
  deleteSurvey,
  publishSurvey,
  unpublishSurvey,
  sendSurvey,
  remindSurvey,
} from "./actions";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/auth", () => ({
  getCurrentStaff: vi.fn(),
}));
vi.mock("@/lib/line/client", () => ({
  sendTextMessage: vi.fn(),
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
    await deleteSurvey("survey-1");
    expect(prismaMock.survey.delete).toHaveBeenCalledWith({ where: { id: "survey-1" } });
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
    prismaMock.surveyRecipient.count.mockResolvedValue(3);
    const result = await unpublishSurvey("survey-1");
    expect(result).toEqual({ ok: false, error: "送信済みのため下書きには戻せません" });
    expect(prismaMock.survey.update).not.toHaveBeenCalled();
  });

  it("送信済みの相手がいなければ下書きに戻せる", async () => {
    prismaMock.surveyRecipient.count.mockResolvedValue(0);
    const result = await unpublishSurvey("survey-1");
    expect(result).toEqual({ ok: true });
    expect(prismaMock.survey.update).toHaveBeenCalledWith({
      where: { id: "survey-1" },
      data: { status: "draft" },
    });
  });
});

describe("sendSurvey", () => {
  it("アンケートが見つからなければエラー", async () => {
    prismaMock.survey.findUnique.mockResolvedValue(null);
    const result = await sendSurvey("survey-1", new FormData());
    expect(result).toEqual({ ok: false, error: "アンケートが見つかりません" });
  });

  it("下書きの場合はエラー", async () => {
    prismaMock.survey.findUnique.mockResolvedValue({ status: "draft" } as never);
    const result = await sendSurvey("survey-1", new FormData());
    expect(result).toEqual({ ok: false, error: "公開してから送信してください" });
  });

  it("LIFF IDが未設定の場合はエラー", async () => {
    delete process.env.NEXT_PUBLIC_SURVEY_LIFF_ID;
    prismaMock.survey.findUnique.mockResolvedValue({ status: "published", title: "t" } as never);
    const result = await sendSurvey("survey-1", new FormData());
    expect(result).toEqual({ ok: false, error: "NEXT_PUBLIC_SURVEY_LIFF_ID が設定されていません" });
  });

  it("未送信の対象者に送信し、SurveyRecipientを作成する", async () => {
    prismaMock.survey.findUnique.mockResolvedValue({
      id: "survey-1",
      status: "published",
      title: "満足度調査",
    } as never);
    prismaMock.applicant.findMany.mockResolvedValue([
      { id: "applicant-1", line_user_id: "U1" },
      { id: "applicant-2", line_user_id: "U2" },
    ] as never);
    prismaMock.surveyRecipient.createManyAndReturn.mockResolvedValue([
      { applicant_id: "applicant-1" },
      { applicant_id: "applicant-2" },
    ] as never);
    vi.mocked(sendTextMessage).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("fail"));

    const result = await sendSurvey("survey-1", new FormData());

    expect(prismaMock.applicant.findMany).toHaveBeenCalledWith({
      where: {
        hire_type: "new_grad",
        line_user_id: { not: null },
        survey_recipients: { none: { survey_id: "survey-1" } },
        AND: [{ AND: [] }],
      },
      select: { id: true, line_user_id: true },
    });
    expect(sendTextMessage).toHaveBeenCalledTimes(2);
    // 送る前に全員を確保し、送れなかった相手だけ外す
    expect(prismaMock.surveyRecipient.createManyAndReturn).toHaveBeenCalledWith({
      data: [
        { survey_id: "survey-1", applicant_id: "applicant-1" },
        { survey_id: "survey-1", applicant_id: "applicant-2" },
      ],
      skipDuplicates: true,
      select: { applicant_id: true },
    });
    expect(prismaMock.surveyRecipient.createManyAndReturn.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(sendTextMessage).mock.invocationCallOrder[0]
    );
    expect(prismaMock.surveyRecipient.deleteMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.surveyRecipient.deleteMany).toHaveBeenCalledWith({
      where: { survey_id: "survey-1", applicant_id: "applicant-2" },
    });
    expect(recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ staffId: "staff-1", action: "line_send", targetId: "survey-1" })
    );
    expect(result).toEqual({ ok: true, successCount: 1, failureCount: 1, total: 2 });
  });
});

describe("remindSurvey", () => {
  it("未回答者だけにリマインドを送る", async () => {
    prismaMock.survey.findUnique.mockResolvedValue({ id: "survey-1", title: "満足度調査", status: "published" } as never);
    prismaMock.surveyRecipient.findMany.mockResolvedValue([
      { id: "rec-1", applicant: { id: "applicant-1", line_user_id: "U1" } },
    ] as never);
    prismaMock.surveyRecipient.updateManyAndReturn.mockResolvedValue([{ id: "rec-1" }] as never);

    const result = await remindSurvey("survey-1");

    expect(prismaMock.surveyRecipient.findMany).toHaveBeenCalledWith({
      where: {
        survey_id: "survey-1",
        applicant: {
          hire_type: "new_grad",
          line_user_id: { not: null },
          survey_responses: { none: { survey_id: "survey-1" } },
          AND: [{ AND: [] }],
        },
      },
      include: { applicant: { select: { id: true, line_user_id: true } } },
    });
    expect(sendTextMessage).toHaveBeenCalledWith("U1", expect.stringContaining("リマインド"));
    // 送る前に reminded_at を書いて確保し、送った後は書き直さない
    expect(prismaMock.surveyRecipient.updateManyAndReturn.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(sendTextMessage).mock.invocationCallOrder[0]
    );
    expect(prismaMock.surveyRecipient.update).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: true, successCount: 1, failureCount: 0, total: 1 });
    // リマインドも、送る前に監査ログ（line_send）を書く
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: "staff-1",
      action: "line_send",
      targetType: "Survey",
      targetId: "survey-1",
      afterValue: { kind: "remind", recipient_count: 1 },
    });
  });

  it("公開中でないアンケートはリマインドしない（送らず、記録もしない）", async () => {
    prismaMock.survey.findUnique.mockResolvedValue({ id: "survey-1", title: "t", status: "draft" } as never);

    const result = await remindSurvey("survey-1");

    expect(result).toEqual({ ok: false, error: "公開中のアンケートだけリマインドできます" });
    expect(sendTextMessage).not.toHaveBeenCalled();
  });

  it("回数の制限にかかったら、送らずにその旨を返す", async () => {
    const { withRateLimit } = await import("@/lib/rate-limit");
    vi.mocked(withRateLimit).mockResolvedValueOnce({ ok: false });
    prismaMock.survey.findUnique.mockResolvedValue({ id: "survey-1", title: "t", status: "published" } as never);
    prismaMock.surveyRecipient.findMany.mockResolvedValue([{ id: "rec-1", applicant: { id: "a1", line_user_id: "U1" } }] as never);

    const result = await remindSurvey("survey-1");

    expect(result).toEqual({ ok: false, error: "短い間に続けて送信しています" });
    expect(sendTextMessage).not.toHaveBeenCalled();
  });
});

describe("アンケートの送信・リマインドの送信先の絞り込み", () => {
  const restricted = { id: "staff-1", role: "recruiter", position_type_access: "gino" } as never;
  const condition = { AND: [{ OR: [{ position_type: "gino" }, { position_type: null }] }] };

  beforeEach(() => {
    vi.mocked(getCurrentStaff).mockResolvedValue(restricted);
    prismaMock.survey.findUnique.mockResolvedValue({ id: "survey-1", status: "published", title: "t" } as never);
  });

  it("送信は、見てよい応募者だけ", async () => {
    prismaMock.applicant.findMany.mockResolvedValue([]);
    prismaMock.surveyRecipient.createManyAndReturn.mockResolvedValue([]);
    await sendSurvey("survey-1", new FormData());
    expect(prismaMock.applicant.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ AND: [condition] }) })
    );
  });

  it("リマインドは、見てよい未回答者だけ", async () => {
    prismaMock.surveyRecipient.findMany.mockResolvedValue([]);
    prismaMock.surveyRecipient.updateManyAndReturn.mockResolvedValue([]);
    await remindSurvey("survey-1");
    expect(prismaMock.surveyRecipient.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          survey_id: "survey-1",
          applicant: {
            hire_type: "new_grad",
            line_user_id: { not: null },
            survey_responses: { none: { survey_id: "survey-1" } },
            AND: [condition],
          },
        },
      })
    );
  });
});

describe("アンケートの送信の回数の制限と、記録の順", () => {
  const published = { id: "survey-1", title: "t", status: "published" } as never;

  it("送信は、制限にかかったら送らず、送信先も作らない", async () => {
    const { withRateLimit } = await import("@/lib/rate-limit");
    vi.clearAllMocks();
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    vi.mocked(withRateLimit).mockResolvedValueOnce({ ok: false });
    prismaMock.survey.findUnique.mockResolvedValue(published);
    prismaMock.applicant.findMany.mockResolvedValue([{ id: "a1", line_user_id: "U1" }] as never);

    const result = await sendSurvey("survey-1", new FormData());

    expect(result).toEqual({ ok: false, error: "短い間に続けて送信しています" });
    expect(sendTextMessage).not.toHaveBeenCalled();
    expect(prismaMock.surveyRecipient.createManyAndReturn).not.toHaveBeenCalled();
  });

  it("送信の監査ログは、送る前に kind=send と件数を書く", async () => {
    vi.clearAllMocks();
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.survey.findUnique.mockResolvedValue(published);
    prismaMock.applicant.findMany.mockResolvedValue([{ id: "a1", line_user_id: "U1" }] as never);
    prismaMock.surveyRecipient.createManyAndReturn.mockResolvedValue([{ applicant_id: "a1" }] as never);

    await sendSurvey("survey-1", new FormData());

    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: "staff-1",
      action: "line_send",
      targetType: "Survey",
      targetId: "survey-1",
      afterValue: { kind: "send", recipient_count: 1 },
    });
    expect(vi.mocked(recordAuditLog).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(sendTextMessage).mock.invocationCallOrder[0]
    );
  });

  it("終了・下書きのアンケートは、リマインドで送信先も読まない", async () => {
    for (const status of ["draft", "closed"]) {
      vi.clearAllMocks();
      vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
      prismaMock.survey.findUnique.mockResolvedValue({ id: "survey-1", status } as never);
      expect((await remindSurvey("survey-1")).ok).toBe(false);
      expect(prismaMock.surveyRecipient.findMany).not.toHaveBeenCalled();
    }
  });
});

describe("送信先の確保と、リマインドの間隔", () => {
  const published = { id: "survey-1", title: "t", status: "published" } as never;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.survey.findUnique.mockResolvedValue(published);
  });

  it("送信は、確保できた相手にだけ送り、件数も確保できた数にする", async () => {
    prismaMock.applicant.findMany.mockResolvedValue([
      { id: "a1", line_user_id: "U1" },
      { id: "a2", line_user_id: "U2" },
    ] as never);
    prismaMock.surveyRecipient.createManyAndReturn.mockResolvedValue([{ applicant_id: "a2" }] as never);

    const result = await sendSurvey("survey-1", new FormData());

    expect(result).toEqual({ ok: true, successCount: 1, failureCount: 0, total: 1 });
    expect(vi.mocked(sendTextMessage).mock.calls.map((c) => c[0])).toEqual(["U2"]);
    expect(recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ afterValue: { kind: "send", recipient_count: 1 } })
    );
  });

  it("リマインドは、1 時間より前か未実施の相手だけを確保する（ちょうど 1 時間前は対象外）", async () => {
    const now = new Date("2026-12-30T03:00:00Z").getTime();
    vi.spyOn(Date, "now").mockReturnValue(now);
    prismaMock.surveyRecipient.findMany.mockResolvedValue([
      { id: "r1", applicant: { id: "a1", line_user_id: "U1" } },
      { id: "r2", applicant: { id: "a2", line_user_id: "U2" } },
    ] as never);
    prismaMock.surveyRecipient.updateManyAndReturn.mockResolvedValue([{ id: "r2" }] as never);

    const result = await remindSurvey("survey-1");

    expect(prismaMock.surveyRecipient.updateManyAndReturn).toHaveBeenCalledWith({
      where: {
        id: { in: ["r1", "r2"] },
        // 案内（確保）から 1 時間たっていない相手も除く
        sent_at: { lt: new Date(now - 60 * 60_000) },
        OR: [{ reminded_at: null }, { reminded_at: { lt: new Date(now - 60 * 60_000) } }],
      },
      data: { reminded_at: expect.any(Date) },
      select: { id: true },
    });
    expect(vi.mocked(sendTextMessage).mock.calls.map((c) => c[0])).toEqual(["U2"]);
    expect(result).toEqual({ ok: true, successCount: 1, failureCount: 0, total: 1 });
    vi.mocked(Date.now).mockRestore();
  });

  it.each([
    ["送信", "send", "送信できる相手がいません"],
    ["リマインド", "remind", "リマインドできる相手がいません"],
  ])("%sで確保できた相手が 0 件なら、送らず・記録せず（回数を使わず）理由を返す", async (_, kind, message) => {
    prismaMock.applicant.findMany.mockResolvedValue([{ id: "a1", line_user_id: "U1" }] as never);
    prismaMock.surveyRecipient.createManyAndReturn.mockResolvedValue([] as never);
    prismaMock.surveyRecipient.findMany.mockResolvedValue([
      { id: "r1", reminded_at: null, applicant: { id: "a1", line_user_id: "U1" } },
    ] as never);
    prismaMock.surveyRecipient.updateManyAndReturn.mockResolvedValue([] as never);

    const result = kind === "send" ? await sendSurvey("survey-1", new FormData()) : await remindSurvey("survey-1");

    expect(result).toEqual({ ok: false, error: expect.stringContaining(message) });
    expect(sendTextMessage).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
    expect(logSecurityEvent).not.toHaveBeenCalled();
  });

  it("リマインドを送れなかった相手は reminded_at を元に戻す（すぐ再実行できる）。送れた相手は戻さない", async () => {
    const earlier = new Date("2026-12-29T00:00:00Z");
    prismaMock.surveyRecipient.findMany.mockResolvedValue([
      { id: "r1", reminded_at: earlier, applicant: { id: "a1", line_user_id: "U1" } },
      { id: "r2", reminded_at: null, applicant: { id: "a2", line_user_id: "U2" } },
    ] as never);
    prismaMock.surveyRecipient.updateManyAndReturn.mockResolvedValue([{ id: "r1" }, { id: "r2" }] as never);
    vi.mocked(sendTextMessage).mockReset();
    vi.mocked(sendTextMessage).mockRejectedValueOnce(new Error("x")).mockRejectedValueOnce(new Error("y"));

    const result = await remindSurvey("survey-1");

    expect(result).toEqual({ ok: true, successCount: 0, failureCount: 2, total: 2 });
    const claimedAt = prismaMock.surveyRecipient.updateManyAndReturn.mock.calls[0][0].data.reminded_at;
    expect(prismaMock.surveyRecipient.updateMany).toHaveBeenCalledWith({
      where: { id: "r1", reminded_at: claimedAt },
      data: { reminded_at: earlier },
    });
    expect(prismaMock.surveyRecipient.updateMany).toHaveBeenCalledWith({
      where: { id: "r2", reminded_at: claimedAt },
      data: { reminded_at: null },
    });

    vi.mocked(sendTextMessage).mockReset();
    vi.mocked(sendTextMessage).mockResolvedValue(undefined);
    prismaMock.surveyRecipient.updateMany.mockClear();
    await remindSurvey("survey-1");
    expect(prismaMock.surveyRecipient.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["送信", "send"],
    ["リマインド", "remind"],
  ])("%sを終えたら line.sent を出し、失敗があれば WARNING と partial_failure にする", async (_, kind) => {
    prismaMock.applicant.findMany.mockResolvedValue([
      { id: "a1", line_user_id: "U1" },
      { id: "a2", line_user_id: "U2" },
    ] as never);
    prismaMock.surveyRecipient.createManyAndReturn.mockResolvedValue([{ applicant_id: "a1" }, { applicant_id: "a2" }] as never);
    prismaMock.surveyRecipient.findMany.mockResolvedValue([
      { id: "r1", applicant: { id: "a1", line_user_id: "U1" } },
      { id: "r2", applicant: { id: "a2", line_user_id: "U2" } },
    ] as never);
    prismaMock.surveyRecipient.updateManyAndReturn.mockResolvedValue([{ id: "r1" }, { id: "r2" }] as never);
    const run = () => (kind === "send" ? sendSurvey("survey-1", new FormData()) : remindSurvey("survey-1"));

    vi.mocked(sendTextMessage).mockResolvedValue(undefined);
    await run();
    expect(logSecurityEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: "line.sent",
        result: "success",
        severity: "INFO",
        reason: undefined,
        message: expect.stringContaining("成功 2 件・失敗 0 件"),
        succeeded: 2,
        failed: 0,
        targetType: "Survey",
        targetId: "survey-1",
      })
    );

    vi.mocked(sendTextMessage).mockReset();
    vi.mocked(sendTextMessage).mockRejectedValueOnce(new Error("U1 に送れません")).mockResolvedValue(undefined);
    await run();
    expect(logSecurityEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        result: "failure",
        severity: "WARNING",
        reason: "partial_failure",
        message: expect.stringContaining("成功 1 件・失敗 1 件"),
        succeeded: 1,
        failed: 1,
      })
    );
    // 相手の LINE の ID やエラーの中身は出さない
    expect(JSON.stringify(vi.mocked(logSecurityEvent).mock.calls)).not.toContain("U1");
  });

  it("制限にかかったら、終わりのログは出さない", async () => {
    const { withRateLimit } = await import("@/lib/rate-limit");
    vi.mocked(withRateLimit).mockResolvedValueOnce({ ok: false });
    prismaMock.applicant.findMany.mockResolvedValue([]);

    await sendSurvey("survey-1", new FormData());

    expect(logSecurityEvent).not.toHaveBeenCalled();
  });
});
