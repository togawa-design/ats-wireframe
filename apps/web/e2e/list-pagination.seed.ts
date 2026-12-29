// e2e/list-pagination.spec.ts 用のデータの作成と後片付け。結果は JSON で標準出力に返す。
// 書き込み先は E2E 用の DB（e2e/database-url.ts）だけ。データはすべて架空。
// ほかのテストの一覧の 1 ページ目を押し出さないように、日時はすべて過去（2000 年）にする。
import { createPrismaClient } from "../src/lib/prisma-client-factory";
import { E2E_DATABASE_URL } from "./database-url";
import { E2E_STAFF_EMAIL } from "./global-setup";

type Input = { run: string } & ({ mode: "seed"; target: "applicants" | "interviews" | "offers" } | { mode: "cleanup" });

const input = JSON.parse(process.env.LIST_PAGINATION_SEED!) as Input;
const prisma = createPrismaClient(E2E_DATABASE_URL);
const OLD = Date.UTC(2000, 0, 1);

async function main() {
  const lastName = `送り${input.run}`;

  if (input.mode === "cleanup") {
    const mine = { applicant: { last_name: lastName } };
    await prisma.interview.deleteMany({ where: { selection: mine } });
    await prisma.selection.deleteMany({ where: mine });
    await prisma.applicantTag.deleteMany({ where: mine });
    await prisma.applicant.deleteMany({ where: { last_name: lastName } });
    await prisma.tag.deleteMany({ where: { name: { startsWith: `送りタグ${input.run}` } } });
    const flows = { flow: { name: `送りフロー${input.run}` } };
    await prisma.selectionStage.deleteMany({ where: flows });
    await prisma.selectionFlow.deleteMany({ where: { name: `送りフロー${input.run}` } });
    return {};
  }

  if (input.target === "offers") {
    // 内定のステージの応募者を 51 人（集計期間を 2000-01-01 にすると、このテストの人だけになる）
    // E2E の既定のフローには内定のステージが無いので、このテスト専用のフロー（使わない設定）を作る
    const flow = await prisma.selectionFlow.create({
      data: {
        name: `送りフロー${input.run}`,
        is_default: false,
        is_active: false,
        stages: { create: [{ name: "内定", order: 1, stage_type: "offer" }] },
      },
      include: { stages: true },
    });
    const offerStage = flow.stages[0];
    for (let i = 0; i < 51; i++) {
      await prisma.applicant.create({
        data: {
          last_name: lastName,
          first_name: `o${String(i).padStart(2, "0")}`,
          email: `e2e-page-offer-${input.run}-${i}@example.com`,
          created_at: new Date(OLD + (i < 5 ? 0 : i) * 1000),
          selection: { create: { flow_id: flow.id, current_stage_id: offerStage.id } },
        },
      });
    }
    return {};
  }

  if (input.target === "interviews") {
    const flow = await prisma.selectionFlow.findFirstOrThrow({
      where: { is_default: true },
      include: { stages: { orderBy: { order: "asc" } } },
    });
    const staff = await prisma.staff.findUniqueOrThrow({ where: { email: E2E_STAFF_EMAIL } });
    const applicant = await prisma.applicant.create({
      data: {
        last_name: lastName,
        first_name: "面接",
        email: `e2e-page-interview-${input.run}@example.com`,
        created_at: new Date(OLD),
        selection: { create: { flow_id: flow.id, current_stage_id: flow.stages[0].id } },
      },
      include: { selection: true },
    });
    await prisma.interview.createMany({
      data: Array.from({ length: 51 }, (_, i) => ({
        selection_id: applicant.selection!.id,
        stage_id: flow.stages[0].id,
        interviewer_id: staff.id,
        // 同じ日時の行がページの境目をまたいでも、抜けや重なりが出ないことを見る
        scheduled_at: new Date(OLD + (i < 5 ? 0 : i) * 60_000),
      })),
    });
    return {};
  }

  const staff = await prisma.staff.findUniqueOrThrow({ where: { email: E2E_STAFF_EMAIL } });
  const tags = [];
  for (const suffix of ["a", "b"]) {
    tags.push(await prisma.tag.create({ data: { name: `送りタグ${input.run}${suffix}`, color: "#888888", created_by: staff.id } }));
  }
  for (let i = 0; i < 55; i++) {
    await prisma.applicant.create({
      data: {
        last_name: lastName,
        first_name: `n${String(i).padStart(2, "0")}`,
        email: `e2e-page-${input.run}-${i}@example.com`,
        // 半分は同じ登録日時（id の順で並びが決まること）
        created_at: new Date(OLD + (i < 30 ? 0 : i) * 1000),
        tags: { create: [{ tag_id: tags[i % 2].id }] },
      },
    });
  }
  // 絞り込みの外の行（この行の id を cursor にしても起点にしないことを見る）
  const outside = await prisma.applicant.create({
    data: {
      last_name: lastName,
      first_name: "タグなし",
      email: `e2e-page-${input.run}-outside@example.com`,
      created_at: new Date(OLD + 10_000),
    },
  });
  const oldest = await prisma.applicant.findFirstOrThrow({
    where: { last_name: lastName, tags: { some: {} } },
    orderBy: [{ created_at: "asc" }, { id: "asc" }],
  });
  return { tagIds: tags.map((t) => t.id), outsideId: outside.id, oldestId: oldest.id };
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
