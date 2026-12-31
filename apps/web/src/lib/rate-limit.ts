import "server-only";
import type { AuditAction, Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { auditLogData, logAuditEvent } from "@/lib/audit-log";
import { logSecurityEvent } from "@/lib/security-log";

type Staff = { id: string; role: string };

/** 回数の制限（security.html のレート制限）。監査ログの行を数える */
type RateRule = {
  /** 制限の名前（ログの reason・ロックの鍵に使う） */
  name: "line_broadcast" | "line_direct" | "export";
  action: AuditAction;
  /** 数える監査ログの target_type。省略したら action だけで数える */
  targetTypes?: string[];
  windowMs: number;
  limit: (staff: Staff) => number;
};

export const RATE_RULES = {
  /** LINE の一斉送信（アンケートの送信・リマインドを含む）: 1 回/分（管理者は 3 回/分） */
  lineBroadcast: {
    name: "line_broadcast",
    action: "line_send",
    targetTypes: ["LineBroadcast", "Survey"],
    windowMs: 60_000,
    limit: (staff) => (staff.role === "admin" ? 3 : 1),
  },
  /**
   * 応募者詳細からの 1 対 1 の送信: 30 回/分。security.html の一斉送信の枠とは別に数える
   * （応募者を変えながら繰り返して、実質の一斉送信にならないように）
   */
  lineDirect: {
    name: "line_direct",
    action: "line_send",
    targetTypes: ["Applicant"],
    windowMs: 60_000,
    limit: () => 30,
  },
  /** データの書き出し（応募者・内定者の CSV）: 10 回/時。export の監査ログはすべて数える（数え漏れを防ぐ） */
  export: {
    name: "export",
    action: "export",
    windowMs: 60 * 60_000,
    limit: () => 10,
  },
} satisfies Record<string, RateRule>;

type AuditParams = Omit<Parameters<typeof auditLogData>[0], "staffId" | "action">;

/**
 * 回数の制限を確かめ、超えていなければ監査ログを書いてから run を同じトランザクションで実行する。
 * 判定と記録は、担当者ごとのロックで直列にする（同時の要求ですり抜けないように）。
 * 処理の前に記録するので、途中で止まっても「誰が始めたか」は残る。
 * 超えていれば何もせず { ok: false } を返し、rate.limited を構造化ログに出す。
 */
/**
 * トランザクションの上限。run で送信先を確保する（アンケートで数万行を書く）ので、Prisma の既定の 5 秒では足りない。
 * 4 万件の確保は手元で 2〜3 秒、まれに十数秒かかった
 */
const TX_TIMEOUT_MS = 60_000;

export async function withRateLimit<T>(
  staff: Staff,
  rule: RateRule,
  run: (tx: Prisma.TransactionClient) => Promise<T>,
  /** 監査ログの内容。null を返すと何も書かない（回数も使わない。送る相手が 0 件のときなど） */
  audit: (value: T) => AuditParams | null,
  /**
   * ロックを取った後、回数を数える前に確かめること。値を返したら、数えず・run も監査ログも行わずにそれを返す
   * （一斉送信の重複の確認。同時の要求ですり抜けず、回数の上限より先に知らせる）
   */
  precheck?: (tx: Prisma.TransactionClient) => Promise<T | null>
): Promise<{ ok: true; value: T } | { ok: false }> {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`rate:${rule.name}:${staff.id}`}))`;
    const early = precheck ? await precheck(tx) : null;
    if (early !== null) return { ok: true as const, value: early, params: null };
    const used = await tx.auditLog.count({
      where: {
        staff_id: staff.id,
        action: rule.action,
        ...(rule.targetTypes ? { target_type: { in: rule.targetTypes } } : {}),
        created_at: { gte: new Date(Date.now() - rule.windowMs) },
      },
    });
    if (used >= rule.limit(staff)) return { ok: false as const };
    const value = await run(tx);
    const params = audit(value);
    if (params) await tx.auditLog.create({ data: await auditLogData({ ...params, staffId: staff.id, action: rule.action }) });
    return { ok: true as const, value, params };
  }, { maxWait: 10_000, timeout: TX_TIMEOUT_MS });

  if (!result.ok) {
    await logSecurityEvent({
      event: "rate.limited",
      result: "failure",
      reason: rule.name,
      message: "回数の制限を超えたため断りました",
      staffId: staff.id,
    });
    return result;
  }
  if (result.params) await logAuditEvent({ ...result.params, staffId: staff.id, action: rule.action });
  return { ok: true, value: result.value };
}

export const RATE_LIMIT_MESSAGE = {
  line_broadcast: "短い間に続けて送信しています。1 分ほど待ってから、もう一度送信してください",
  line_direct: "短い間に続けて送信しています。少し待ってから、もう一度送信してください",
  export: "書き出しの回数の上限（1 時間に 10 回）に達しました。時間をおいてから、もう一度お試しください",
} as const;
