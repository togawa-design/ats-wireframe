import { beforeEach, describe, expect, it, vi } from "vitest";
import { logAuthFailed } from "@/lib/security-log";
import { verifyJobsCaller } from "@/lib/jobs/oidc";
import { runSweep } from "@/lib/jobs/sweeper";
import { importLineInbox, lineInboxBucketName } from "@/lib/line/inbox";
import { logSecurityEvent } from "@/lib/security-log";
import { getMaintenanceSnapshot } from "@/lib/maintenance/state";
import type { MaintenanceState } from "@/lib/maintenance/state-schema";
import { POST } from "./route";

vi.mock("@/lib/security-log", () => ({ logAuthFailed: vi.fn(), logSecurityEvent: vi.fn() }));
vi.mock("@/lib/line/inbox", () => ({ importLineInbox: vi.fn(), lineInboxBucketName: vi.fn(() => null) }));
vi.mock("@/lib/jobs/oidc", () => ({ verifyJobsCaller: vi.fn() }));
vi.mock("@/lib/jobs/sweeper", () => ({ runSweep: vi.fn() }));
vi.mock("@/lib/maintenance/state", () => ({ getMaintenanceSnapshot: vi.fn() }));

const post = () => POST(new Request("http://localhost/api/jobs/sweep", { method: "POST" }));

const state = (extra: Partial<MaintenanceState> = {}): MaintenanceState => ({ version: 1, enabled: false, bypass: [], windows: [], ...extra });
const logs = () =>
  vi.mocked(console.log).mock.calls.map(([l]) => JSON.parse(l as string) as Record<string, unknown>);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.mocked(getMaintenanceSnapshot).mockResolvedValue({ status: "disabled" });
});

