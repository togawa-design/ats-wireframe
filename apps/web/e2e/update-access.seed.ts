// e2e/update-access.spec.ts 用のデータ作成と、DB の状態の読み出し。結果は JSON で標準出力に返す。
// 書き込み先は E2E 用の DB（e2e/database-url.ts）だけ。データはすべて架空。
import { createPrismaClient } from "../src/lib/prisma-client-factory";
import { E2E_DATABASE_URL } from "./database-url";

type Input =
  | {
      mode: "seed";
      run: string;
      staff: Record<
        string,
        { role: "admin" | "recruiter" | "interviewer" | "viewer"; access: "sogo" | "gino" | "both"; email: string }
      >;
    }
  | { mode: "state"; applicantIds: string[] };

const input = JSON.parse(process.env.UPDATE_ACCESS_SEED!) as Input;
const prisma = createPrismaClient(E2E_DATABASE_URL);

async function main() {
  if (input.mode === "state") {
    const rows = await prisma.applicant.findMany({
      where: { id: { in: input.applicantIds } },
      include: {
        selection: { include: { interviews: true } },
        call_logs: true,
        line_tokens: true,
      },
    });
    return Object.fromEntries(
      rows.map((a) => [
        a.id,
        {
          stageId: a.selection!.current_stage_id,
          result: a.selection!.result,
          callLogs: a.call_logs.length,
          tokens: a.line_tokens.length,
          interviewerIds: a.selection!.interviews.map((i) => i.interviewer_id),
        },
      ])
    );
  }

  const staffIds: Record<string, string> = {};
  for (const [key, { role, access, email }] of Object.entries(input.staff)) {
    const staff = await prisma.staff.create({
      data: { name: `${key}${input.run}`, email, google_id: `pending:${email}`, role, position_type_access: access },
    });
    staffIds[key] = staff.id;
  }

  const flow = await prisma.selectionFlow.findFirstOrThrow({
    where: { is_default: true },
    include: { stages: { orderBy: { order: "asc" } } },
  });
  // 移動先の確認に使う、別のフローのステージ
  const otherFlow = await prisma.selectionFlow.create({
    data: {
      name: `別のフロー${input.run}`,
      is_default: false,
      is_active: false,
      stages: { create: [{ name: "別のステージ", order: 1, stage_type: "offer" }] },
    },
    include: { stages: true },
  });

  const applicants: Record<string, { id: string; selectionId: string; name: string }> = {};
  for (const [key, positionType] of [["sogo", "sogo"], ["unset", null]] as const) {
    const firstName = `${key}${input.run}`;
    const applicant = await prisma.applicant.create({
      data: {
        last_name: "更新権限",
        first_name: firstName,
        email: `e2e-update-${key}-${input.run}@example.com`,
        position_type: positionType,
        selection: {
          create: {
            flow_id: flow.id,
            current_stage_id: flow.stages[0].id,
            assigned_to: key === "unset" ? staffIds.interviewer : null,
          },
        },
      },
      include: { selection: true },
    });
    applicants[key] = { id: applicant.id, selectionId: applicant.selection!.id, name: `更新権限 ${firstName}` };
  }

  // 削除の確認用（登録リンクを発行した応募者。発行済みでも削除できることも確かめる）
  const removable = await prisma.applicant.create({
    data: {
      last_name: "更新権限",
      first_name: `removable${input.run}`,
      email: `e2e-update-removable-${input.run}@example.com`,
      position_type: "sogo",
      selection: { create: { flow_id: flow.id, current_stage_id: flow.stages[0].id } },
      line_tokens: {
        create: { token: `e2e-update-removable-${input.run}`, expires_at: new Date(Date.now() + 60 * 60 * 1000) },
      },
    },
    include: { selection: true },
  });

  // 件数の確認用のアンケート（総合職の応募者にだけ送信・回答済み。技能職のスタッフには 0 件になる）
  await prisma.survey.create({
    data: {
      title: `総合職のみアンケート${input.run}`,
      status: "published",
      questions: [{ id: "q1", type: "text", label: "感想" }],
      recipients: { create: [{ applicant_id: applicants.sogo.id }] },
      responses: { create: [{ applicant_id: applicants.sogo.id, answers: [] }] },
    },
  });

  // 回答の表示の確認用のアンケート（両方の応募者に送信済み・回答済み）
  const survey = await prisma.survey.create({
    data: {
      title: `権限アンケート${input.run}`,
      status: "published",
      questions: [{ id: "q1", type: "text", label: "感想" }],
      recipients: { create: Object.values(applicants).map((a) => ({ applicant_id: a.id })) },
      responses: {
        create: Object.entries(applicants).map(([key, a]) => ({
          applicant_id: a.id,
          answers: [{ questionId: "q1", value: `回答-${key}${input.run}` }],
        })),
      },
    },
  });

  applicants.removable = {
    id: removable.id,
    selectionId: removable.selection!.id,
    name: `更新権限 removable${input.run}`,
  };

  return {
    staffIds,
    applicants,
    surveyId: survey.id,
    stageIds: flow.stages.map((s) => s.id),
    otherStageId: otherFlow.stages[0].id,
  };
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
