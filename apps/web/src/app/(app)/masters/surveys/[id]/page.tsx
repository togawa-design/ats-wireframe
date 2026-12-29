import { notFound } from "next/navigation";
import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { accessibleApplicantWhere } from "@/lib/applicant-access";
import { requireStaff } from "@/lib/auth";
import { canSendLine } from "@/lib/permissions";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DeleteButton } from "@/components/delete-button";
import type { SurveyQuestion } from "../actions";
import { deleteSurvey } from "../actions";
import { PublishButton } from "./publish-button";
import { UnpublishButton } from "./unpublish-button";
import { SendForm } from "./send-form";
import { RemindButton } from "./remind-button";
import { isUuid } from "@/lib/uuid";
import { PageNav } from "@/components/page-nav";
import { cursorArgs, pageHref, parseCursor, splitPage } from "@/lib/pagination";
import type { Prisma } from "@/generated/prisma/client";

/** 未回答の人の名前は、この人数まで出す（残りは人数だけ） */
const UNRESPONDED_NAMES = 50;
/** 選択肢ごとの件数を同時に数える数 */
const CHOICE_COUNT_CONCURRENCY = 4;

type Answer = { questionId: string; value: unknown };

export default async function SurveyDetailPage({ params, searchParams }: PageProps<"/masters/surveys/[id]">) {
  const { id } = await params;
  const query = await searchParams;

  const staff = await requireStaff();
  const canEdit = canSendLine(staff);

  if (!isUuid(id)) notFound();
  const survey = await prisma.survey.findUnique({ where: { id } });
  if (!survey) notFound();
  const questions = survey.questions as unknown as SurveyQuestion[];

  // 回答・送信先は、自分が見てよい応募者の分だけ（職種区分・面接官の担当）
  const visible = accessibleApplicantWhere(staff);
  const responseWhere: Prisma.SurveyResponseWhereInput = { survey_id: id, applicant: visible };
  const unrespondedWhere: Prisma.SurveyRecipientWhereInput = {
    survey_id: id,
    applicant: { AND: [visible, { survey_responses: { none: { survey_id: id } } }] },
  };
  // 選択式の集計は、選択肢ごとに DB で数える（回答を全件読まない）。
  // 回答は [{questionId, value}] の配列なので、jsonb の包含（@>）で「その質問にその選択肢を選んだ」を表す
  const choiceQuestions = questions.filter((q) => q.type !== "text");
  // 選択肢が多くても DB の接続を使い切らないよう、同時に数えるのは CHOICE_COUNT_CONCURRENCY 個まで
  const choiceTargets = choiceQuestions.flatMap((q) => (q.options ?? []).map((option) => ({ q, option })));
  const choiceCountsPromise = (async () => {
    const results: (readonly [string, number])[] = [];
    for (let i = 0; i < choiceTargets.length; i += CHOICE_COUNT_CONCURRENCY) {
      const chunk = choiceTargets.slice(i, i + CHOICE_COUNT_CONCURRENCY);
      results.push(
        ...(await Promise.all(
          chunk.map(async ({ q, option }) => {
            // 単一選択は値そのもの、複数選択は値の配列に入っているか
            const value = q.type === "multi_choice" ? [option] : option;
            const count = await prisma.surveyResponse.count({
              where: { ...responseWhere, answers: { array_contains: [{ questionId: q.id, value }] } },
            });
            return [`${q.id}\u0000${option}`, count] as const;
          })
        ))
      );
    }
    return results;
  })();
  // 自由記述は、新しい回答から 50 件ずつ
  const requestedCursor = parseCursor(query);
  const cursor =
    requestedCursor && (await prisma.surveyResponse.count({ where: { AND: [responseWhere, { id: requestedCursor }] } }))
      ? requestedCursor
      : undefined;
  const hasTextQuestion = questions.some((q) => q.type === "text");

  const [tags, recipientCount, responseCount, unrespondedCount, unrespondedSample, textRows, choiceCounts] =
    await Promise.all([
      prisma.tag.findMany({ orderBy: { name: "asc" } }),
      prisma.surveyRecipient.count({ where: { survey_id: id, applicant: visible } }),
      prisma.surveyResponse.count({ where: responseWhere }),
      prisma.surveyRecipient.count({ where: unrespondedWhere }),
      prisma.surveyRecipient.findMany({
        where: unrespondedWhere,
        include: { applicant: { select: { last_name: true, first_name: true } } },
        orderBy: [{ sent_at: "desc" }, { id: "desc" }],
        take: UNRESPONDED_NAMES,
      }),
      hasTextQuestion
        ? prisma.surveyResponse.findMany({
            where: responseWhere,
            select: { id: true, answers: true },
            orderBy: [{ submitted_at: "desc" }, { id: "desc" }],
            ...cursorArgs(cursor),
          })
        : Promise.resolve([]),
      choiceCountsPromise,
    ]);
  const countOf = new Map(choiceCounts);
  const { items: textResponses, nextCursor } = splitPage(textRows);
  const answerOf = (answers: unknown, questionId: string) =>
    (answers as Answer[]).find((a) => a.questionId === questionId);
  const pageParams = {};

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link href="/masters/surveys" className="text-sm text-muted-foreground hover:underline">
          ← アンケート一覧に戻る
        </Link>
        <div className="mt-1 flex items-center gap-3">
          <h1 className="text-lg font-bold text-foreground">{survey.title}</h1>
          <Badge variant={survey.status === "published" ? "default" : "outline"}>
            {survey.status === "published" ? "公開中" : "下書き"}
          </Badge>
        </div>
      </div>

      <Card className="border-border">
        <CardHeader>
          <CardTitle className="text-sm">質問一覧</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 text-sm">
          {survey.description && <p className="text-muted-foreground">{survey.description}</p>}
          <ol className="flex list-decimal flex-col gap-1 pl-5">
            {questions.map((q) => (
              <li key={q.id}>
                {q.label}
                {q.options && q.options.length > 0 && (
                  <span className="text-muted-foreground">(選択肢: {q.options.join(" / ")})</span>
                )}
              </li>
            ))}
          </ol>
        </CardContent>
      </Card>

      {canEdit && (
        <Card className="border-border">
          <CardHeader>
            <CardTitle className="text-sm">公開操作</CardTitle>
          </CardHeader>
          <CardContent>
            {survey.status === "draft" ? (
              <PublishButton surveyId={survey.id} />
            ) : (
              <UnpublishButton surveyId={survey.id} />
            )}
          </CardContent>
        </Card>
      )}

      {canEdit && survey.status === "published" && (
        <Card className="border-border">
          <CardHeader>
            <CardTitle className="text-sm">送信</CardTitle>
          </CardHeader>
          <CardContent>
            <SendForm surveyId={survey.id} tags={tags} />
          </CardContent>
        </Card>
      )}

      <Card className="border-border">
        <CardHeader>
          <CardTitle className="text-sm">
            回答 {responseCount.toLocaleString()} 名／送信 {recipientCount.toLocaleString()} 名
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {questions
            .filter((q) => q.type !== "text")
            .map((q) => (
              <div key={q.id}>
                <p className="text-xs font-bold text-foreground">{q.label}</p>
                <ul className="mt-1 flex flex-col gap-1 text-sm text-muted-foreground">
                  {(q.options ?? []).map((option) => (
                    <li key={option}>
                      {option}: {(countOf.get(`${q.id}\u0000${option}`) ?? 0).toLocaleString()}件
                    </li>
                  ))}
                </ul>
              </div>
            ))}

          {hasTextQuestion && (
            <section aria-labelledby="text-answers" className="flex flex-col gap-4 border-t border-border pt-3">
              <h2 id="text-answers" className="text-sm font-bold text-foreground">
                自由記述の回答（新しい回答から 50 名分ずつ）
              </h2>
              {questions
                .filter((q) => q.type === "text")
                .map((q) => {
                  const texts = textResponses.flatMap((r) => {
                    const value = answerOf(r.answers, q.id)?.value;
                    // 文字列だけを出す（形の違う値で画面が壊れないように）
                    return typeof value === "string" && value !== "" ? [{ id: r.id, value }] : [];
                  });
                  return (
                    <div key={q.id}>
                      <p className="text-xs font-bold text-foreground">{q.label}</p>
                      <ul className="mt-1 flex flex-col gap-1 text-sm text-muted-foreground">
                        {responseCount === 0 ? (
                          <li>まだ回答がありません</li>
                        ) : texts.length === 0 ? (
                          <li>このページに記述はありません</li>
                        ) : (
                          texts.map((t) => (
                            <li key={t.id} className="break-words whitespace-pre-wrap">
                              ・{t.value}
                            </li>
                          ))
                        )}
                      </ul>
                    </div>
                  );
                })}
              {responseCount > 0 && (
                <div className="-mx-4 border-t border-border">
                  <PageNav
                    total={responseCount}
                    shown={textResponses.length}
                    isFirstPage={!cursor}
                    firstHref={pageHref(`/masters/surveys/${id}`, pageParams, null)}
                    nextHref={nextCursor ? pageHref(`/masters/surveys/${id}`, pageParams, nextCursor) : null}
                    unit="名"
                  />
                </div>
              )}
            </section>
          )}

          {canEdit && unrespondedCount > 0 && (
            <div className="border-t border-border pt-3">
              <p className="mb-2 text-xs text-muted-foreground">
                未回答（{unrespondedCount.toLocaleString()} 名）:{" "}
                {unrespondedSample.map((r) => `${r.applicant.last_name} ${r.applicant.first_name}`).join("、")}
                {unrespondedCount > unrespondedSample.length &&
                  ` ほか ${(unrespondedCount - unrespondedSample.length).toLocaleString()} 名`}
              </p>
              <RemindButton surveyId={survey.id} />
            </div>
          )}
        </CardContent>
      </Card>

      {canEdit && (
        <div>
          <DeleteButton id={survey.id} action={deleteSurvey} confirmText="このアンケートを削除しますか?" />
        </div>
      )}
    </div>
  );
}
