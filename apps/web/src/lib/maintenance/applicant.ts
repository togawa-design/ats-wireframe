/**
 * 応募者の画面（LIFF）での、メンテナンス中の応答の見分け方（画面の仕様 7.3 節）。
 * API は 503 と `{ error, code: "maintenance" }` を返す。画面は `code` を見て、赤いエラーではなく通常の文字で案内する。
 */

/** メンテナンス中で処理できなかったことを表す例外。message は API の文（終了予定を含む） */
export class ApplicantMaintenanceError extends Error {
  readonly code = "maintenance";
  constructor(message: string) {
    super(message);
    this.name = "ApplicantMaintenanceError";
  }
}

export const APPLICANT_MAINTENANCE_FALLBACK =
  "ただいまメンテナンス中です。時間をおいて、もう一度お試しください。";

export function isApplicantMaintenanceError(e: unknown): e is ApplicantMaintenanceError {
  return e instanceof ApplicantMaintenanceError;
}

/** 応答が失敗なら例外にする。メンテナンス中なら ApplicantMaintenanceError、それ以外は今までどおりの Error */
export async function throwIfFailed(res: Response, fallback: string): Promise<void> {
  if (res.ok) return;
  const body: { error?: unknown; code?: unknown } = await res.json().catch(() => ({}));
  const message = typeof body.error === "string" ? body.error : undefined;
  if (res.status === 503 && body.code === "maintenance") {
    throw new ApplicantMaintenanceError(message ?? APPLICANT_MAINTENANCE_FALLBACK);
  }
  throw new Error(message ?? fallback);
}
