import { beforeEach, describe, expect, it, vi } from "vitest";
import { logPermissionDenied } from "@/lib/security-log";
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

describe("GET /api/export/applicants", () => {
  it("未ログインなら403", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(403);
    expect(recordAuditLog).not.toHaveBeenCalled();
  });

  it("面接官ロールでは403", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "interviewer" } as never);
    const res = await GET();
    expect(res.status).toBe(403);
  });

  it("権限があればCSVを返し、監査ログにexportを記録する", async () => {
    vi.mocked(getCurrentStaff).mockResolvedValue({ id: "staff-1", role: "admin" } as never);
    vi.mocked(iterateApplicantsForExport).mockImplementation(async function* () {});

    const res = await GET();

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

    const res = await GET();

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

    const res = await GET();

    expect(res.status).toBe(200);
    expect(JSON.stringify(vi.mocked(iterateApplicantsForExport).mock.calls[0])).toContain(`"${access}"`);
    expect(logPermissionDenied).not.toHaveBeenCalled();
  });
});
