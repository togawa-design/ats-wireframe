import { afterEach, describe, expect, it, vi } from "vitest";
import { hashId, logAuthFailed, logPermissionDenied, logSecurityEvent } from "./security-log";

vi.mock("next/headers", () => ({
  headers: vi.fn(),
}));

async function mockHeaders(entries: [string, string][]) {
  const { headers } = await import("next/headers");
  vi.mocked(headers).mockResolvedValue(new Map(entries) as never);
}

function captureLog() {
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  return {
    spy,
    lastLine: () => JSON.parse(spy.mock.calls.at(-1)?.[0] as string),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("logSecurityEvent", () => {
  it("監視ルール §3.2 の共通フィールドを JSON 1 行で出す", async () => {
    await mockHeaders([
      ["x-forwarded-for", "203.0.113.1, 10.0.0.1"],
      ["x-cloud-trace-context", "abc123/456;o=1"],
    ]);
    const log = captureLog();

    await logSecurityEvent({
      event: "staff.role_changed",
      result: "success",
      message: "ロールを変更しました",
      staffId: "staff-1",
      targetType: "Staff",
      targetId: "staff-2",
    });

    expect(log.spy).toHaveBeenCalledTimes(1);
    expect(log.lastLine()).toEqual({
      severity: "INFO",
      message: "ロールを変更しました",
      event: "staff.role_changed",
      result: "success",
      uid: hashId("staff-1"),
      targetType: "Staff",
      targetId: "staff-2",
      requestId: "abc123",
      ip: "203.0.113.1",
    });
  });

  it("uid は元の ID をそのまま出さない", async () => {
    await mockHeaders([]);
    const log = captureLog();

    await logSecurityEvent({ event: "auth.login", result: "success", message: "m", staffId: "staff-1" });

    const raw = log.spy.mock.calls[0][0] as string;
    expect(raw).not.toContain("staff-1");
    expect(log.lastLine().uid).toMatch(/^[0-9a-f]{16}$/);
  });

  it("failure の既定の severity は WARNING", async () => {
    await mockHeaders([]);
    const log = captureLog();

    await logSecurityEvent({ event: "auth.failed", result: "failure", message: "m" });

    expect(log.lastLine().severity).toBe("WARNING");
  });

  it("リクエストの外（headers が使えない）でも例外を投げずに出す", async () => {
    const { headers } = await import("next/headers");
    vi.mocked(headers).mockRejectedValue(new Error("outside request scope"));
    const log = captureLog();

    await expect(
      logSecurityEvent({ event: "auth.failed", result: "failure", message: "m" })
    ).resolves.toBeUndefined();
    expect(log.lastLine().event).toBe("auth.failed");
    expect(log.lastLine().ip).toBeUndefined();
  });
});

describe("applicant.deleted", () => {
  it("ファイルの後始末の失敗は、severity ERROR と reason を付けて出す", async () => {
    await mockHeaders([]);
    const log = captureLog();

    await logSecurityEvent({
      event: "applicant.deleted",
      result: "failure",
      severity: "ERROR",
      reason: "file_cleanup_failed",
      message: "m",
      targetType: "Applicant",
      targetId: "applicant-1",
    });

    expect(log.lastLine()).toMatchObject({
      severity: "ERROR",
      event: "applicant.deleted",
      result: "failure",
      reason: "file_cleanup_failed",
      targetId: "applicant-1",
    });
  });
});

describe("outsideBusinessHours", () => {
  it.each([true, false])("%s はそのまま JSON に出る（false も省かない）", async (value) => {
    await mockHeaders([]);
    const log = captureLog();

    await logSecurityEvent({
      event: "applicant.deleted",
      result: "success",
      message: "m",
      outsideBusinessHours: value,
    });

    expect(log.lastLine()).toMatchObject({ event: "applicant.deleted", outsideBusinessHours: value });
  });

  it("指定しないログには項目を出さない", async () => {
    await mockHeaders([]);
    const log = captureLog();

    await logSecurityEvent({ event: "auth.login", result: "success", message: "m" });

    expect(log.lastLine()).not.toHaveProperty("outsideBusinessHours");
  });
});

describe("succeeded / failed", () => {
  it("件数は数値の項目として出す（0 も省かない）。指定しないログには出さない", async () => {
    await mockHeaders([]);
    const log = captureLog();

    await logSecurityEvent({ event: "line.sent", result: "success", message: "m", succeeded: 3, failed: 0 });
    expect(log.lastLine()).toMatchObject({ event: "line.sent", succeeded: 3, failed: 0 });

    await logSecurityEvent({ event: "auth.login", result: "success", message: "m" });
    expect(log.lastLine()).not.toHaveProperty("succeeded");
    expect(log.lastLine()).not.toHaveProperty("failed");
  });
});

describe("logAuthFailed / logPermissionDenied", () => {
  it("auth.failed に理由を付けて出す", async () => {
    await mockHeaders([]);
    const log = captureLog();

    await logAuthFailed({ reason: "not_registered", targetType: "staff_login" });

    expect(log.lastLine()).toMatchObject({
      event: "auth.failed",
      result: "failure",
      reason: "not_registered",
      targetType: "staff_login",
    });
  });

  it("permission.denied に求められた権限を付けて出す", async () => {
    await mockHeaders([]);
    const log = captureLog();

    await logPermissionDenied({ staffId: "staff-1", permission: "admin", targetType: "/users" });

    expect(log.lastLine()).toMatchObject({
      event: "permission.denied",
      result: "failure",
      permission: "admin",
      targetType: "/users",
      uid: hashId("staff-1"),
    });
  });

  it("permission.denied に理由（cross_site など）を付けられる", async () => {
    await mockHeaders([]);
    const log = captureLog();

    await logPermissionDenied({ staffId: "staff-1", permission: "export", reason: "cross_site", targetType: "/api/export/offers" });

    expect(log.lastLine()).toMatchObject({ event: "permission.denied", permission: "export", reason: "cross_site" });
  });
});
