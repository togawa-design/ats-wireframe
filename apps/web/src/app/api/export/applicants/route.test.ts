import { beforeEach, describe, expect, it, vi } from "vitest";
import { logPermissionDenied, logSecurityEvent } from "@/lib/security-log";
import { getCurrentStaff } from "@/lib/auth";
import { iterateApplicantsForExport } from "@/lib/analytics";
import { recordAuditLog } from "@/lib/audit-log";
import { GET } from "./route";

vi.mock("@/lib/security-log", () => ({
  logPermissionDenied: vi.fn(),
  logSecurityEvent: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({
  getCurrentStaff: vi.fn(),
}));
vi.mock("@/lib/analytics", () => ({
  iterateApplicantsForExport: vi.fn(),
}));
vi.mock("@/lib/audit-log", () => ({
  recordAuditLog: vi.fn(),
}));
vi.mock("@/lib/rate-limit", async () => (await import("@/lib/rate-limit.mock")).rateLimitMock());

describe("GET /api/export/applicants", () => {
  it("未ログインなら403", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    const res = await GET(new Request("http://localhost/api/export/applicants"));
    expect(res.status).toBe(403);
    expect(recordAuditLog).not.toHaveBeenCalled();
  });

  it("面接官ロールでは403", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "interviewer" } as never);
    const res = await GET(new Request("http://localhost/api/export/applicants"));
    expect(res.status).toBe(403);
  });

  it("権限があればCSVを返し、監査ログにexportを記録する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin" } as never);
    vi.mocked(iterateApplicantsForExport).mockImplementation(async function* () {});

    const res = await GET(new Request("http://localhost/api/export/applicants"));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: "staff-1",
      action: "export",
      targetType: "applicants",
    });
  });
});

describe("GET /api/export/applicants の書き出しの権限", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(iterateApplicantsForExport).mockImplementation(async function* () {});
  });

  it.each(["viewer", "interviewer"])("%s は 403。export の拒否を記録し、データを読まない", async (role) => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role, position_type_access: "both" } as never);

    const res = await GET(new Request("http://localhost/api/export/applicants"));

    expect(res.status).toBe(403);
    expect(logPermissionDenied).toHaveBeenCalledWith({
      staffId: "staff-1",
      permission: "export",
      targetType: "/api/export/applicants",
    });
    expect(iterateApplicantsForExport).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
  });

  it.each(["sogo", "gino"] as const)("職種区分 %s の採用担当は、その区分に絞って書き出す", async (access) => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "recruiter", position_type_access: access } as never);

    const res = await GET(new Request("http://localhost/api/export/applicants"));

    expect(res.status).toBe(200);
    expect(JSON.stringify(vi.mocked(iterateApplicantsForExport).mock.calls[0])).toContain(`"${access}"`);
    expect(logPermissionDenied).not.toHaveBeenCalled();
  });
});

