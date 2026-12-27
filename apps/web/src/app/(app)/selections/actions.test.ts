import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { logPermissionDenied } from "@/lib/security-log";
import { APPLICANT_ACCESS_DENIED } from "@/lib/applicant-access";
import { recordAuditLog } from "@/lib/audit-log";
import { advanceStage, moveToStage, setResult, bulkSetResult } from "./actions";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/auth", () => ({
  getCurrentStaff: vi.fn(),
}));
vi.mock("@/lib/audit-log", () => ({
  recordAuditLog: vi.fn(),
}));
vi.mock("@/lib/security-log", () => ({
  logPermissionDenied: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;
const SELECTION_ID = "22222222-2222-4222-8222-222222222221";
const SELECTION_ID_2 = "22222222-2222-4222-8222-222222222222";
const STAFF_ID = "44444444-4444-4444-8444-444444444441";
const STAFF_ID_2 = "44444444-4444-4444-8444-444444444442";
const mockStaff = { id: STAFF_ID, name: "テスト太郎", role: "admin" } as never;

const stages = [
  { id: "stage-1", stage_type: "entry" },
  { id: "stage-2", stage_type: "screening" },
  { id: "stage-3", stage_type: "offer" },
];

beforeEach(() => {
  vi.resetAllMocks();
  mockReset(prismaMock);
  // 既定は「見てよい応募者の選考」。件数は問い合わせた id の数と同じにする
  prismaMock.selection.count.mockImplementation(((args: { where: { id: { in: string[] } } }) =>
    Promise.resolve(args.where.id.in.length)) as never);
});

describe("advanceStage", () => {
  it("未ログインなら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    await expect(advanceStage(SELECTION_ID)).rejects.toThrow("ログインが必要です");
  });

  it("面接官ロールでは権限エラーになる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID_2, role: "interviewer" } as never);
    await expect(advanceStage(SELECTION_ID)).rejects.toThrow("この操作を行う権限がありません");
    expect(prismaMock.selection.update).not.toHaveBeenCalled();
  });

  it("次のステージがあれば更新と履歴作成を行う", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.selection.findUniqueOrThrow.mockResolvedValue({
      id: SELECTION_ID,
      current_stage_id: "stage-1",
      flow: { stages },
    } as never);

    await advanceStage(SELECTION_ID);

    expect(prismaMock.selection.update).toHaveBeenCalledWith({
      where: { id: SELECTION_ID },
      data: { current_stage_id: "stage-2" },
    });
    expect(prismaMock.selectionHistory.create).toHaveBeenCalledWith({
      data: {
        selection_id: SELECTION_ID,
        from_stage_id: "stage-1",
        to_stage_id: "stage-2",
        changed_by: STAFF_ID,
      },
    });
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      action: "status_change",
      targetType: "Selection",
      targetId: SELECTION_ID,
      beforeValue: { stage_id: "stage-1" },
      afterValue: { stage_id: "stage-2" },
    });
  });

  it("進んだ先がofferステージなら監査ログのactionをofferにする", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.selection.findUniqueOrThrow.mockResolvedValue({
      id: SELECTION_ID,
      current_stage_id: "stage-2",
      flow: { stages },
    } as never);

    await advanceStage(SELECTION_ID);

    expect(recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: "offer" })
    );
  });

  it("最終ステージの場合は例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.selection.findUniqueOrThrow.mockResolvedValue({
      id: SELECTION_ID,
      current_stage_id: "stage-3",
      flow: { stages },
    } as never);

    await expect(advanceStage(SELECTION_ID)).rejects.toThrow("既に最終ステージです");
    expect(prismaMock.selection.update).not.toHaveBeenCalled();
  });
});

