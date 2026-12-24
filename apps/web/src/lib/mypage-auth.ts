import "server-only";
import { prisma } from "@/lib/prisma";
import { verifyLiffIdToken } from "@/lib/line/verify-id-token";
import { logAuthFailed } from "@/lib/security-log";

/** マイページAPIのリクエストから、Authorization: Bearer <LIFF ID Token> を検証して応募者を取得する。 */
export async function getApplicantFromRequest(request: Request) {
  const authHeader = request.headers.get("authorization") ?? "";
  const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : null;
  if (!idToken) {
    await logAuthFailed({ reason: "missing_token", targetType: "mypage" });
    return null;
  }

  let lineUserId: string;
  try {
    lineUserId = await verifyLiffIdToken(idToken);
  } catch {
    await logAuthFailed({ reason: "invalid_liff_token", targetType: "mypage" });
    return null;
  }

  const applicant = await prisma.applicant.findUnique({
    where: { line_user_id: lineUserId },
    include: {
      school: true,
      selection: {
        include: {
          current_stage: true,
          flow: { include: { stages: { orderBy: { order: "asc" } } } },
        },
      },
    },
  });
  if (!applicant) {
    // LINE のトークンは正しいが、応募者として登録されていない
    await logAuthFailed({ reason: "applicant_not_found", targetType: "mypage" });
    return null;
  }
  return applicant;
}
