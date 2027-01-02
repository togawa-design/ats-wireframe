import { beforeEach, describe, expect, it, vi } from "vitest";
import { logPermissionDenied } from "@/lib/security-log";
import { getCurrentStaff } from "@/lib/auth";
import { iterateOfferAndAcceptanceSelections } from "@/lib/analytics";
import { recordAuditLog } from "@/lib/audit-log";
import { POST } from "./route";

vi.mock("@/lib/security-log", () => ({
  logPermissionDenied: vi.fn(),
  logSecurityEvent: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({
  getCurrentStaff: vi.fn(),
}));
vi.mock("@/lib/analytics", async () => {
  const actual = await vi.importActual<typeof import("@/lib/analytics")>("@/lib/analytics");
  return {
    ...actual,
    iterateOfferAndAcceptanceSelections: vi.fn(),
    countOfferAndAcceptanceSelections: vi.fn(async () => 0),
  };
});
vi.mock("@/lib/audit-log", () => ({
  recordAuditLog: vi.fn(),
}));
vi.mock("@/lib/rate-limit", async () => (await import("@/lib/rate-limit.mock")).rateLimitMock());

const KEY = "22222222-2222-4222-8222-222222222222";
/** 画面のフォームと同じ形の POST */
function makeRequest(fields: Record<string, string> = {}, init: { headers?: Record<string, string> } = {}) {
  const body = new FormData();
  body.set("idempotency_key", KEY);
  for (const [name, value] of Object.entries(fields)) body.set(name, value);
  return new Request("http://localhost/api/export/offers", { method: "POST", body, ...init });
}

describe("POST /api/export/offers", () => {
  it("未ログインなら403", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    const res = await POST(makeRequest());
    expect(res.status).toBe(403);
    expect(recordAuditLog).not.toHaveBeenCalled();
  });

  it("権限があればCSVを返し、監査ログにexportを記録する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin" } as never);
    vi.mocked(iterateOfferAndAcceptanceSelections).mockImplementation(async function* () {});

    const res = await POST(makeRequest());

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: "staff-1",
      action: "export",
      targetType: "offers",
    });
  });

  it("フォームの from/to を集計期間としてiterateOfferAndAcceptanceSelectionsに渡す(FR103)", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin" } as never);
    vi.mocked(iterateOfferAndAcceptanceSelections).mockImplementation(async function* () {});

    await POST(makeRequest({ from: "2026-01-01", to: "2026-03-31" }));

    expect(iterateOfferAndAcceptanceSelections).toHaveBeenCalledWith({
      positionType: null,
      from: new Date("2026-01-01T00:00:00.000+09:00"),
      to: new Date("2026-03-31T23:59:59.999+09:00"),
    });
  });

  it("from/toが無ければundefinedを渡す", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin" } as never);
    vi.mocked(iterateOfferAndAcceptanceSelections).mockImplementation(async function* () {});

    await POST(makeRequest());

    expect(iterateOfferAndAcceptanceSelections).toHaveBeenCalledWith({
      positionType: null,
      from: undefined,
      to: undefined,
    });
  });
});

describe("POST /api/export/offers の書き出しの権限", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(iterateOfferAndAcceptanceSelections).mockImplementation(async function* () {});
  });

  it.each(["viewer", "interviewer"])("%s は 403。export の拒否を記録し、データを読まない", async (role) => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role, position_type_access: "both" } as never);

    const res = await POST(makeRequest());

    expect(res.status).toBe(403);
    expect(logPermissionDenied).toHaveBeenCalledWith({
      staffId: "staff-1",
      permission: "export",
      targetType: "/api/export/offers",
    });
    expect(iterateOfferAndAcceptanceSelections).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
  });

  it.each(["sogo", "gino"] as const)("職種区分 %s の採用担当は、その区分に絞って書き出す", async (access) => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "recruiter", position_type_access: access } as never);

    const res = await POST(makeRequest());

    expect(res.status).toBe(200);
    expect(JSON.stringify(vi.mocked(iterateOfferAndAcceptanceSelections).mock.calls[0])).toContain(`"${access}"`);
    expect(logPermissionDenied).not.toHaveBeenCalled();
  });
});

describe("POST /api/export/offers の中身", () => {
  beforeEach(() => vi.clearAllMocks());

  const selection = (name: string) => ({
    applicant: { last_name: name, first_name: "花子", email: `${name}@example.com`, school: null },
    current_stage: { name: "内定" },
    assignee: { name: "担当A" },
  });

  it("塊ごとに読んだ行を、見出しのあとに続けて書き出す", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin" } as never);
    vi.mocked(iterateOfferAndAcceptanceSelections).mockImplementation(async function* () {
      yield [selection("山田")] as never;
      yield [selection("佐藤")] as never;
    });

    const res = await POST(makeRequest());
    const text = await res.text();

    expect(text.replace(/^\uFEFF/, "").split("\r\n")).toEqual([
      "姓,名,メールアドレス,学校,ステージ,担当者",
      "山田,花子,山田@example.com,,内定,担当A",
      "佐藤,花子,佐藤@example.com,,内定,担当A",
    ]);
  });

  it("途中で読めなくなったら、ERROR のログを出してストリームをエラーにする", async () => {
    const { logSecurityEvent } = await import("@/lib/security-log");
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin" } as never);
    vi.mocked(iterateOfferAndAcceptanceSelections).mockImplementation(async function* () {
      yield [selection("山田")] as never;
      throw new Error("db down");
    });

    const res = await POST(makeRequest());

    await expect(res.text()).rejects.toThrow();
    expect(logSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: "data.exported", result: "failure", severity: "ERROR", reason: "export_stream_failed", targetType: "offers" })
    );
  });
});

describe("POST /api/export/offers の回数の制限", () => {
  it("超えたら分析の画面に戻して理由を出し、データを読まない", async () => {
    const { withRateLimit } = await import("@/lib/rate-limit");
    vi.clearAllMocks();
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin", position_type_access: "both" } as never);
    vi.mocked(withRateLimit).mockResolvedValueOnce({ ok: false });

    const res = await POST(makeRequest());

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/analytics?export_error=rate_limited");
    expect(iterateOfferAndAcceptanceSelections).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
  });
});

describe("POST /api/export/offers の別サイトからの要求", () => {
  const get = (site?: string) => {
    const init = site ? { headers: { "sec-fetch-site": site } } : {};
    return POST(makeRequest({}, init));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin", position_type_access: "both" } as never);
    vi.mocked(iterateOfferAndAcceptanceSelections).mockImplementation(async function* () {});
  });

  it("cross-site は 403。回数を使わず、監査ログを書かず、データを読まない。permission.denied（cross_site）は出す", async () => {
    const { withRateLimit } = await import("@/lib/rate-limit");

    const res = await get("cross-site");

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "この画面から書き出してください" });
    expect(withRateLimit).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
    expect(iterateOfferAndAcceptanceSelections).not.toHaveBeenCalled();
    expect(logPermissionDenied).toHaveBeenCalledWith({
      staffId: "staff-1",
      permission: "export",
      reason: "cross_site",
      targetType: "/api/export/offers",
    });
  });

  it.each(["same-origin", "same-site", "none", undefined])("Sec-Fetch-Site が %s なら書き出す", async (site) => {
    expect((await get(site)).status).toBe(200);
    expect(logPermissionDenied).not.toHaveBeenCalled();
  });
});