describe("POST /api/jobs/sweep", () => {
  it.each(["not_configured", "token_missing", "token_invalid", "caller_mismatch"] as const)("%s は 401 で、掃除しない", async (reason) => {
    vi.mocked(verifyJobsCaller).mockResolvedValue({ ok: false, reason });

    expect((await post()).status).toBe(401);
    expect(logAuthFailed).toHaveBeenCalledWith({ reason, targetType: "/api/jobs/sweep" });
    expect(runSweep).not.toHaveBeenCalled();
  });

  it("認証できたら掃除して、件数を 200 で返す", async () => {
    vi.mocked(verifyJobsCaller).mockResolvedValue({ ok: true });
    vi.mocked(runSweep).mockResolvedValue({ resumed: 1, failed: 2, filesDeleted: 3, cancelled: 0, recipientsDeleted: 0 });

    const res = await post();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ resumed: 1, failed: 2, filesDeleted: 3, cancelled: 0, recipientsDeleted: 0, inbox: null });
  });

  it("切と読めたら、実際に入れた期間を渡して掃除する", async () => {
    const windows = [{ startedAt: "2026-12-31T00:00:00Z", endedAt: "2026-12-31T01:00:00Z" }];
    vi.mocked(verifyJobsCaller).mockResolvedValue({ ok: true });
    vi.mocked(getMaintenanceSnapshot).mockResolvedValue({ status: "ok", state: state({ windows }) });
    vi.mocked(runSweep).mockResolvedValue({ resumed: 0, failed: 0, filesDeleted: 0, cancelled: 0, recipientsDeleted: 0 });

    await post();

    expect(runSweep).toHaveBeenCalledWith(expect.any(Date), windows);
  });

  it("メンテナンス中は掃除せず 200。終了予定の前なら戻し忘れのログは出さない", async () => {
    vi.mocked(verifyJobsCaller).mockResolvedValue({ ok: true });
    vi.mocked(getMaintenanceSnapshot).mockResolvedValue({
      status: "ok",
      state: state({ enabled: true, endAt: new Date(Date.now() + 3_600_000).toISOString() }),
    });

    const res = await post();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "deferred", reason: "maintenance", overdue: false });
    expect(runSweep).not.toHaveBeenCalled();
    expect(logs().map((l) => l.event)).toEqual(["job.sweeper_ran"]);
    expect(logs()[0]).toMatchObject({ reason: "maintenance" });
  });

  it("終了予定を過ぎても入なら、毎回 maintenance.overdue（ERROR）を出す", async () => {
    vi.mocked(verifyJobsCaller).mockResolvedValue({ ok: true });
    vi.mocked(getMaintenanceSnapshot).mockResolvedValue({
      status: "ok",
      state: state({ enabled: true, endAt: "2020-01-01T00:00:00Z" }),
    });

    await post();
    await post();

    const overdue = logs().filter((l) => l.event === "maintenance.overdue");
    expect(overdue).toHaveLength(2);
    expect(overdue[0]).toMatchObject({ severity: "ERROR", result: "failure" });
    expect(runSweep).not.toHaveBeenCalled();
  });

  it("状態を読めなければ、直前の値が切でも掃除しない。戻し忘れは直前の値で確かめる", async () => {
    vi.mocked(verifyJobsCaller).mockResolvedValue({ ok: true });
    vi.mocked(getMaintenanceSnapshot).mockResolvedValue({ status: "failed", lastKnown: state() });
    expect(await (await post()).json()).toEqual({ result: "deferred", reason: "state_unknown", overdue: false });
    // 裏の処理が全部止まっているので、気づけるよう WARNING・失敗にする
    expect(logs().find((l) => l.event === "job.sweeper_ran")).toMatchObject({ severity: "WARNING", result: "failure" });

    vi.mocked(getMaintenanceSnapshot).mockResolvedValue({
      status: "failed",
      lastKnown: state({ enabled: true, endAt: "2020-01-01T00:00:00Z" }),
    });
    expect(await (await post()).json()).toEqual({ result: "deferred", reason: "state_unknown", overdue: true });
    expect(runSweep).not.toHaveBeenCalled();
  });

  it("認証の前に状態を読まない", async () => {
    vi.mocked(verifyJobsCaller).mockResolvedValue({ ok: false, reason: "token_missing" });
    await post();
    expect(getMaintenanceSnapshot).not.toHaveBeenCalled();
  });
  describe("メンテナンス中にためた LINE の受信の取り込み", () => {
    const zero = { resumed: 0, failed: 0, filesDeleted: 0, cancelled: 0, recipientsDeleted: 0 };
    const imported = { recorded: 2, duplicate: 0, skipped: 0, failed: 0, truncated: false };

    it("受信のバケットがあり、切と読めたら、掃除の前に取り込む", async () => {
      vi.mocked(verifyJobsCaller).mockResolvedValue({ ok: true });
      vi.mocked(getMaintenanceSnapshot).mockResolvedValue({ status: "ok", state: state() });
      vi.mocked(lineInboxBucketName).mockReturnValue("inbox");
      const order: string[] = [];
      vi.mocked(importLineInbox).mockImplementation(async () => (order.push("import"), imported));
      vi.mocked(runSweep).mockImplementation(async () => (order.push("sweep"), zero));

      expect(await (await post()).json()).toEqual({ ...zero, inbox: imported });
      expect(order).toEqual(["import", "sweep"]);
    });

    it("取り込みが例外になっても掃除は続け、ERROR を出す", async () => {
      vi.mocked(verifyJobsCaller).mockResolvedValue({ ok: true });
      vi.mocked(lineInboxBucketName).mockReturnValue("inbox");
      vi.mocked(importLineInbox).mockRejectedValue(new Error("list failed"));
      vi.mocked(runSweep).mockResolvedValue(zero);

      expect(await (await post()).json()).toEqual({ ...zero, inbox: { error: true } });
      expect(logSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "line.inbox_failed", severity: "ERROR", reason: "list_failed" }));
    });

    it.each([
      ["メンテナンス中", { status: "ok" as const, state: state({ enabled: true }) }],
      ["状態を読めない", { status: "failed" as const, lastKnown: null }],
    ])("%sなら取り込まない", async (_n, snapshot) => {
      vi.mocked(verifyJobsCaller).mockResolvedValue({ ok: true });
      vi.mocked(lineInboxBucketName).mockReturnValue("inbox");
      vi.mocked(getMaintenanceSnapshot).mockResolvedValue(snapshot);
      await post();
      expect(importLineInbox).not.toHaveBeenCalled();
    });

    it("受信のバケットの設定がなければ（手元）取り込まない", async () => {
      vi.mocked(verifyJobsCaller).mockResolvedValue({ ok: true });
      vi.mocked(lineInboxBucketName).mockReturnValue(null);
      vi.mocked(runSweep).mockResolvedValue(zero);
      await post();
      expect(importLineInbox).not.toHaveBeenCalled();
    });
  });
});
