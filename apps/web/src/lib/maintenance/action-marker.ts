/**
 * proxy がメンテナンスで止めた Server Action の応答の本文（ADR-0004 の 6 節「実装で決めたこと」3）。
 * サーバー（response.ts）と画面（guard.ts）の両方で使うので、ほかを読み込まない小さなファイルに置く。
 * Next.js は、Server Action の応答が 4xx・5xx で Content-Type がちょうど `text/plain` のとき、本文を例外の文にする。
 * charset を付けられないので ASCII だけにする。
 */
export const MAINTENANCE_ACTION_MESSAGE = "ats-maintenance";
