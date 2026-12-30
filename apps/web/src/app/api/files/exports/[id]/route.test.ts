import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentStaff } from "@/lib/auth";
import { logPermissionDenied } from "@/lib/security-log";
import { recordAuditLog } from "@/lib/audit-log";
import { withRateLimit } from "@/lib/rate-limit";
import { openExportCsv } from "@/lib/jobs/export-storage";
import { GET } from "./route";

vi.mock("@/lib/prisma", () => ({ prisma: mockDeep<PrismaClient>() }));
vi.mock("@/lib/auth", () => ({ getCurrentStaff: vi.fn() }));
vi.mock("@/lib/security-log", () => ({ logPermissionDenied: vi.fn(), logSecurityEvent: vi.fn() }));
vi.mock("@/lib/audit-log", () => ({ recordAuditLog: vi.fn() }));
vi.mock("@/lib/rate-limit", async () => (await import("@/lib/rate-limit.mock")).rateLimitMock());
vi.mock("@/lib/jobs/export-storage", () => ({ openExportCsv: vi.fn() }));

const db = prisma as unknown as DeepMockProxy<PrismaClient>;
const ID = "11111111-1111-4111-8111-111111111111";
const staff = (extra: object = {}) => ({ id: "staff-1", role: "admin", position_type_access: "both", ...extra });
const job = (extra: object = {}) => ({
  id: ID,
  type: "export_applicants",
  status: "completed",
  created_by: "staff-1",
  scope: { positionType: null },
  file_path: `exports/${ID}.csv`,
  created_at: new Date(1_800_000_000_000),
  started_at: new Date(1_800_000_000_500),
  expires_at: new Date(Date.now() + 60_000),
  ...extra,
});
const cancel = vi.fn();
const stream = () =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode("姓,名"));
      c.close();
    },
  });
const get = (id = ID, headers: Record<string, string> = {}) =>
  GET(new Request(`http://localhost/api/files/exports/${id}`, { headers }), { params: Promise.resolve({ id }) } as never);

/** 開けないときはジョブの画面へ 303 で戻し、理由を付ける */
const expectBack = (res: Response, error: string) => {
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe(`/jobs/${ID}?download_error=${error}`);
};

beforeEach(() => {
  vi.clearAllMocks();
  mockReset(db);
  vi.mocked(getCurrentStaff).mockResolvedValue(staff() as never);
  db.backgroundJob.findUnique.mockResolvedValue(job() as never);
  db.auditLog.findFirst.mockResolvedValue(null);
  vi.mocked(openExportCsv).mockImplementation(async () => stream());
});

