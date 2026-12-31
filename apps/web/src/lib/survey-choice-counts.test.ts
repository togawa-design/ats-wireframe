import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { choiceCountKey, countSurveyChoices } from "./survey-choice-counts";

// 実際の DB での件数（制限されたスタッフを含む）は e2e/followups.spec.ts で確かめる
vi.mock("@/lib/prisma", () => ({ prisma: { surveyResponse: { count: vi.fn() } } }));
vi.mock("@/lib/security-log", () => ({ logPermissionDenied: vi.fn() }));

const count = vi.mocked(prisma.surveyResponse.count);
const admin = { id: "staff-1", role: "admin", position_type_access: "both" } as const;

describe("countSurveyChoices", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["質問がない", []],
    ["自由記述だけ", [{ id: "q1", type: "text" }]],
  ])("%sときは、DB を読まない", async (_, questions) => {
    expect((await countSurveyChoices("survey-1", admin, questions)).size).toBe(0);
    expect(count).not.toHaveBeenCalled();
  });

  it("単一選択は値そのもの、複数選択は値の配列で、選択肢ごとに数える", async () => {
    count.mockResolvedValueOnce(3 as never).mockResolvedValueOnce(1 as never).mockResolvedValueOnce(2 as never);

    const counts = await countSurveyChoices("survey-1", admin, [
      { id: "q1", type: "single_choice", options: ["A", "B"] },
      { id: "q2", type: "multi_choice", options: ["A"] },
      { id: "q3", type: "text" },
    ]);

    expect([...counts]).toEqual([
      [choiceCountKey("q1", "A"), 3],
      [choiceCountKey("q1", "B"), 1],
      [choiceCountKey("q2", "A"), 2],
    ]);
    expect(count.mock.calls.map(([args]) => (args!.where!.answers as { array_contains: unknown }).array_contains)).toEqual([
      [{ questionId: "q1", value: "A" }],
      [{ questionId: "q1", value: "B" }],
      [{ questionId: "q2", value: ["A"] }],
    ]);
    expect(count.mock.calls[0][0]!.where).toMatchObject({ survey_id: "survey-1", applicant: { AND: [] } });
  });

  it("同時に数えるのは 4 つまで", async () => {
    let running = 0;
    let peak = 0;
    count.mockImplementation((async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 1));
      running--;
      return 0;
    }) as never);

    await countSurveyChoices("survey-1", admin, [{ id: "q1", type: "single_choice", options: ["1", "2", "3", "4", "5", "6", "7", "8", "9"] }]);

    expect(count).toHaveBeenCalledTimes(9);
    expect(peak).toBe(4);
  });

  it("数えるのに失敗したら、そのまま失敗する（0 件と見せない）", async () => {
    count.mockRejectedValue(new Error("db down"));

    await expect(countSurveyChoices("survey-1", admin, [{ id: "q1", type: "single_choice", options: ["A"] }])).rejects.toThrow("db down");
  });
});