describe("moveToStage", () => {
  it("未ログインなら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    await expect(moveToStage(SELECTION_ID, "stage-3")).rejects.toThrow("ログインが必要です");
  });

  it("面接官ロールでは権限エラーになる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID_2, role: "interviewer" } as never);
    await expect(moveToStage(SELECTION_ID, "stage-3")).rejects.toThrow(
      "この操作を行う権限がありません"
    );
  });

  it("任意のステージへ移動し履歴を作成する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.selection.findUniqueOrThrow.mockResolvedValue({
      id: SELECTION_ID,
      current_stage_id: "stage-1",
    } as never);
    prismaMock.selectionStage.findFirst.mockResolvedValue({
      id: "stage-3",
      stage_type: "offer",
    } as never);

    await moveToStage(SELECTION_ID, "stage-3");

    expect(prismaMock.selection.update).toHaveBeenCalledWith({
      where: { id: SELECTION_ID },
      data: { current_stage_id: "stage-3" },
    });
    expect(prismaMock.selectionHistory.create).toHaveBeenCalledWith({
      data: {
        selection_id: SELECTION_ID,
        from_stage_id: "stage-1",
        to_stage_id: "stage-3",
        changed_by: STAFF_ID,
        note: null,
      },
    });
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      action: "offer",
      targetType: "Selection",
      targetId: SELECTION_ID,
      beforeValue: { stage_id: "stage-1" },
      afterValue: { stage_id: "stage-3" },
    });
  });

  it("スキップ理由(note)が渡されれば履歴と監査ログの両方に記録する(FR096)", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.selection.findUniqueOrThrow.mockResolvedValue({
      id: SELECTION_ID,
      current_stage_id: "stage-1",
    } as never);
    prismaMock.selectionStage.findFirst.mockResolvedValue({
      id: "stage-3",
      stage_type: "screening",
    } as never);

    await moveToStage(SELECTION_ID, "stage-3", "本人都合により一次面接を省略");

    expect(prismaMock.selectionHistory.create).toHaveBeenCalledWith({
      data: {
        selection_id: SELECTION_ID,
        from_stage_id: "stage-1",
        to_stage_id: "stage-3",
        changed_by: STAFF_ID,
        note: "本人都合により一次面接を省略",
      },
    });
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      action: "status_change",
      targetType: "Selection",
      targetId: SELECTION_ID,
      beforeValue: { stage_id: "stage-1" },
      afterValue: { stage_id: "stage-3", note: "本人都合により一次面接を省略" },
    });
  });

  it("移動先がacceptanceステージなら監査ログのactionをacceptanceにする", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.selection.findUniqueOrThrow.mockResolvedValue({
      id: SELECTION_ID,
      current_stage_id: "stage-1",
    } as never);
    prismaMock.selectionStage.findFirst.mockResolvedValue({
      id: "stage-4",
      stage_type: "acceptance",
    } as never);

    await moveToStage(SELECTION_ID, "stage-4");

    expect(recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: "acceptance" })
    );
  });

  it("移動先が現在のステージと同じなら何もしない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.selection.findUniqueOrThrow.mockResolvedValue({
      id: SELECTION_ID,
      current_stage_id: "stage-2",
    } as never);

    await moveToStage(SELECTION_ID, "stage-2");

    expect(prismaMock.selection.update).not.toHaveBeenCalled();
    expect(prismaMock.selectionHistory.create).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
  });
});

describe("setResult", () => {
  it("未ログインなら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    await expect(setResult(SELECTION_ID, "passed")).rejects.toThrow("ログインが必要です");
  });

  it("ログイン済みなら結果を更新し、監査ログに記録する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.selection.update.mockResolvedValue({ result: "passed" } as never);

    await setResult(SELECTION_ID, "passed");

    expect(prismaMock.selection.update).toHaveBeenCalledWith({
      where: { id: SELECTION_ID },
      data: { result: "passed" },
    });
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      action: "status_change",
      targetType: "Selection",
      targetId: SELECTION_ID,
      afterValue: { result: "passed" },
    });
  });
});

describe("bulkSetResult", () => {
  it("未ログインなら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    await expect(bulkSetResult([SELECTION_ID], "passed")).rejects.toThrow(
      "ログインが必要です"
    );
  });

  it("面接官ロールでは権限エラーになる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: STAFF_ID_2, role: "interviewer" } as never);
    await expect(bulkSetResult([SELECTION_ID], "passed")).rejects.toThrow(
      "この操作を行う権限がありません"
    );
    expect(prismaMock.selection.updateMany).not.toHaveBeenCalled();
  });

  it("対象が空なら例外を投げる", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    await expect(bulkSetResult([], "passed")).rejects.toThrow("対象を選択してください");
    expect(prismaMock.selection.updateMany).not.toHaveBeenCalled();
  });

  it("複数の選考結果をまとめて更新し、それぞれ監査ログに記録する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);

    await bulkSetResult([SELECTION_ID, SELECTION_ID_2], "failed");

    expect(prismaMock.selection.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [SELECTION_ID, SELECTION_ID_2] } },
      data: { result: "failed" },
    });
    expect(recordAuditLog).toHaveBeenCalledTimes(2);
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      action: "status_change",
      targetType: "Selection",
      targetId: SELECTION_ID,
      afterValue: { result: "failed" },
    });
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      action: "status_change",
      targetType: "Selection",
      targetId: SELECTION_ID_2,
      afterValue: { result: "failed" },
    });
  });
});

