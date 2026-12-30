import "server-only";
import { OAuth2Client } from "google-auth-library";
import { jobsEnv } from "./config";

const client = new OAuth2Client();
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

/**
 * ワーカー・掃除役の経路を呼んだのが、決まったサービスアカウントの OIDC トークンかを確かめる（ADR-0003）。
 * audience と呼び出し元は設定値と完全に一致させ、リクエストの Host などからは組み立てない。設定がなければ拒否する。
 * 失敗の理由は短い分類で返す（トークンの中身はログに出さない）。
 */
export async function verifyJobsCaller(
  request: Request
): Promise<{ ok: true } | { ok: false; reason: "not_configured" | "token_missing" | "token_invalid" | "caller_mismatch" }> {
  const audience = jobsEnv("JOBS_OIDC_AUDIENCE");
  const caller = jobsEnv("JOBS_INVOKER_SERVICE_ACCOUNT");
  if (!audience || !caller) return { ok: false, reason: "not_configured" };

  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([A-Za-z0-9._-]+)$/.exec(header);
  if (!match) return { ok: false, reason: "token_missing" };

  let payload;
  try {
    // 署名・有効期限・audience をここで確かめる
    const ticket = await client.verifyIdToken({ idToken: match[1], audience });
    payload = ticket.getPayload();
  } catch {
    return { ok: false, reason: "token_invalid" };
  }
  if (!payload || !payload.iss || !GOOGLE_ISSUERS.has(payload.iss)) return { ok: false, reason: "token_invalid" };
  if (payload.email !== caller || payload.email_verified !== true) return { ok: false, reason: "caller_mismatch" };
  return { ok: true };
}
