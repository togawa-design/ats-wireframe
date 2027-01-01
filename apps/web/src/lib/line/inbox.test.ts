import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchInboundImage, InboundPartialFailure, lookupInbound, recordInboundEvent, type InboundEvent } from "./inbound";
import { logSecurityEvent } from "@/lib/security-log";
import {
  importLineInbox,
  IMPORT_BATCH,
  mediaObjectName,
  parsePendingRecord,
  pendingObjectName,
  storeInboundEvents,
  LineInboxNotConfigured,
} from "./inbox";

/** バケットの代わり（名前の順で一覧し、ifGenerationMatch=0 で 412 を返す） */
const objects = new Map<string, Buffer>();
const failOn = new Set<string>();
function file(name: string) {
  return {
    name,
    save: vi.fn(async (data: Buffer | string, opts?: { preconditionOpts?: { ifGenerationMatch?: number } }) => {
      if (failOn.has(name)) throw new Error("save failed");
      if (opts?.preconditionOpts?.ifGenerationMatch === 0 && objects.has(name)) throw Object.assign(new Error("exists"), { code: 412 });
      objects.set(name, Buffer.from(data));
    }),
    download: vi.fn(async () => {
      const b = objects.get(name);
      if (!b) throw Object.assign(new Error("not found"), { code: 404 });
      return [b];
    }),
    exists: vi.fn(async () => [objects.has(name)]),
    delete: vi.fn(async () => {
      objects.delete(name);
    }),
  };
}
const bucket = {
  file: vi.fn((name: string) => file(name)),
  getFiles: vi.fn(async (q: { prefix: string; maxResults: number; pageToken?: string }) => {
    const names = [...objects.keys()].filter((n) => n.startsWith(q.prefix)).sort();
    const start = q.pageToken ? names.findIndex((n) => n > q.pageToken!) : 0;
    const page = start < 0 ? [] : names.slice(start, start + q.maxResults);
    const more = start >= 0 && start + q.maxResults < names.length;
    return [page.map(file), more ? { pageToken: page[page.length - 1] } : null];
  }),
};

vi.mock("server-only", () => ({}));
vi.mock("firebase-admin/storage", () => ({ getStorage: () => ({ bucket: () => bucket }) }));
vi.mock("@/lib/firebase/admin", () => ({ adminApp: {} }));
vi.mock("@/lib/security-log", () => ({ logSecurityEvent: vi.fn() }));
vi.mock("./inbound", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./inbound")>();
  return { ...actual, fetchInboundImage: vi.fn(), lookupInbound: vi.fn(), recordInboundEvent: vi.fn() };
});

function ulid(n: number) {
  return `01HZY8Q6X3K4M5N6P7R8S9${String(n).padStart(4, "0")}`;
}
const text = (n: number, userId = "Uabc"): InboundEvent => ({
  webhookEventId: ulid(n),
  timestamp: 1767225600000 + n,
  userId,
  kind: "text",
  messageId: String(n),
  text: `本文${n}`,
});
const image = (n: number): InboundEvent => ({ webhookEventId: ulid(n), timestamp: 1767225600000 + n, userId: "Uabc", kind: "image", messageId: String(n) });