describe("見てよい応募者かの確認（選考の操作）", () => {
  const recruiterSogo = { id: STAFF_ID, role: "recruiter", position_type_access: "sogo" } as never;
  const operations: [string, () => Promise<unknown>][] = [
    ["advanceStage", () => advanceStage(SELECTION_ID)],
    ["moveToStage", () => moveToStage(SELECTION_ID, "stage-3")],
    ["setResult", () => setResult(SELECTION_ID, "passed")],
    ["bulkSetResult", () => bulkSetResult([SELECTION_ID], "passed")],
  ];

  function expectNothingWritten() {
    expect(prismaMock.selection.update).not.toHaveBeenCalled();
    expect(prismaMock.selection.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.selectionHistory.create).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
  }

  function expectDeniedLog(targetId: string | undefined) {
    expect(logPermissionDenied).toHaveBeenCalledTimes(1);
    expect(logPermissionDenied).toHaveBeenCalledWith({
      staffId: STAFF_ID,
      permission: "applicant_access",
      targetType: "Selection",
      targetId,
    });
  }

  it.each(operations)("%s: 別の職種区分の応募者は拒否して記録し、何も書き込まない", async (_name, run) => {
    vi.mocked(getCurrentStaff).mockResolvedValue(recruiterSogo);
    prismaMock.selection.count.mockResolvedValue(0);

    await expect(run()).rejects.toThrow(APPLICANT_ACCESS_DENIED);

    expect(prismaMock.selection.count).toHaveBeenCalledWith({
      where: {
        id: { in: [SELECTION_ID] },
        applicant: { AND: [{ OR: [{ position_type: "sogo" }, { position_type: null }] }] },
      },
    });
    expectDeniedLog(SELECTION_ID);
    expectNothingWritten();
  });

  it.each([
    ["advanceStage", () => advanceStage("selection-x")],
    ["moveToStage", () => moveToStage("selection-x", "stage-3")],
    ["setResult", () => setResult("selection-x", "passed")],
    ["bulkSetResult", () => bulkSetResult([SELECTION_ID, "selection-x"], "passed")],
  ] as [string, () => Promise<unknown>][])(
    "%s: UUID でない id は、DB に問い合わせずに拒否する",
    async (_name, run) => {
      vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);

      await expect(run()).rejects.toThrow(APPLICANT_ACCESS_DENIED);

      expect(prismaMock.selection.count).not.toHaveBeenCalled();
      expectDeniedLog(undefined);
      expectNothingWritten();
    }
  );

  it("bulkSetResult: 一部だけ見てはいけない選考が混ざっていたら、全部拒否する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(recruiterSogo);
    prismaMock.selection.count.mockResolvedValue(1);

    await expect(bulkSetResult([SELECTION_ID, SELECTION_ID_2], "failed")).rejects.toThrow(
      APPLICANT_ACCESS_DENIED
    );

    // 一括は id を残さない
    expectDeniedLog(undefined);
    expectNothingWritten();
  });

  it("bulkSetResult: 同じ id が重なっていても、拒否しない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);

    await bulkSetResult([SELECTION_ID, SELECTION_ID], "failed");

    expect(prismaMock.selection.updateMany).toHaveBeenCalled();
    expect(logPermissionDenied).not.toHaveBeenCalled();
  });

  it("moveToStage: 別のフローのステージへは移動できない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(mockStaff);
    prismaMock.selection.findUniqueOrThrow.mockResolvedValue({
      id: SELECTION_ID,
      current_stage_id: "stage-1",
      flow_id: "flow-1",
    } as never);
    prismaMock.selectionStage.findFirst.mockResolvedValue(null);

    await expect(moveToStage(SELECTION_ID, "other-flow-stage")).rejects.toThrow(
      "移動先のステージが見つかりません"
    );

    expect(prismaMock.selectionStage.findFirst).toHaveBeenCalledWith({
      where: { id: "other-flow-stage", flow_id: "flow-1" },
    });
    expectNothingWritten();
  });
});
