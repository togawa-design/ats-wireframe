import { beforeEach, describe, expect, it, vi } from "vitest";
import { logPermissionDenied } from "@/lib/security-log";
import { getCurrentStaff } from "@/lib/auth";
import { getOfferAndAcceptanceSelections } from "@/lib/analytics";
import { recordAuditLog } from "@/lib/audit-log";
import { GET } from "./route";

vi.mock("@/lib/security-log", () => ({
  logPermissionDenied: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({
  getCurrentStaff: vi.fn(),
}));
vi.mock("@/lib/analytics", async () => {
  const actual = await vi.importActual<typeof import("@/lib/analytics")>("@/lib/analytics");
  return {
    ...actual,
    getOfferAndAcceptanceSelections: vi.fn(),
  };
});
vi.mock("@/lib/audit-log", () => ({
  recordAuditLog: vi.fn(),
}));

function makeRequest(query = "") {
  return new Request(`http://localhost/api/export/offers${query}`);
}

describe("GET /api/export/offers", () => {
  it("未ログインなら403", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    const res = await GET(makeRequest());
    expect(res.status).toBe(403);
    expect(recordAuditLog).not.toHaveBeenCalled();
  });

  it("権限があればCSVを返し、監査ログにexportを記録する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin" } as never);
    vi.mocked(getOfferAndAcceptanceSelections).mockResolvedValue([]);

    const res = await GET(makeRequest());

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(recordAuditLog).toHaveBeenCalledWith({
      staffId: "staff-1",
      action: "export",
      targetType: "offers",
    });
  });

  it("from/toクエリパラメータを集計期間としてgetOfferAndAcceptanceSelectionsに渡す(FR103)", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin" } as never);
    vi.mocked(getOfferAndAcceptanceSelections).mockResolvedValue([]);

    await GET(makeRequest("?from=2026-01-01&to=2026-03-31"));

    expect(getOfferAndAcceptanceSelections).toHaveBeenCalledWith({
      positionType: null,
      from: new Date("2026-01-01T00:00:00.000Z"),
      to: new Date("2026-03-31T23:59:59.999Z"),
    });
  });

  it("from/toが無ければundefinedを渡す", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin" } as never);
    vi.mocked(getOfferAndAcceptanceSelections).mockResolvedValue([]);

    await GET(makeRequest());

    expect(getOfferAndAcceptanceSelections).toHaveBeenCalledWith({
      positionType: null,
      from: undefined,
      to: undefined,
    });
  });
});

describe("GET /api/export/offers の書き出しの権限", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getOfferAndAcceptanceSelections).mockResolvedValue([]);
  });

  it.each(["viewer", "interviewer"])("%s は 403。export の拒否を記録し、データを読まない", async (role) => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role, position_type_access: "both" } as never);

    const res = await GET(makeRequest());

    expect(res.status).toBe(403);
    expect(logPermissionDenied).toHaveBeenCalledWith({
      staffId: "staff-1",
      permission: "export",
      targetType: "/api/export/offers",
    });
    expect(getOfferAndAcceptanceSelections).not.toHaveBeenCalled();
    expect(recordAuditLog).not.toHaveBeenCalled();
  });

  it.each(["sogo", "gino"] as const)("職種区分 %s の採用担当は、その区分に絞って書き出す", async (access) => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "recruiter", position_type_access: access } as never);

    const res = await GET(makeRequest());

    expect(res.status).toBe(200);
    expect(JSON.stringify(vi.mocked(getOfferAndAcceptanceSelections).mock.calls[0])).toContain(`"${access}"`);
    expect(logPermissionDenied).not.toHaveBeenCalled();
  });
});
