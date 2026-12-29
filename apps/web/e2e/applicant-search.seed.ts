// e2e/applicant-search.spec.ts 用のデータの作成・氏名の更新・後片付け。結果は JSON で標準出力に返す。
// 書き込み先は E2E 用の DB（e2e/database-url.ts）だけ。データはすべて架空。
import { createPrismaClient } from "../src/lib/prisma-client-factory";
import { E2E_DATABASE_URL } from "./database-url";

type Input = { run: string } & ({ mode: "seed" } | { mode: "rename"; id: string } | { mode: "cleanup" });

const input = JSON.parse(process.env.APPLICANT_SEARCH_SEED!) as Input;
const prisma = createPrismaClient(E2E_DATABASE_URL);
// このテストの応募者は、すべてメールがこの接頭辞（後片付けに使う）
const prefix = `e2e-search-${input.run}-`;

async function main() {
  if (input.mode === "cleanup") {
    const mine = { applicant: { email: { startsWith: prefix } } };
    await prisma.selection.deleteMany({ where: mine });
    await prisma.applicant.deleteMany({ where: { email: { startsWith: prefix } } });
    return {};
  }

  if (input.mode === "rename") {
    const updated = await prisma.applicant.update({
      where: { id: input.id },
      data: { last_name: `改姓${input.run}`, email: `${prefix}renamed@example.com` },
    });
    return { returnedKeys: Object.keys(updated) };
  }

  const flow = await prisma.selectionFlow.findFirstOrThrow({
    where: { is_default: true },
    include: { stages: { orderBy: { order: "asc" } } },
  });
  const create = (key: string, lastName: string, firstName: string, extra: { last_name_kana?: string } = {}) =>
    prisma.applicant.create({
      data: {
        last_name: lastName,
        first_name: firstName,
        email: `${prefix}${key}@example.com`,
        ...extra,
        selection: { create: { flow_id: flow.id, current_stage_id: flow.stages[0].id } },
      },
    });

  const person = await create("Person", `架空${input.run}`, "太郎", { last_name_kana: `カクウ${input.run}` });
  await create("latin", `Kaku${input.run}`, "Hanako");
  await create("wide", `全角${input.run}`, "ＡＢＣ");
  await create("symbol", `記号${input.run}`, "a%b_c\\d");
  await create("plain", `記号${input.run}`, "aXbYcZd");

  // 画面・API に渡る応募者のデータのキー（検索専用の列が混ざらないこと）
  const found = await prisma.applicant.findUniqueOrThrow({ where: { id: person.id } });
  const related = await prisma.selection.findFirstOrThrow({
    where: { applicant_id: person.id },
    include: { applicant: true },
  });
  // 明示して選べば読める（DB には値が入っている）
  const stored = await prisma.applicant.findUniqueOrThrow({
    where: { id: person.id },
    select: { search_name: true, search_email: true },
  });
  return {
    personId: person.id,
    returnedKeys: [person, found, related.applicant].map((row) => Object.keys(row)),
    stored,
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
