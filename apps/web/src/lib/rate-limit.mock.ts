// テスト用: withRateLimit を「制限にかからない」ものとして動かし、監査ログは recordAuditLog（モック）に渡す。
// 使い方: vi.mock("@/lib/rate-limit", async () => (await import("@/lib/rate-limit.mock")).rateLimitMock());
import { vi } from "vitest";

export async function rateLimitMock() {
  const { prisma } = await import("@/lib/prisma");
  const { recordAuditLog } = await import("@/lib/audit-log");
  return {
    RATE_RULES: { lineBroadcast: { action: "line_send" }, lineDirect: { action: "line_send" }, export: { action: "export" } },
    RATE_LIMIT_MESSAGE: {
      line_broadcast: "短い間に続けて送信しています",
      line_direct: "短い間に続けて送信しています",
      export: "書き出しの回数の上限に達しました",
    },
    withRateLimit: vi.fn(
      async (
        staff: { id: string },
        rule: { action: string },
        run: (tx: unknown) => Promise<unknown>,
        audit: (value: unknown) => Record<string, unknown> | null
      ) => {
        const value = await run(prisma);
        const params = audit(value);
        if (params) await recordAuditLog({ staffId: staff.id, action: rule.action, ...params } as never);
        return { ok: true, value };
      }
    ),
  };
}