describe("GET /api/files/exports/[id]", () => {
  it("作成者には添付で返し（no-store・nosniff）、監査ログ export を残す", async () => {
    const res = await get();

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("姓,名");
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="applicants_1800000000000.csv"');
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: "staff-1",
      action: "export",
      targetType: "applicants",
      targetId: ID,
      afterValue: { kind: "download" },
    });
  });

  it("他人のジョブと存在しないジョブと形の違う ID は、同じ 404", async () => {
    const answers = [];
    for (const found of [job({ created_by: "staff-2" }), null]) {
      db.backgroundJob.findUnique.mockResolvedValue(found as never);
      const res = await get();
      answers.push([res.status, await res.text()]);
    }
    const bad = await get("../etc");
    answers.push([bad.status, await bad.text()]);

    expect(answers[0][0]).toBe(404);
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(openExportCsv).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
    // 他人のジョブだけは記録する
    expect(logPermissionDenied).toHaveBeenCalledTimes(1);
    expect(logPermissionDenied).toHaveBeenCalledWith(expect.objectContaining({ reason: "not_owner" }));
  });

  it("未ログインは /login へ戻し、ジョブを読まない", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);

    const res = await get();

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/login");
    expect(db.backgroundJob.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ["権限が外れた", staff({ role: "viewer" }), {}, "forbidden"],
    ["範囲が狭くなった", staff({ position_type_access: "sogo" }), {}, "scope_changed"],
    ["範囲が広くなった", staff(), { scope: { positionType: "gino" } }, "scope_changed"],
  ])("%s ら開けず、permission.denied を出す", async (_name, who, extra, error) => {
    vi.mocked(getCurrentStaff).mockResolvedValue(who as never);
    db.backgroundJob.findUnique.mockResolvedValue(job(extra) as never);

    expectBack(await get(), error);
    expect(logPermissionDenied).toHaveBeenCalledWith(expect.objectContaining({ staffId: "staff-1", permission: "export" }));
    expect(openExportCsv).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
  });

  it("cross-site は 403（cross_site）で、回数を使わない", async () => {
    expect((await get(ID, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect(logPermissionDenied).toHaveBeenCalledWith(expect.objectContaining({ reason: "cross_site" }));
    expect(withRateLimit).not.toHaveBeenCalled();
    expect(openExportCsv).not.toHaveBeenCalled();
  });

  it.each(["queued", "running", "failed", "cancelled", "paused"])("%s は not_ready", async (status) => {
    db.backgroundJob.findUnique.mockResolvedValue(job({ status, expires_at: null }) as never);

    expectBack(await get(), "not_ready");
    expect(openExportCsv).not.toHaveBeenCalled();
  });

  it("完了でもファイルのパスがなければ deleted", async () => {
    db.backgroundJob.findUnique.mockResolvedValue(job({ file_path: null }) as never);

    expectBack(await get(), "deleted");
    expect(openExportCsv).not.toHaveBeenCalled();
  });

  it("作り始めた後に応募者の削除があれば、ファイルが残っていても渡さない", async () => {
    db.auditLog.findFirst.mockResolvedValue({ id: "d1" } as never);

    expectBack(await get(), "deleted");
    expect(db.auditLog.findFirst.mock.calls[0][0]!.where).toEqual({
      action: "delete_applicant",
      created_at: { gte: new Date(1_800_000_000_500) },
    });
    expect(openExportCsv).not.toHaveBeenCalled();
  });

  it.each([
    ["ちょうど期限", 0, false],
    ["期限を過ぎた", -1, false],
    ["期限の 1ms 前", 1, true],
  ])("%s", async (_name, offset, ok) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      db.backgroundJob.findUnique.mockResolvedValue(job({ expires_at: new Date(Date.now() + offset) }) as never);
      const res = await get();
      if (ok) expect(res.status).toBe(200);
      else expectBack(res, "expired");
    } finally {
      vi.useRealTimers();
    }
  });

  it("ストレージに無ければ deleted で、回数を使わない", async () => {
    vi.mocked(openExportCsv).mockResolvedValue(null);

    expectBack(await get(), "deleted");
    expect(withRateLimit).not.toHaveBeenCalled();
  });

  it("回数の制限を超えたら rate_limited で、ストリームを閉じる", async () => {
    vi.mocked(openExportCsv).mockResolvedValue(new ReadableStream({ cancel }));
    vi.mocked(withRateLimit).mockResolvedValueOnce({ ok: false });

    expectBack(await get(), "rate_limited");
    expect(cancel).toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
  });
});

describe("GET /api/files/exports/[id] のダウンロードの途中の失敗", () => {
  it("読めなくなったら data.exported（export_download_failed、ERROR）を出して、本文の読み取りをエラーにする", async () => {
    const { logSecurityEvent } = await import("@/lib/security-log");
    vi.mocked(openExportCsv).mockImplementation(async () =>
      new ReadableStream<Uint8Array>({
        pull() {
          throw new Error("storage down");
        },
      })
    );

    const res = await get();

    expect(res.status).toBe(200);
    await expect(res.text()).rejects.toThrow();
    expect(logSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: "data.exported", severity: "ERROR", reason: "export_download_failed", jobId: ID })
    );
  });
});
