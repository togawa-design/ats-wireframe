// E2E専用の最小シード。テスト用Staff以外のマスターデータは各specが必要に応じて作る。
import { createPrismaClient } from "../src/lib/prisma-client-factory";
import { E2E_STAFF_EMAIL } from "./global-setup";

// 書き込み先がローカルの DB であることを確かめる。共有の DB や、プロキシ経由の本番に
// 管理者のテスト用スタッフを作らないため（直接 `npx tsx e2e/seed.ts` を実行したときも含む）。
const target = process.env.DATABASE_URL ?? "";
const host = (() => {
  try {
    return new URL(target).hostname;
  } catch {
    return "";
  }
})();
if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) {
  throw new Error("E2E の seed はローカルの DB（localhost）にだけ書き込みます。DATABASE_URL の接続先を確かめてください");
}

const prisma = createPrismaClient(target);

async function main() {
  await prisma.staff.upsert({
    where: { email: E2E_STAFF_EMAIL },
    update: {},
    create: {
      name: "E2Eテストスタッフ",
      email: E2E_STAFF_EMAIL,
      google_id: "pending:e2e",
      role: "admin",
      position_type_access: "both",
    },
  });

  // 応募者登録時にSelectionを自動作成するため、デフォルト選考フローが必要。
  const defaultFlowName = "E2Eテストフロー";
  const existingFlow = await prisma.selectionFlow.findFirst({
    where: { name: defaultFlowName },
  });
  if (!existingFlow) {
    await prisma.selectionFlow.create({
      data: {
        name: defaultFlowName,
        is_default: true,
        is_active: true,
        stages: {
          create: [
            { name: "エントリー", order: 1, stage_type: "entry" },
            { name: "書類選考", order: 2, stage_type: "screening" },
            { name: "1次面接", order: 3, stage_type: "interview_1st" },
          ],
        },
      },
    });
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
