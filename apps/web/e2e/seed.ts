// E2E専用の最小シード。テスト用Staff以外のマスターデータは各specが必要に応じて作る。
import { createPrismaClient } from "../src/lib/prisma-client-factory";
import { E2E_DATABASE_URL } from "./database-url";
import { E2E_STAFF_EMAIL } from "./global-setup";

// 書き込み先は E2E 用の DB（e2e/database-url.ts）だけ。シェルや .env の DATABASE_URL は読まない
// （直接 `npx tsx e2e/seed.ts` を実行したときも、開発用・本番の DB に管理者のテスト用スタッフを作らない）。
// 念のため、接続先がローカルで、?host= で別の場所に向けていないことも確かめる。
// ただし 127.0.0.1 で待ち受ける Cloud SQL Auth Proxy は見分けられないので、E2E_DATABASE_URL に本番を入れないこと。
const target = E2E_DATABASE_URL;
const parsed = (() => {
  try {
    return new URL(target);
  } catch {
    return undefined;
  }
})();
if (!parsed || !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) || parsed.searchParams.has("host")) {
  throw new Error("E2E の seed はローカルの DB にだけ書き込みます。E2E_DATABASE_URL の接続先を確かめてください");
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