describe("GET /api/export/applicants の書き出しの中身(分割して流す)", () => {
  const applicant = (n: number, extra: object = {}) => ({
    last_name: "架空",
    first_name: `n${n}`,
    email: `n${n}@example.com`,
    applicant_type: "new_graduate",
    hire_type: "new_grad",
    created_at: new Date("2026-01-02T03:04:05Z"),
    school: null,
    selection: null,
    ...extra,
  });
  const HEADER = "\uFEFF姓,名,メールアドレス,学校,応募者区分,新卒/中途,現在のステージ,登録日時";

  function batchesOf(...batches: (object[] | Error)[]) {
    vi.mocked(iterateApplicantsForExport).mockImplementation(async function* () {
      for (const batch of batches) {
        if (batch instanceof Error) throw batch;
        yield batch as never;
      }
    });
  }

  // res.text() は BOM を落とすので、バイト列のまま読む
  const bodyOf = async (res: Response) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(await res.arrayBuffer());

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin" } as never);
  });

  it("0件なら BOM 付きの見出しだけ(末尾に改行なし)", async () => {
    batchesOf();
    expect(await bodyOf(await GET(new Request("http://localhost/api/export/applicants")))).toBe(HEADER);
    expect(logSecurityEvent).not.toHaveBeenCalled();
  });

  it("複数の塊を、区切りの抜け・重なりなくつなぎ、学校・ステージの有無と \\r を扱う", async () => {
    batchesOf(
      [applicant(1, { school: { name: "架空大学" }, selection: { current_stage: { name: "書類選考" } } }), applicant(2)],
      [applicant(3, { first_name: "改\r行" })]
    );

    const lines = (await bodyOf(await GET(new Request("http://localhost/api/export/applicants")))).split("\r\n");

    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(HEADER);
    expect(lines[1]).toMatch(/^架空,n1,n1@example\.com,架空大学,[^,]+,[^,]+,書類選考,2026-01-02T03:04:05\.000Z$/);
    expect(lines[2]).toMatch(/^架空,n2,n2@example\.com,,[^,]+,[^,]+,,2026-01-02T03:04:05\.000Z$/);
    expect(lines[3]).toMatch(/^架空,"改\r行",n3@example\.com,/);
  });

  it.each([
    ["最初の読み取り", [new Error("db down")]],
    ["途中の読み取り", [[applicant(1)], new Error("db down")]],
  ])("%sで失敗したら、ERROR の data.exported(failure)を残して、本文の読み取りがエラーになる", async (_, batches) => {
    batchesOf(...batches);

    const res = await GET(new Request("http://localhost/api/export/applicants"));

    // ヘッダーは先に返っているので、状態コードは 200 のまま、本文が途中でエラーになる
    expect(res.status).toBe(200);
    await expect(res.arrayBuffer()).rejects.toThrow("db down");
    expect(logSecurityEvent).toHaveBeenCalledTimes(1);
    expect(logSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "data.exported",
        result: "failure",
        severity: "ERROR",
        reason: "export_stream_failed",
        staffId: "staff-1",
        targetType: "applicants",
      })
    );
    // 個人の情報をログに入れない
    expect(JSON.stringify(vi.mocked(logSecurityEvent).mock.calls)).not.toContain("example.com");
  });

  it("受け手が中断したら、読み取りをやめる", async () => {
    let closed = false;
    let reads = 0;
    vi.mocked(iterateApplicantsForExport).mockImplementation(async function* () {
      try {
        for (;;) {
          reads += 1;
          yield [applicant(reads)] as never;
        }
      } finally {
        closed = true;
      }
    });

    const reader = (await GET(new Request("http://localhost/api/export/applicants"))).body!.getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();

    expect(closed).toBe(true);
    // 先読みは少しだけ(全件を読み進めない)
    expect(reads).toBeLessThanOrEqual(3);
  });
});

describe("GET /api/export/applicants の回数の制限", () => {
  it("超えたら 429 とメッセージを返し、データを読まない", async () => {
    const { withRateLimit } = await import("@/lib/rate-limit");
    vi.clearAllMocks();
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin", position_type_access: "both" } as never);
    vi.mocked(withRateLimit).mockResolvedValueOnce({ ok: false });

    const res = await GET(new Request("http://localhost/api/export/applicants"));

    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "書き出しの回数の上限に達しました" });
    expect(iterateApplicantsForExport).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
  });
});

describe("GET /api/export/applicants の別サイトからの要求", () => {
  it("Sec-Fetch-Site が cross-site なら 403 で、書き出さず記録もしない", async () => {
    vi.clearAllMocks();
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin" } as never);

    const res = await GET(new Request("http://localhost/api/export/applicants", { headers: { "sec-fetch-site": "cross-site" } }));

    expect(res.status).toBe(403);
    expect(iterateApplicantsForExport).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
  });
});

describe("GET /api/export/applicants の別サイトからの要求", () => {
  const get = (site?: string) => {
    const init = site ? { headers: { "sec-fetch-site": site } } : {};
    return GET(new Request("http://localhost/api/export/applicants", init));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin", position_type_access: "both" } as never);
    vi.mocked(iterateApplicantsForExport).mockImplementation(async function* () {});
  });

  it("cross-site は 403。回数を使わず、記録せず、データを読まない", async () => {
    const { withRateLimit } = await import("@/lib/rate-limit");

    const res = await get("cross-site");

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "この画面から書き出してください" });
    expect(withRateLimit).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
    expect(iterateApplicantsForExport).not.toHaveBeenCalled();
  });

  it.each(["same-origin", "same-site", "none", undefined])("Sec-Fetch-Site が %s なら書き出す", async (site) => {
    expect((await get(site)).status).toBe(200);
  });
});
