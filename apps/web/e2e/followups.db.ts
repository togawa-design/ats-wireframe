// e2e/followups.spec.ts 用。実際の DB でライブラリの関数を直接動かし、結果を JSON で標準出力に返す。
// 実行: npx tsx --conditions=react-server e2e/followups.db.ts（server-only を空にするため）
// 書き込み先は E2E 用の DB（e2e/database-url.ts）だけ。データはすべて架空。
import { Prisma } from "../src/generated/prisma/client";
import { E2E_DATABASE_URL } from "./database-url";
import { prisma } from "../src/lib/prisma";
import { accessibleApplicantWhere } from "../src/lib/applicant-access";
import { choiceCountKey, countSurveyChoices } from "../src/lib/survey-choice-counts";
import { getOfferAndAcceptanceSelections, iterateOfferAndAcceptanceSelections, type AnalyticsFilters } from "../src/lib/analytics";

// アプリの prisma は最初のクエリで接続先を読むので、ここで E2E 用に固定する
process.env.DATABASE_URL = E2E_DATABASE_URL;

type Input = { run: string; mode: "choices" | "iterate" | "seed-pages" | "cleanup" };
const input = JSON.parse(process.env.FOLLOWUPS_DB!) as Input;
const lastName = `追補${input.run}`;
const prefix = `e2e-followups-${input.run}-`;
type Staff = Parameters<typeof accessibleApplicantWhere>[0];

async function cleanup() {
  await prisma.survey.deleteMany({ where: { title: { startsWith: `追補${input.run}` } } });
  await prisma.selection.deleteMany({ where: { applicant: { email: { startsWith: prefix } } } });
  await prisma.applicant.deleteMany({ where: { email: { startsWith: prefix } } });
  await prisma.staff.deleteMany({ where: { email: { startsWith: prefix } } });
  await prisma.selectionStage.deleteMany({ where: { flow: { name: `追補${input.run}` } } });
  await prisma.selectionFlow.deleteMany({ where: { name: `追補${input.run}` } });
}

let seq = 0;
function createApplicants(count: number, at: (i: number) => Date, position: (i: number) => "sogo" | "gino" | null = () => null) {
  return prisma.applicant.createManyAndReturn({
    data: Array.from({ length: count }, (_, i) => {
      const n = String(seq++).padStart(5, "0");
      return { last_name: lastName, first_name: `n${n}`, email: `${prefix}${n}@example.com`, created_at: at(i), position_type: position(i) };
    }),
    select: { id: true, email: true, created_at: true },
  });
}
const createStaff = (name: string) =>
  prisma.staff.create({
    data: { name, email: `${prefix}${name}@example.com`, google_id: `pending:${prefix}${name}`, role: "interviewer" },
  });
// E2E の seed の既定のフローには内定・承諾のステージがないので、専用のフローを作る（後片付けで消す）
async function flowStages() {
  const flow = await prisma.selectionFlow.create({
    data: {
      name: `追補${input.run}`,
      is_default: false,
      is_active: false,
      stages: {
        create: (["entry", "offer", "acceptance"] as const).map((stage_type, i) => ({ name: stage_type, stage_type, order: i + 1 })),
      },
    },
    include: { stages: true },
  });
  const by = (t: string) => flow.stages.find((s) => s.stage_type === t)!.id;
  return { flowId: flow.id, offer: by("offer"), acceptance: by("acceptance"), entry: by("entry") };
}

// 紛らわしい値を含む選択肢
const OPTIONS = ["A", "AB", "1", "null", "true", "", '引"用\\符', "'); DROP TABLE x; --", "😀"];
const QUESTIONS = [
  { id: "q1", type: "single_choice", label: "単一", options: OPTIONS },
  { id: "q2", type: "multi_choice", label: "複数", options: OPTIONS },
  { id: "q3", type: "text", label: "記述" },
];

const MALFORMED: unknown[] = [
  Prisma.JsonNull,
  "A",
  1,
  { questionId: "q1", value: "A" },
  [],
  ["A", 1, null, true, [{ questionId: "q1", value: "A" }]],
  [{ questionId: "q1" }, { questionId: "q2" }],
  [{ questionId: "q1", value: null }, { questionId: "q2", value: null }],
  [{ questionId: "q1", value: 1 }, { questionId: "q2", value: [1, null, true] }],
  [{ questionId: "q1", value: true }, { questionId: "q2", value: "A" }],
  [{ questionId: "q1", value: ["A"] }, { questionId: "q2", value: { A: "A" } }],
  [{ questionId: "q1", value: { value: "A" } }, { questionId: "q2", value: [["A"], { v: "A" }] }],
  [{ questionId: "q2", value: ["A", "A", "A", 1, "AB"] }],
  [{ questionId: "q1", value: "A" }, { questionId: "q1", value: "A" }, { questionId: "q2", value: ["A"] }, { questionId: "q2", value: ["A"] }],
  [{ questionId: "q1", value: "A" }, { questionId: "q1", value: "AB" }],
  [{ questionId: "q1", value: "定義にない" }, { questionId: "q2", value: ["定義にない", "1"] }],
  [{ questionId: "q9", value: "A" }, { questionId: "q3", value: "A" }, { value: "A" }, { questionId: null, value: "A" }],
  [{ questionId: "q1", value: "A", extra: 1 }],
];

