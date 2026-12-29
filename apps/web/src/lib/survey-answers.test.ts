import { describe, expect, it } from "vitest";
import { normalizeSurveyAnswers, TEXT_ANSWER_MAX } from "./survey-answers";
import type { SurveyQuestion } from "@/app/(app)/masters/surveys/actions";

const questions: SurveyQuestion[] = [
  { id: "q1", type: "single_choice", label: "参加形式", options: ["対面", "オンライン"] },
  { id: "q2", type: "multi_choice", label: "興味", options: ["A", "B", "C"] },
  { id: "q3", type: "text", label: "感想" },
];
const ok = [
  { questionId: "q1", value: "対面" },
  { questionId: "q2", value: ["A", "C"] },
  { questionId: "q3", value: "よかった" },
];

describe("normalizeSurveyAnswers", () => {
  it("正しい回答は質問の順に 1 件ずつの形にする（定義にない質問は捨てる）", () => {
    expect(normalizeSurveyAnswers(questions, [...ok, { questionId: "zz", value: "x" }])).toEqual({ ok: true, answers: ok });
  });

  it("同じ質問への回答が複数あれば最初の 1 件だけを使う", () => {
    const result = normalizeSurveyAnswers(questions, [...ok, { questionId: "q1", value: "オンライン" }]);
    expect(result.ok && result.answers[0]).toEqual({ questionId: "q1", value: "対面" });
  });

  it("複数選択の重複は 1 つにまとめる", () => {
    const result = normalizeSurveyAnswers(questions, [ok[0], { questionId: "q2", value: ["A", "A"] }, ok[2]]);
    expect(result.ok && result.answers[1]).toEqual({ questionId: "q2", value: ["A"] });
  });

  it.each([
    ["配列でない", { answers: "x" }],
    ["要素がオブジェクトでない", ["x"]],
    ["questionId が文字列でない", [{ questionId: 1, value: "a" }]],
  ])("%s なら形式の誤り", (_label, input) => {
    expect(normalizeSurveyAnswers(questions, input)).toEqual({ ok: false, error: "回答の形式が不正です" });
  });

  it.each([
    ["自由記述がオブジェクト", { questionId: "q3", value: { toString: 1 } }, "「感想」の回答の形式が不正です"],
    ["単一選択が選択肢にない", { questionId: "q1", value: "電話" }, "「参加形式」の回答の形式が不正です"],
    ["単一選択が配列", { questionId: "q1", value: ["対面"] }, "「参加形式」の回答の形式が不正です"],
    ["複数選択に選択肢にない値", { questionId: "q2", value: ["A", "Z"] }, "「興味」の回答の形式が不正です"],
    ["複数選択が文字列", { questionId: "q2", value: "A" }, "「興味」の回答の形式が不正です"],
    ["複数選択が空", { questionId: "q2", value: [] }, "「興味」に回答してください"],
    ["自由記述が空", { questionId: "q3", value: "" }, "「感想」に回答してください"],
    ["自由記述が長すぎる", { questionId: "q3", value: "あ".repeat(TEXT_ANSWER_MAX + 1) }, `「感想」は ${TEXT_ANSWER_MAX} 文字以内で入力してください`],
  ])("%s なら受け付けない", (_label, answer, error) => {
    const input = ok.map((a) => (a.questionId === answer.questionId ? answer : a));
    expect(normalizeSurveyAnswers(questions, input)).toEqual({ ok: false, error });
  });

  it("答えていない質問があれば受け付けない", () => {
    expect(normalizeSurveyAnswers(questions, ok.slice(0, 2))).toEqual({ ok: false, error: "「感想」に回答してください" });
  });
});
