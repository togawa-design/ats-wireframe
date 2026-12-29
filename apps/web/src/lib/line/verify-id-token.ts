import "server-only";

const E2E_TEST_PREFIX = "e2e:";

/**
 * LIFF ID TokenをLINEの検証エンドポイントで検証し、本人のLINE UserIdを取得する
 * (FR002 マイページ・FR036 アンケート・FR030 登録)。
 * クライアントが申告するUserIdはそのまま信用せず、ID Tokenの署名検証(LINE側)を必ず経由する。
 *
 * E2Eテスト環境(FIREBASE_AUTH_EMULATOR_HOSTが設定されている)では実際のLINEサーバーを
 * 呼べないため、`e2e:`で始まるトークンに限りそのままUserIdとして信頼する。本番では
 * FIREBASE_AUTH_EMULATOR_HOSTが設定されていないためこの分岐には入らない。設定を誤っても、
 * Cloud Run の上(K_SERVICE がある)では入らない。
 */
export async function verifyLiffIdToken(idToken: string): Promise<string> {
  // Cloud Run の上（K_SERVICE がある）では、設定を誤っても E2E 用の分岐に入らない
  if (
    process.env.FIREBASE_AUTH_EMULATOR_HOST &&
    !process.env.K_SERVICE &&
    idToken.startsWith(E2E_TEST_PREFIX)
  ) {
    return idToken.slice(E2E_TEST_PREFIX.length);
  }

  const channelId = process.env.LINE_LOGIN_CHANNEL_ID;
  if (!channelId) throw new Error("LINE_LOGIN_CHANNEL_ID が設定されていません");

  const res = await fetch("https://api.line.me/oauth2/v2.1/verify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id_token: idToken, client_id: channelId }),
  });
  if (!res.ok) throw new Error("LINEログインの検証に失敗しました");

  const data = (await res.json()) as { sub?: string };
  if (!data.sub) throw new Error("LINEログインの検証に失敗しました");
  return data.sub;
}
