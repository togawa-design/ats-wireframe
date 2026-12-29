import type { SurveyQuestion } from "@/app/(app)/masters/surveys/actions";

/** 自由記述の回答の長さの上限（文字） */
export const TEXT_ANSWER_MAX = 2000;

export type SurveyAnswer = { questionId: string; value: string | string[] };

/**
 * 送られてきた回答を、アンケートの質問の定義に合わせて確かめ、質問ごとに 1 件の形に作り直す。
 * - 自由記述・単一選択は文字列、複数選択は文字列の配列
 * - 選択式は定義にある選択肢だけ（複数選択の重複は 1 つにまとめる）
 * - 自由記述は TEXT_ANSWER_MAX 文字まで
 * - 定義にない質問の回答は捨てる。同じ質問への回答が複数あれば最初の 1 件を使う
 */
export function normalizeSurveyAnswers(
  questions: SurveyQuestion[],
  input: unknown
): { ok: true; answers: SurveyAnswer[] } | { ok: false; error: string } {
  if (!Array.isArray(input)) return { ok: false, error: "回答の形式が不正です" };
  const byQuestion = new Map<string, unknown>();
  for (const item of input) {
    if (!item || typeof item !== "object") return { ok: false, error: "回答の形式が不正です" };
    const { questionId, value } = item as { questionId?: unknown; value?: unknown };
    if (typeof questionId !== "string") return { ok: false, error: "回答の形式が不正です" };
    if (!byQuestion.has(questionId)) byQuestion.set(questionId, value);
  }

  const answers: SurveyAnswer[] = [];
  for (const question of questions) {
    const value = byQuestion.get(question.id);
    const missing = { ok: false as const, error: `「${question.label}」に回答してください` };
    const invalid = { ok: false as const, error: `「${question.label}」の回答の形式が不正です` };
    if (question.type === "multi_choice") {
      if (!Array.isArray(value) || value.length === 0) return value === undefined || Array.isArray(value) ? missing : invalid;
      if (!value.every((v) => typeof v === "string" && (question.options ?? []).includes(v))) return invalid;
      answers.push({ questionId: question.id, value: [...new Set(value as string[])] });
    } else {
      if (value === undefined || value === "") return missing;
      if (typeof value !== "string") return invalid;
      if (question.type === "single_choice" && !(question.options ?? []).includes(value)) return invalid;
      if (question.type === "text" && value.length > TEXT_ANSWER_MAX) {
        return { ok: false, error: `「${question.label}」は ${TEXT_ANSWER_MAX} 文字以内で入力してください` };
      }
      answers.push({ questionId: question.id, value });
    }
  }
  return { ok: true, answers };
}
