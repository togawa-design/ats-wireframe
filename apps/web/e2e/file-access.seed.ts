// e2e/file-access.spec.ts 用のデータを作り、作った ID を JSON で標準出力に返す。
// Playwright は Prisma の生成クライアント（ESM）を直接読み込めないため、seed.ts と同じく tsx で別プロセスにする。
// 書き込み先は E2E 用の DB（e2e/database-url.ts）だけ。データはすべて架空。
import { createPrismaClient } from "../src/lib/prisma-client-factory";
import { E2E_DATABASE_URL } from "./database-url";

type Input = {
  run: string;
  lastName: string;
  token: string;
  outboundName: string;
  staff: Record<string, { role: "admin" | "recruiter" | "interviewer" | "viewer"; access: "sogo" | "gino" | "both"; email: string }>;
};

const input = JSON.parse(process.env.FILE_ACCESS_SEED!) as Input;
const prisma = createPrismaClient(E2E_DATABASE_URL);

async function main() {
  const staffIds: Record<string, string> = {};
  for (const [key, { role, access, email }] of Object.entries(input.staff)) {
    const staff = await prisma.staff.create({
      data: { name: key, email, google_id: `pending:${email}`, role, position_type_access: access },
    });
    staffIds[key] = staff.id;
  }

  const flow = await prisma.selectionFlow.findFirstOrThrow({
    where: { is_default: true },
    include: { stages: { orderBy: { order: "asc" } } },
  });
  const applicants: Record<string, { id: string; messageId: string }> = {};
  const targets = { assignedSogo: "sogo", gino: "gino", unset: null } as const;
  for (const [key, positionType] of Object.entries(targets)) {
    const { id } = await prisma.applicant.create({
      data: {
        last_name: input.lastName,
        first_name: key,
        email: `e2e-access-${key}-${input.run}@example.com`,
        position_type: positionType,
        selection: {
          create: {
            flow_id: flow.id,
            current_stage_id: flow.stages[0].id,
            assigned_to: key === "assignedSogo" ? staffIds.interviewer : null,
          },
        },
      },
    });
    await prisma.applicant.update({
      where: { id },
      data: {
        resume_url: `applicants/${id}/resume-1.pdf`,
        photo_url: `applicants/${id}/photo-1.html`,
      },
    });
    const message = await prisma.lineMessage.create({
      data: {
        applicant_id: id,
        direction: "inbound",
        message_type: "image",
        file_url: `line-messages/${id}/in-1.png`,
      },
    });
    applicants[key] = { id, messageId: message.id };
  }

  // 担当あり（総合職）と職種区分が未設定の応募者に、有効な登録トークンを 1 つずつ作る
  const expires_at = new Date(Date.now() + 60 * 60 * 1000);
  await prisma.lineRegistrationToken.createMany({
    data: [
      { token: input.token, applicant_id: applicants.assignedSogo.id, expires_at },
      { token: `${input.token}-unset`, applicant_id: applicants.unset.id, expires_at },
    ],
  });
  // 送った画像（/api/line-images/<名前> の URL で入る）
  const sent = await prisma.lineMessage.create({
    data: {
      applicant_id: applicants.unset.id,
      direction: "outbound",
      message_type: "image",
      file_url: `http://localhost:3100/api/line-images/${input.outboundName}`,
    },
  });

  const richMenu = await prisma.richMenu.create({
    data: { name: `権限確認${input.run}`, chat_bar_text: "メニュー", layout: "one", areas: [] },
  });
  await prisma.richMenu.update({
    where: { id: richMenu.id },
    data: { image_url: `rich-menus/${richMenu.id}/1.png` },
  });

  // 紐付けの確認用の応募者（2 人）と、未使用のトークン
  for (const [name, tokens] of [
    ["register", [`${input.token}-reg1`, `${input.token}-reg2`]],
    ["register2", [`${input.token}-reg3`]],
  ] as const) {
    const { id } = await prisma.applicant.create({
      data: {
        last_name: input.lastName,
        first_name: name,
        email: `e2e-access-${name}-${input.run}@example.com`,
      },
    });
    await prisma.lineRegistrationToken.createMany({
      data: tokens.map((t) => ({ token: t, applicant_id: id, expires_at })),
    });
  }

  process.stdout.write(
    JSON.stringify({ applicants, sentMessageId: sent.id, richMenuId: richMenu.id })
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
