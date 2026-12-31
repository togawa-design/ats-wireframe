import "server-only";
import { prisma } from "@/lib/prisma";
import { accessibleApplicantWhere } from "@/lib/applicant-access";

type Staff = Parameters<typeof accessibleApplicantWhere>[0];

/** choiceCountKey(questionId, option) → その選択肢を選んだ回答の数 */
export type ChoiceCounts = Map<string, number>;

export const choiceCountKey = (questionId: string, option: string) => `${questionId}\u0000${option}`;

/** 選択肢ごとの件数を同時に数える数（選択肢が多くても DB の接続を使い切らないように） */
const CHOICE_COUNT_CONCURRENCY = 4;

/**
 * アンケートの選択式の回答を、選択肢ごとに DB で数える（回答を全件読まない）。
 * 数えるのは、スタッフが見てよい応募者の回答だけ。
 * 回答は [{questionId, value}] の配列なので、jsonb の包含（@>）で「その質問にその選択肢を選んだ」を表す。
 * 単一選択は値そのもの、複数選択は値の配列に入っているか。
 * 1 本の集計（jsonb を展開して GROUP BY）も試したが、回答 1 万〜40 万件で管理者はこの形より 2〜5 倍遅く、
 * 40 万件では約 4.9 秒と詳細画面の予算（4 秒）を超えたため、この形にしている（2026-12-30 の計測）。
 */
export async function countSurveyChoices(
  surveyId: string,
  staff: Staff,
  questions: { id: string; type: string; options?: string[] }[]
): Promise<ChoiceCounts> {
  const visible = accessibleApplicantWhere(staff);
  const targets = questions
    .filter((q) => q.type === "single_choice" || q.type === "multi_choice")
    .flatMap((q) => (q.options ?? []).map((option) => ({ q, option })));
  const counts: ChoiceCounts = new Map();
  for (let i = 0; i < targets.length; i += CHOICE_COUNT_CONCURRENCY) {
    const chunk = targets.slice(i, i + CHOICE_COUNT_CONCURRENCY);
    const results = await Promise.all(
      chunk.map(async ({ q, option }) => {
        const value = q.type === "multi_choice" ? [option] : option;
        const n = await prisma.surveyResponse.count({
          where: { survey_id: surveyId, applicant: visible, answers: { array_contains: [{ questionId: q.id, value }] } },
        });
        return [choiceCountKey(q.id, option), n] as const;
      })
    );
    for (const [key, n] of results) counts.set(key, n);
  }
  return counts;
}
