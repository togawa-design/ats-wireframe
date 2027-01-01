import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notFound, redirect } from "next/navigation";
import { UnrecognizedActionError } from "next/dist/client/components/unrecognized-action-error";
import { getMaintenanceStatus, refreshMaintenanceStatus, resetMaintenanceStatusForTest } from "./client-status";
import { GUARD_MESSAGES, guardMessage, runGuarded } from "./guard";
import { MAINTENANCE_ACTION_MESSAGE } from "./action-marker";

const base = { maintenance: false, stateKnown: true, overdue: false, bypass: false, build: "b1" };
const fetchMock = vi.fn();
const serve = (over: object = {}) =>
  fetchMock.mockImplementation(async () => ({ ok: true, json: async () => ({ ...base, ...over }) }));
const offline = () => fetchMock.mockRejectedValue(new TypeError("offline"));
/** 手元の値を作る（この後の問い合わせ回数は数え直す） */
async function known(over: object = {}) {
  serve(over);
  await refreshMaintenanceStatus();
  fetchMock.mockClear();
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  // 後片付け（stop）が document を触る
  vi.stubGlobal("document", new EventTarget());
  fetchMock.mockReset();
  serve();
});
afterEach(() => {
  resetMaintenanceStatusForTest();
  vi.unstubAllGlobals();
});

describe("runGuarded", () => {
  it("proxy がメンテナンスで止めた応答（目印の文）は、状態の入口が切を返しても unknown", async () => {
    await known();
    serve(); // 別のインスタンスがまだ切を返す
    const result = await runGuarded(async () => {
      throw new Error(MAINTENANCE_ACTION_MESSAGE);
    });
    expect(result).toEqual({ ok: false, reason: "unknown" });
    // 上部の帯のために、状態は読み直す
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("目印の文と違うだけの例外は、今までどおり状態で決める（切なら投げ直す）", async () => {
    await known();
    const err = new Error(`${MAINTENANCE_ACTION_MESSAGE}x`);
    await expect(runGuarded(async () => Promise.reject(err))).rejects.toBe(err);
  });

  it("成功したら値を返し、状態は問い合わせない（手元が通常・未取得）", async () => {
    expect(await runGuarded(async () => 42)).toEqual({ ok: true, value: 42 });
    expect(fetchMock).not.toHaveBeenCalled();
    await known();
    expect(await runGuarded(async () => "x")).toEqual({ ok: true, value: "x" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("手元がメンテナンス中で、読み直してもメンテナンス中なら送らない（blocked）", async () => {
    await known({ maintenance: true });
    const fn = vi.fn();
    expect(await runGuarded(fn)).toEqual({ ok: false, reason: "blocked" });
    expect(fn).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("手元はメンテナンス中でも、読み直して終わっていれば送る", async () => {
    await known({ maintenance: true });
    serve();
    expect(await runGuarded(async () => 1)).toEqual({ ok: true, value: 1 });
    expect(getMaintenanceStatus()?.maintenance).toBe(false);
  });

  it("読み直して通しになっていれば送る", async () => {
    await known({ maintenance: true });
    serve({ maintenance: true, bypass: true });
    expect(await runGuarded(async () => 1)).toEqual({ ok: true, value: 1 });
  });

  it("読み直しに失敗したら、手元の値で blocked", async () => {
    await known({ maintenance: true });
    offline();
    const fn = vi.fn();
    expect(await runGuarded(fn)).toEqual({ ok: false, reason: "blocked" });
    expect(fn).not.toHaveBeenCalled();
  });

  it("通っている人は、メンテナンス中でも読み直さずに送る", async () => {
    await known({ maintenance: true, bypass: true });
    expect(await runGuarded(async () => 1)).toEqual({ ok: true, value: 1 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("例外の後、メンテナンス中と分かれば unknown（版が変わっていても unknown が先）", async () => {
    await known();
    serve({ maintenance: true, build: "b2" });
    expect(await runGuarded(() => Promise.reject(new Error("503")))).toEqual({ ok: false, reason: "unknown" });
  });

  it("例外の後、版が変わっていれば version", async () => {
    await known();
    serve({ build: "b2" });
    expect(await runGuarded(() => Promise.reject(new Error("x")))).toEqual({ ok: false, reason: "version" });
  });

  it("Server Action が見つからない例外は、状態を聞かずに version", async () => {
    const result = await runGuarded(() => Promise.reject(new UnrecognizedActionError("not found")));
    expect(result).toEqual({ ok: false, reason: "version" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["通常", () => serve()],
    ["通っているメンテナンス中", () => serve({ maintenance: true, bypass: true })],
    ["状態も読めない", () => offline()],
  ])("そのほかの例外は、そのまま投げ直す（%s）", async (_, arrange) => {
    arrange();
    const error = new Error("入力が正しくありません");
    await expect(runGuarded(() => Promise.reject(error))).rejects.toBe(error);
  });

  it.each([
    ["redirect", () => redirect("/jobs/1")],
    ["notFound", () => notFound()],
  ])("%s は投げ直し、状態を問い合わせない", async (_, act) => {
    serve({ maintenance: true });
    let thrown: unknown;
    await expect(
      runGuarded(async () => {
        try {
          act();
        } catch (e) {
          thrown = e;
          throw e;
        }
      })
    ).rejects.toSatisfy((e) => e === thrown);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("guardMessage", () => {
  it.each([
    ["blocked", "submit", GUARD_MESSAGES.blocked],
    ["blocked", "line", GUARD_MESSAGES.blocked],
    ["blocked", "change", GUARD_MESSAGES.change],
    ["unknown", "submit", GUARD_MESSAGES.unknown],
    ["unknown", "line", GUARD_MESSAGES.lineUnknown],
    ["unknown", "change", GUARD_MESSAGES.change],
    ["version", "submit", GUARD_MESSAGES.version],
    ["version", "line", GUARD_MESSAGES.version],
    ["version", "change", GUARD_MESSAGES.version],
  ] as const)("%s / %s", (reason, kind, text) => {
    expect(guardMessage(reason, kind)).toBe(text);
  });
  it("種類を省くと submit。LINE の文は、すぐの送り直しを勧めない", () => {
    expect(guardMessage("unknown")).toBe(GUARD_MESSAGES.unknown);
    expect(GUARD_MESSAGES.lineUnknown).toContain("送れたかどうか確認できませんでした");
    expect(GUARD_MESSAGES.lineUnknown).not.toContain("やり直し");
  });
});
