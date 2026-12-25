// E2E が使う DB の接続先。e2e/docker-compose.yml のローカルの PostgreSQL（5433）を指す。
// シェルや .env の DATABASE_URL（開発用・本番の DB かもしれない）は使わない。
// 別の使い捨ての DB（npx prisma dev など）で動かすときだけ、E2E_DATABASE_URL で差し替える。
export const E2E_DATABASE_URL =
  process.env.E2E_DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5433/ats_e2e?schema=public";
