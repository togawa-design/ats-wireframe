import { randomUUID } from "node:crypto";
import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 状態の入口が返す画面の版（ADR-0004）。ビルドのたびに作る乱数にし、コミットの値を出さない
  env: {
    MAINTENANCE_BUILD_ID: randomUUID(),
  },
  // 社内向け管理画面のため常に最新データを表示したい。Cache Components(PPR)の
  // 静的キャッシュ前提モデルは有効化せず、素のSSR(動的レンダリング)で統一する。
  experimental: {
    // ビルド/起動のたびにセキュリティアップグレード通知でCI・E2Eが止まるため一時的に無効化。
    // 本体のアップグレード対応はissue #47で別途追跡する。
    agentUpgrade: false,
    // 受け付ける本文の上限。一番大きいのは LINE に送る画像（10 MB、line-actions.ts）と書類（5 MB）で、
    // フォームの分を足して余裕を持たせる。Server Action の既定は 1 MB で、このままだと大きいファイルが届かない。
    // proxy は本文を複製し、上限を超えた分は黙って切れる（proxyClientMaxBodySize.md）ので、同じ値にそろえる（ADR-0004）
    serverActions: {
      bodySizeLimit: "12mb",
    },
    proxyClientMaxBodySize: "12mb",
  },
  turbopack: {
    root: path.join(__dirname),
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
