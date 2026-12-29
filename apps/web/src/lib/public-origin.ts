import "server-only";
import { headers } from "next/headers";

/**
 * 外から見たこのアプリの origin（例: https://ats.example.com）。LINE のサーバーに渡す URL に使う。
 * PUBLIC_APP_ORIGIN があればそれを使う（本番はこちらを設定する）。無ければリクエストの Host から作る（開発・E2E）。
 */
export async function publicAppOrigin(): Promise<string> {
  const configured = process.env.PUBLIC_APP_ORIGIN?.replace(/\/+$/, "");
  if (configured) return configured;
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host");
  if (!host) throw new Error("アプリの URL が分かりません（PUBLIC_APP_ORIGIN を設定してください）");
  const protocol = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
  return `${protocol}://${host}`;
}
