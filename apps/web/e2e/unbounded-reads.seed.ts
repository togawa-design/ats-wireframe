// e2e/unbounded-reads.spec.ts 用のデータの作成と後片付け。結果は JSON で標準出力に返す。
// 書き込み先は E2E 用の DB（e2e/database-url.ts）だけ。データはすべて架空。
// ほかのテストの一覧・カンバンの新しい行を押し出さないように、日時はすべて過去（2001 年）にする。
import { createPrismaClient } from "../src/lib/prisma-client-factory";
import { E2E_DATABASE_URL } from "./database-url";

type Input = { run: string } & ({ mode: "seed"; target: "selections" | "survey" | "export" } | { mode: "cleanup" });

const input = JSON.parse(process.env.UNBOUNDED_READS_SEED!) as Input;
const prisma = createPrismaClient(E2E_DATABASE_URL);
const OLD = new Date(Date.UTC(2001, 0, 1));
const lastName = `上限${input.run}`;
const prefix = `e2e-unbounded-${input.run}-`;
const pad = (i: number) => String(i).padStart(4, "0");

/** 架空の応募者をまとめて作る。登録日時はすべて同じ（ページや塊の境目が、同じ日時の行の中に来る） */
function createApplicants(key: string, count: number) {
  return prisma.applicant.createManyAndReturn({
    data: Array.from({ length: count }, (_, i) => ({
      last_name: lastName,
      first_name: `${key}${pad(i)}`,
      email: `${prefix}${key}${pad(i)}@example.com`,
      created_at: OLD,
    })),
    select: { id: true, first_name: true },
  });
}

async function main() {
  if (input.mode === "cleanup") {
    await prisma.survey.deleteMany({ where: { title: { startsWith: `上限アンケート${input.run}` } } });
    await prisma.selection.deleteMany({ where: { applicant: { last_name: lastName } } });
    await prisma.applicant.deleteMany({ where: { email: { startsWith: prefix } } });
    return {};
  }

  if (input.target === "selections") {
    // 既定のフローの 3 番目のステージ（ほかのテストがほとんど使わない列）に 105 名
    const flow = await prisma.selectionFlow.findFirstOrThrow({
      where: { is_default: true },
      include: { stages: { orderBy: { order: "asc" } } },
    });
    const stage = flow.stages[2];
    const applicants = await createApplicants("s", 105);
    await prisma.selection.createMany({
      data: applicants.map((a) => ({ applicant_id: a.id, flow_id: flow.id, current_stage_id: stage.id, created_at: OLD })),
    });
    const otherStage = await prisma.selection.findFirst({
      where: { current_stage_id: { not: stage.id } },
      select: { id: true },
    });
    return { stageId: stage.id, stageName: stage.name, prevStageName: flow.stages[1].name, otherStageSelectionId: otherStage?.id ?? null };
  }

  if (input.target === "export") {
    // 1,000 件ずつの読み取りを 3 回以上またぐ件数。引用符で囲む必要がある値も混ぜる
    const created = await createApplicants("x", 2005);
    await prisma.applicant.update({
      where: { id: created.find((a) => a.first_name === "x0000")!.id },
      data: { first_name: 'x0000\r改,"行"' },
    });
    return { prefix, total: await prisma.applicant.count() };
  }

  const questions = [
    { id: "q1", type: "single_choice", label: "勤務地の希望", options: ["東京", "大阪", "どちらでも"] },
    // 片方が他方の一部になる選択肢（完全一致で数えること）
    { id: "q2", type: "multi_choice", label: "興味のある職種", options: ["営業", "営業事務", "開発", "選ばれない"] },
    { id: "q3", type: "text", label: "自由記述" },
  ];
  const survey = await prisma.survey.create({
    data: { title: `上限アンケート${input.run}`, questions, status: "published" },
  });
  // 同じ質問・選択肢の別のアンケート（混ざって数えないこと）。未回答はちょうど 50 名
  const other = await prisma.survey.create({
    data: { title: `上限アンケート${input.run}別`, questions, status: "published" },
  });

  const responded = await createApplicants("r", 55);
  const unresponded = await createApplicants("u", 52);
  await prisma.surveyRecipient.createMany({
    data: [...responded, ...unresponded].map((a) => ({ survey_id: survey.id, applicant_id: a.id })),
  });
  await prisma.surveyRecipient.createMany({
    data: unresponded.slice(0, 50).map((a) => ({ survey_id: other.id, applicant_id: a.id })),
  });
  // 回答の日時は、半分が同じ（ページの境目で抜け・重なりが出ないこと）
  await prisma.surveyResponse.createMany({
    data: responded.map((a, i) => ({
      survey_id: survey.id,
      applicant_id: a.id,
      submitted_at: new Date(OLD.getTime() + (i < 30 ? 0 : i) * 1000),
      answers: [
        // 東京 30・大阪 25・どちらでも 0
        { questionId: "q1", value: i < 30 ? "東京" : "大阪" },
        // 営業 20・営業事務 45（10 名は両方）・開発 10（営業と重複）
        {
          questionId: "q2",
          value: [...(i < 20 ? ["営業"] : []), ...(i >= 10 ? ["営業事務"] : []), ...(i < 10 ? ["開発"] : [])],
        },
        { questionId: "q3", value: `記述${pad(i)}` },
      ],
    })),
  });
  // 未回答の人のうち 1 名は、別のアンケートには回答している（このアンケートでは未回答のまま）
  await prisma.surveyResponse.create({
    data: {
      survey_id: other.id,
      applicant_id: unresponded[51].id,
      answers: [
        { questionId: "q1", value: "どちらでも" },
        { questionId: "q2", value: ["営業"] },
        { questionId: "q3", value: "別の回答" },
      ],
    },
  });
  return { surveyId: survey.id, otherId: other.id };
}

main()
  .then((result) => process.stdout.write(JSON.stringify(result)))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
