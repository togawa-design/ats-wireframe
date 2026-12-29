import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getApplicantFromRequest } from "@/lib/mypage-auth";
import type { SurveyQuestion } from "@/app/(app)/masters/surveys/actions";
import { normalizeSurveyAnswers } from "@/lib/survey-answers";


/** FR036: アンケートLIFFページからの回答を受け付ける。再回答は上書きする。 */
export async function POST(request: Request, { params }: RouteContext<"/api/survey/[id]/respond">) {
  const { id } = await params;

  const applicant = await getApplicantFromRequest(request);
  if (!applicant) {
    return NextResponse.json({ error: "認証に失敗しました" }, { status: 401 });
  }

  const survey = await prisma.survey.findUnique({ where: { id } });
  if (!survey || survey.status !== "published") {
    return NextResponse.json({ error: "アンケートが見つかりません" }, { status: 404 });
  }

  const body = (await request.json().catch(() => null)) as { answers?: unknown } | null;
  // 質問の定義に合わせて確かめ、質問ごとに 1 件の形に作り直してから保存する
  const result = normalizeSurveyAnswers(survey.questions as unknown as SurveyQuestion[], body?.answers);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }
  const answers = result.answers;

  await prisma.surveyResponse.upsert({
    where: { survey_id_applicant_id: { survey_id: id, applicant_id: applicant.id } },
    create: { survey_id: id, applicant_id: applicant.id, answers },
    update: { answers, submitted_at: new Date() },
  });

  return NextResponse.json({ ok: true });
}