beforeEach(() => {
  objects.clear();
  failOn.clear();
  vi.stubEnv("LINE_INBOX_BUCKET", "inbox-bucket");
  vi.mocked(lookupInbound).mockImplementation(async () => ({ applicantByUser: new Map([["Uabc", "a1"]]), linkedAtByUser: new Map(), recorded: new Set() }));
  vi.mocked(recordInboundEvent).mockResolvedValue("recorded");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("storeInboundEvents", () => {
  it("設定がなければ何もせずに止める", async () => {
    vi.stubEnv("LINE_INBOX_BUCKET", "");
    await expect(storeInboundEvents([text(1)])).rejects.toThrow(LineInboxNotConfigured);
  });

  it("対象がなければ、設定がなくても何もせず成功（LINE の検証は events が空）", async () => {
    vi.stubEnv("LINE_INBOX_BUCKET", "");
    expect(await storeInboundEvents([])).toEqual({ stored: 0, imageMissing: 0 });
    expect(logSecurityEvent).not.toHaveBeenCalled();
  });

  it("テキストは pending の JSON だけ。中身は決まった項目だけ", async () => {
    await storeInboundEvents([text(1)]);
    expect([...objects.keys()]).toEqual([pendingObjectName(text(1))]);
    expect(JSON.parse(objects.get(pendingObjectName(text(1)))!.toString())).toEqual({
      v: 1, webhookEventId: ulid(1), timestamp: 1767225600001, userId: "Uabc", kind: "text", messageId: "1", text: "本文1",
    });
    expect(pendingObjectName(text(1))).toBe(`pending/1767225600001-${ulid(1)}.json`);
  });

  it("画像は media に先に置き、pending に stored と種類を書く", async () => {
    vi.mocked(fetchInboundImage).mockResolvedValue({ status: "ok", buffer: Buffer.from([7]), contentType: "image/png" });
    await storeInboundEvents([image(2)]);
    expect(objects.get(mediaObjectName(image(2)))).toEqual(Buffer.from([7]));
    expect(JSON.parse(objects.get(pendingObjectName(image(2)))!.toString())).toMatchObject({ image: "stored", imageContentType: "image/png" });
  });

  it("画像が取れなければ missing として置く（件数をログに出す）", async () => {
    vi.mocked(fetchInboundImage).mockResolvedValue({ status: "gone" });
    const r = await storeInboundEvents([image(3)]);
    expect(r).toEqual({ stored: 1, imageMissing: 1 });
    expect(objects.has(mediaObjectName(image(3)))).toBe(false);
    expect(logSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "line.inbox_stored", total: 1, failed: 1 }));
  });

  it("同じイベントを 2 回受けても、成功にして増やさない（上書きもしない）", async () => {
    await storeInboundEvents([text(1)]);
    const first = objects.get(pendingObjectName(text(1)));
    await storeInboundEvents([{ ...text(1), text: "書き換え" }]);
    expect(objects.size).toBe(1);
    expect(objects.get(pendingObjectName(text(1)))).toBe(first);
  });

  it("置けなければ例外（再送に任せる）。画像だけ置けた分は、次の受信で重複にならない", async () => {
    vi.mocked(fetchInboundImage).mockResolvedValue({ status: "ok", buffer: Buffer.from([7]), contentType: "image/jpeg" });
    failOn.add(pendingObjectName(image(4)));
    await expect(storeInboundEvents([image(4)])).rejects.toThrow(InboundPartialFailure);
    failOn.clear();
    await storeInboundEvents([image(4)]);
    expect(objects.size).toBe(2);
  });

  it("LINE の ID と本文をログに出さない", async () => {
    await storeInboundEvents([text(1)]);
    expect(JSON.stringify(vi.mocked(logSecurityEvent).mock.calls)).not.toMatch(/Uabc|本文1/);
  });
});

describe("parsePendingRecord", () => {
  const name = pendingObjectName(text(1));
  const good = JSON.stringify({ v: 1, webhookEventId: ulid(1), timestamp: 1767225600001, userId: "Uabc", kind: "text", messageId: "1", text: "x" });

  it("形が合えば返す", () => expect(parsePendingRecord(good, name)?.webhookEventId).toBe(ulid(1)));
  it("名前と中身が食い違えば null", () => expect(parsePendingRecord(good, pendingObjectName(text(2)))).toBeNull());
  it("JSON でなければ null", () => expect(parsePendingRecord("{", name)).toBeNull());
  it("画像の印がなければ null", () =>
    expect(parsePendingRecord(JSON.stringify({ ...JSON.parse(good), kind: "image" }), name)).toBeNull());
});