async function choices() {
  const interviewer = await createStaff("iv");
  const other = await createStaff("other");
  const lonely = await createStaff("lonely");
  const { flowId, offer } = await flowStages();
  const COUNT = 400;
  const applicants = await createApplicants(COUNT, () => new Date(Date.UTC(1997, 0, 1)), (i) => (["sogo", "gino", null] as const)[i % 3]);
  // 担当: 面接官／別の人／担当なし／選考なし
  await prisma.selection.createMany({
    data: applicants.flatMap((a, i) =>
      i % 4 === 3 ? [] : [{ applicant_id: a.id, flow_id: flowId, current_stage_id: offer, assigned_to: [interviewer.id, other.id, null][i % 4] }]
    ),
  });
  const survey = await prisma.survey.create({ data: { title: `追補${input.run}`, questions: QUESTIONS, status: "published" } });
  const otherSurvey = await prisma.survey.create({ data: { title: `追補${input.run}別`, questions: QUESTIONS, status: "published" } });
  let state = 12345;
  const rand = (n: number) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor(state / 65536) % n;
  };
  const valid = () => [
    { questionId: "q1", value: OPTIONS[rand(OPTIONS.length)] },
    { questionId: "q2", value: OPTIONS.filter(() => rand(3) === 0) },
    { questionId: "q3", value: "記述" },
  ];
  await prisma.surveyResponse.createMany({
    data: applicants.map((a, i) => ({
      survey_id: survey.id,
      applicant_id: a.id,
      // 不正な形は、職種区分と担当の組み合わせ（12 通り）のすべてに当たるようにする
      answers: (i < MALFORMED.length * 12 ? MALFORMED[Math.floor(i / 12)] : valid()) as Prisma.InputJsonValue,
    })),
  });
  await prisma.surveyResponse.createMany({
    data: applicants.slice(-50).map((a) => ({ survey_id: otherSurvey.id, applicant_id: a.id, answers: valid() })),
  });

  // 手で数えられる小さいアンケート: 先頭の 12 名（職種区分 3 通り × 担当 4 通りが 1 名ずつ）が、全員 A と回答
  const fixedSurvey = await prisma.survey.create({ data: { title: `追補${input.run}固定`, questions: QUESTIONS, status: "published" } });
  await prisma.surveyResponse.createMany({
    data: applicants.slice(0, 12).map((a) => ({
      survey_id: fixedSurvey.id,
      applicant_id: a.id,
      answers: [{ questionId: "q1", value: "A" }, { questionId: "q2", value: ["A", "AB"] }],
    })),
  });

  const staffs: [string, Staff][] = [
    ["admin both", { id: other.id, role: "admin", position_type_access: "both" }],
    ["admin sogo", { id: other.id, role: "admin", position_type_access: "sogo" }],
    ["recruiter gino", { id: other.id, role: "recruiter", position_type_access: "gino" }],
    ["viewer both", { id: other.id, role: "viewer", position_type_access: "both" }],
    ["interviewer both", { id: interviewer.id, role: "interviewer", position_type_access: "both" }],
    ["interviewer sogo", { id: interviewer.id, role: "interviewer", position_type_access: "sogo" }],
    ["interviewer gino", { id: interviewer.id, role: "interviewer", position_type_access: "gino" }],
    ["interviewer 担当なし", { id: lonely.id, role: "interviewer", position_type_access: "both" }],
  ];
  const results = [];
  for (const [name, staff] of staffs) {
    const where = await prisma.applicant.findMany({
      where: { AND: [accessibleApplicantWhere(staff), { email: { startsWith: prefix } }] },
      select: { id: true },
    });
    const now = await countSurveyChoices(survey.id, staff, QUESTIONS);
    const before: [string, number][] = [];
    const after: [string, number][] = [];
    for (const q of QUESTIONS.filter((q) => q.type !== "text")) {
      for (const option of q.options!) {
        const value = q.type === "multi_choice" ? [option] : option;
        const n = await prisma.surveyResponse.count({
          where: { survey_id: survey.id, applicant: accessibleApplicantWhere(staff), answers: { array_contains: [{ questionId: q.id, value }] } },
        });
        before.push([`${q.id}:${option}`, n]);
        after.push([`${q.id}:${option}`, now.get(choiceCountKey(q.id, option)) ?? 0]);
      }
    }
    const fixed = await countSurveyChoices(fixedSurvey.id, staff, QUESTIONS);
    results.push({
      name,
      whereIds: where.map((r) => r.id).sort(),
      before,
      after,
      fixed: [fixed.get(choiceCountKey("q1", "A")) ?? 0, fixed.get(choiceCountKey("q2", "A")) ?? 0, fixed.get(choiceCountKey("q2", "AB")) ?? 0],
    });
  }
  const admin = staffs[0][1];
  const only = async (type: string) => [
    ...new Set([...(await countSurveyChoices(survey.id, admin, QUESTIONS.filter((q) => q.type === type))).keys()].map((k) => k.split("\u0000")[0])),
  ];
  return {
    results,
    onlySingle: await only("single_choice"),
    onlyMulti: await only("multi_choice"),
    textOnly: (await only("text")).length,
    empty: (await countSurveyChoices(survey.id, admin, [])).size,
  };
}

