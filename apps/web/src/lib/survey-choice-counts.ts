import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { accessibleApplicantSql } from "@/lib/applicant-access";

type Staff = Parameters<typeof accessibleApplicantSql>[0];

/** choiceCountKey(questionId, option) → その選択肢を選んだ回答の数 */
export type ChoiceCounts = Map<string, number>;

export const choiceCountKey = (questionId: string, option: string) => `${questionId}\u0000${option}`;

/**
 * アンケートの選択式の回答を、質問・選択肢ごとに数える（1 本の集計クエリ。回答をなめるのは 1 回）。
 * 数えるのは、スタッフが見てよい応募者の回答だけ。
 * 回答は [{questionId, value}] の配列。単一選択は value が文字列、複数選択は文字列の配列のときだけ数える。
 * 同じ回答の中で重なっていても 1 件と数える（前の検証のない回答に重なりがありうるため）。
 */
export async function countSurveyChoices(
  surveyId: string,
  staff: Staff,
  questions: { id: string; type: string }[]
): Promise<ChoiceCounts> {
  const single = questions.filter((q) => q.type === "single_choice").map((q) => q.id);
  const multi = questions.filter((q) => q.type === "multi_choice").map((q) => q.id);
  const counts: ChoiceCounts = new Map();
  if (single.length + multi.length === 0) return counts;

  const rows = await prisma.$queryRaw<{ question_id: string; value: string; n: number }[]>(Prisma.sql`
    SELECT e.answer ->> 'questionId' AS question_id, v.value #>> '{}' AS value, count(DISTINCT r.id)::int AS n
    FROM "SurveyResponse" r
    JOIN "Applicant" a ON a.id = r.applicant_id
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.answers) = 'array' THEN r.answers ELSE '[]'::jsonb END) AS e(answer)
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE
        WHEN (e.answer ->> 'questionId') = ANY(${single}::text[]) AND jsonb_typeof(e.answer -> 'value') = 'string'
          THEN jsonb_build_array(e.answer -> 'value')
        WHEN (e.answer ->> 'questionId') = ANY(${multi}::text[]) AND jsonb_typeof(e.answer -> 'value') = 'array'
          THEN e.answer -> 'value'
        ELSE '[]'::jsonb
      END
    ) AS v(value)
    WHERE r.survey_id = ${surveyId}::uuid
      AND jsonb_typeof(e.answer) = 'object'
      AND jsonb_typeof(v.value) = 'string'
      AND ${accessibleApplicantSql(staff, "a")}
    GROUP BY 1, 2
  `);
  for (const row of rows) counts.set(choiceCountKey(row.question_id, row.value), row.n);
  return counts;
}