describe("importLineInbox", () => {
  it("記録したら pending と media の両方を消す。記録には画像の中身を渡す", async () => {
    vi.mocked(fetchInboundImage).mockResolvedValue({ status: "ok", buffer: Buffer.from([7]), contentType: "image/png" });
    await storeInboundEvents([text(1), image(2)]);
    const r = await importLineInbox(new Date());
    expect(r).toMatchObject({ recorded: 2, duplicate: 0, skipped: 0, failed: 0, truncated: false });
    expect(objects.size).toBe(0);
    expect(vi.mocked(recordInboundEvent).mock.calls[1]).toEqual([
      "a1",
      expect.objectContaining({ webhookEventId: ulid(2) }),
      { status: "ok", buffer: Buffer.from([7]), contentType: "image/png" },
    ]);
  });

  it("古い順に取り込む", async () => {
    await storeInboundEvents([text(3), text(1), text(2)]);
    await importLineInbox(new Date());
    expect(vi.mocked(recordInboundEvent).mock.calls.map((c) => c[1].webhookEventId)).toEqual([ulid(1), ulid(2), ulid(3)]);
  });

  it("未登録の人・記録済みは記録せずに消す", async () => {
    vi.mocked(lookupInbound).mockResolvedValue({ applicantByUser: new Map([["Uabc", "a1"]]), linkedAtByUser: new Map(), recorded: new Set([ulid(1)]) });
    await storeInboundEvents([text(1), text(2, "Unobody")]);
    const r = await importLineInbox(new Date());
    expect(r).toMatchObject({ recorded: 0, duplicate: 1, skipped: 1 });
    expect(recordInboundEvent).not.toHaveBeenCalled();
    expect(objects.size).toBe(0);
  });

  it("置いた画像が消えていたら、画像なしとして記録する", async () => {
    vi.mocked(fetchInboundImage).mockResolvedValue({ status: "ok", buffer: Buffer.from([7]), contentType: "image/png" });
    await storeInboundEvents([image(2)]);
    objects.delete(mediaObjectName(image(2)));
    await importLineInbox(new Date());
    expect(vi.mocked(recordInboundEvent).mock.calls[0][2]).toEqual({ status: "gone" });
  });

  it("記録の途中で応募者が削除された（no_applicant）は対象外として消す", async () => {
    vi.mocked(recordInboundEvent).mockResolvedValue("no_applicant");
    await storeInboundEvents([text(1)]);
    expect(await importLineInbox(new Date())).toMatchObject({ skipped: 1, failed: 0 });
    expect(objects.size).toBe(0);
  });

  it("失敗した分は残して ERROR を出し、次の回にやり直せる", async () => {
    vi.mocked(recordInboundEvent).mockRejectedValueOnce(new Error("db down"));
    await storeInboundEvents([text(1), text(2)]);
    const now = new Date(1767225600001 + 30 * 3_600_000);
    const r = await importLineInbox(now);
    expect(r).toMatchObject({ recorded: 1, failed: 1, oldestFailedHours: 30 });
    expect(objects.has(pendingObjectName(text(1)))).toBe(true);
    expect(logSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "line.inbox_failed", severity: "ERROR", targetId: ulid(1) }));
    expect(logSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "line.inbox_imported", severity: "ERROR", failed: 1 }));

    const again = await importLineInbox(now);
    expect(again).toMatchObject({ recorded: 1, failed: 0 });
    expect(objects.size).toBe(0);
  });

  it("形の合わないファイルは失敗として残す（取り込まない）", async () => {
    objects.set(pendingObjectName(text(1)), Buffer.from("{broken"));
    expect(await importLineInbox(new Date())).toMatchObject({ failed: 1, recorded: 0 });
    expect(objects.size).toBe(1);
  });

  it("件数の単位ごとに、応募者と記録済みを 1 回ずつ引く（ページをまたいで全部取り込む）", async () => {
    await storeInboundEvents(Array.from({ length: IMPORT_BATCH + 5 }, (_, i) => text(i + 1)));
    const r = await importLineInbox(new Date());
    expect(r).toMatchObject({ recorded: IMPORT_BATCH + 5 });
    expect(lookupInbound).toHaveBeenCalledTimes(2);
    expect(objects.size).toBe(0);
  });

  it("失敗が残っても、同じ回で同じものを何度も読まない（ページ送りで先に進む）", async () => {
    vi.mocked(recordInboundEvent).mockRejectedValue(new Error("db down"));
    await storeInboundEvents(Array.from({ length: IMPORT_BATCH + 5 }, (_, i) => text(i + 1)));
    const r = await importLineInbox(new Date());
    expect(r.failed).toBe(IMPORT_BATCH + 5);
    expect(recordInboundEvent).toHaveBeenCalledTimes(IMPORT_BATCH + 5);
  });

  it("時間の枠を過ぎたら打ち切り、残りは次の回", async () => {
    await storeInboundEvents([text(1)]);
    const r = await importLineInbox(new Date(), 0);
    expect(r).toMatchObject({ recorded: 0, truncated: true });
    expect(objects.size).toBe(1);
  });

  it("1 件ずつの前にも時間の枠を確かめ、手を付けなかったものは数えずに残す", async () => {
    await storeInboundEvents([text(1), text(2), text(3)]);
    const realNow = Date.now;
    let calls = 0;
    // 枠の計算・一覧の前の確認・1 件目の前の確認までは枠の中、2 件目以降は枠の外
    vi.spyOn(Date, "now").mockImplementation(() => (calls++ < 3 ? realNow() : realNow() + 10 * 60_000));
    const r = await importLineInbox(new Date());
    vi.mocked(Date.now).mockRestore();
    expect(r.truncated).toBe(true);
    expect(r.recorded).toBeGreaterThanOrEqual(1);
    expect(r.recorded + r.failed + r.duplicate + r.skipped).toBeLessThan(3);
    expect(objects.size).toBe(3 - r.recorded);
  });

  it("読めない・形の合わないファイルも、名前の時刻とイベント ID で期限の警告に入れる", async () => {
    objects.set(pendingObjectName(text(1)), Buffer.from("{broken"));
    const r = await importLineInbox(new Date(1767225600001 + 50 * 3_600_000));
    expect(r.oldestFailedHours).toBe(50);
    expect(logSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "line.inbox_failed", reason: "invalid_record", targetId: ulid(1) }));
  });

  it("LINE を紐付けた時刻より前のイベントは記録せずに消す（2 分の幅は記録する）", async () => {
    const linked = new Date(1767225600000 + 10 * 60_000);
    vi.mocked(lookupInbound).mockResolvedValue({
      applicantByUser: new Map([["Uabc", "a1"]]),
      linkedAtByUser: new Map([["Uabc", linked]]),
      recorded: new Set(),
    });
    const before = { ...text(1), timestamp: linked.getTime() - 3 * 60_000 };
    const within = { ...text(2), timestamp: linked.getTime() - 60_000 };
    await storeInboundEvents([before, within]);
    const r = await importLineInbox(new Date());
    expect(r).toMatchObject({ recorded: 1, skipped: 1 });
    expect(vi.mocked(recordInboundEvent).mock.calls.map((c) => c[1].webhookEventId)).toEqual([ulid(2)]);
    expect(objects.size).toBe(0);
  });

  it("ためるとき 1 件置けなくても、残りは置いてから例外にする", async () => {
    failOn.add(pendingObjectName(text(1)));
    await expect(storeInboundEvents([text(1), text(2)])).rejects.toThrow(InboundPartialFailure);
    expect(objects.has(pendingObjectName(text(2)))).toBe(true);
  });

  it("空なら何もログに出さない", async () => {
    expect(await importLineInbox(new Date())).toMatchObject({ recorded: 0, failed: 0 });
    expect(logSecurityEvent).not.toHaveBeenCalled();
  });

  it("同時に 2 本動いても、記録は一意で 1 回（2 本目は duplicate）として扱える", async () => {
    let calls = 0;
    vi.mocked(recordInboundEvent).mockImplementation(async () => (calls++ === 0 ? "recorded" : "duplicate"));
    await storeInboundEvents([text(1)]);
    const [a, b] = await Promise.all([importLineInbox(new Date()), importLineInbox(new Date())]);
    expect(a.recorded + b.recorded).toBe(1);
    expect(objects.size).toBe(0);
  });
});