async function collect(filters: AnalyticsFilters, size: number) {
  const sizes: number[] = [];
  const ids: string[] = [];
  for await (const batch of iterateOfferAndAcceptanceSelections(filters, size)) {
    sizes.push(batch.length);
    ids.push(...batch.map((s) => s.id));
  }
  return { sizes, ids };
}

async function iterate() {
  const { flowId, offer, acceptance, entry } = await flowStages();
  // 1996 年の中だけで作り、期間で他のテストのデータを外す。同じ登録日時の行と、1 ミリ秒だけ違う行を混ぜる
  const base = Date.UTC(1996, 5, 1);
  const applicants = await createApplicants(
    24,
    (i) => new Date(base + (i < 10 ? 0 : i < 14 ? 1 : i < 18 ? -1 : i * 1000)),
    (i) => (["sogo", "gino", null] as const)[i % 3]
  );
  // 24 名のうち 2 名は内定より前のステージ（出ない）
  await prisma.selection.createMany({
    // 選考の作成日時は、本番と同じく応募者の登録日時にそろえる（既存の行はマイグレーションでそう埋めた）
    data: applicants.map((a, i) => ({ applicant_id: a.id, flow_id: flowId, created_at: a.created_at, current_stage_id: i >= 22 ? entry : i % 2 ? offer : acceptance })),
  });
  const year = { from: new Date(Date.UTC(1996, 0, 1)), to: new Date(Date.UTC(1996, 11, 31)) };
  const filtersList: [string, AnalyticsFilters][] = [
    ["期間", year],
    ["期間と総合職", { ...year, positionType: "sogo" }],
    ["期間と技能職", { ...year, positionType: "gino" }],
    ["from と to が同じ日時", { from: new Date(base), to: new Date(base) }],
    ["該当なし", { from: new Date(Date.UTC(1995, 0, 1)), to: new Date(Date.UTC(1995, 0, 2)) }],
  ];
  const boundaries = [];
  for (const [name, filters] of filtersList) {
    const expected = (await getOfferAndAcceptanceSelections(filters)).map((s) => s.id);
    const runs = [];
    for (const size of [1, 2, 3, 7, 10, 11, expected.length || 1, 1000]) runs.push({ size, ...(await collect(filters, size)) });
    boundaries.push({ name, expected, runs });
  }

  // 書き出し中の削除。塊の最後の行（続きの目印）を消しても、続きが欠けない
  const expected = (await getOfferAndAcceptanceSelections(year)).map((s) => s.id);
  const seen: string[] = [];
  let unread: string | undefined;
  let n = 0;
  for await (const batch of iterateOfferAndAcceptanceSelections(year, 3)) {
    seen.push(...batch.map((s) => s.id));
    const tail = batch[batch.length - 1];
    if (n === 0 || n === 1) await prisma.selection.delete({ where: { id: tail.id } });
    if (n === 2) await prisma.applicant.delete({ where: { id: tail.applicant_id } });
    if (n === 3) {
      // まだ読んでいない行を消し、より新しい行を足す（どちらも続きに出ない）
      unread = expected[expected.length - 1];
      await prisma.selection.delete({ where: { id: unread } });
      const [added] = await createApplicants(1, () => new Date(base + 10_000_000));
      await prisma.selection.create({ data: { applicant_id: added.id, flow_id: flowId, created_at: added.created_at, current_stage_id: offer } });
    }
    n++;
  }
  return { boundaries, deletion: { expected: expected.filter((id) => id !== unread), seen } };
}

/** 画面と CSV の HTTP 越しの確認用のデータ */
async function seedPages() {
  const { flowId, offer } = await flowStages();
  const applicants = await createApplicants(2005, () => new Date(Date.UTC(1998, 5, 1)));
  await prisma.selection.createMany({ data: applicants.map((a) => ({ applicant_id: a.id, flow_id: flowId, created_at: a.created_at, current_stage_id: offer })) });
  await prisma.applicant.update({ where: { id: applicants[0].id }, data: { first_name: '=1+1,"行"\r改' } });
  // 自由記述のない（選択式だけの）アンケートに、不正な形の回答を混ぜる
  const survey = await prisma.survey.create({
    data: { title: `追補${input.run}画面`, questions: QUESTIONS.slice(0, 2), status: "published" },
  });
  await prisma.surveyResponse.createMany({
    data: MALFORMED.map((answers, i) => ({ survey_id: survey.id, applicant_id: applicants[i].id, answers: answers as Prisma.InputJsonValue })),
  });
  return { surveyId: survey.id, prefix, responses: MALFORMED.length };
}

const modes = { choices, iterate, "seed-pages": seedPages, cleanup: async () => (await cleanup(), {}) };
modes[input.mode]()
  .then((result) => process.stdout.write(JSON.stringify(result)))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
