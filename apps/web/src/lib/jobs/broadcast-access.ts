import "server-only";
import type { BackgroundJob } from "@/generated/prisma/client";
import { canSendLine, isRestrictedToOwnApplicants, restrictedPositionType } from "@/lib/permissions";
import { isLineJobType } from "./line-job-types";

type Staff = Parameters<typeof restrictedPositionType>[0] & { id: string };

/**
 * LINE で送るジョブ（一斉送信・アンケートの送信・リマインド）を見て・操作してよいか。
 * LINE を送れる人（管理者・採用担当）のうち、作成した本人か、見てよい応募者が限られていない人
 * （送信履歴の見え方と同じ。限られている人は自分の分だけ）。
 */
export function canAccessBroadcastJob(staff: Staff, job: Pick<BackgroundJob, "type" | "created_by">): boolean {
  if (!isLineJobType(job.type) || !canSendLine(staff)) return false;
  if (job.created_by === staff.id) return true;
  return !isRestrictedToOwnApplicants(staff) && restrictedPositionType(staff) === null;
}
