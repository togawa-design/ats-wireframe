import { beforeEach, describe, expect, it, vi } from "vitest";
import { logSecurityEvent } from "@/lib/security-log";
import { csvStreamResponse } from "./csv-stream";

vi.mock("@/lib/security-log", () => ({ logSecurityEvent: vi.fn() }));

type Row = { name: string };

function respond(batches: AsyncGenerator<Row[], void, unknown>) {
  return csvStreamResponse({
    batches,
    headers: [{ key: "name", label: "名前" }],
    toRow: (r: Row) => r,
    filename: "x.csv",
    staffId: "staff-1",
    targetType: "offers",
    failureMessage: "失敗しました",
  });
}

/** 外から解決・失敗させられる待ち */
function deferred() {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("csvStreamResponse", () => {
  beforeEach(() => vi.clearAllMocks());

  it("0 件なら BOM と見出しだけ。ファイル名と Content-Type を付ける", async () => {
    const res = respond((async function* () {})());

    expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="x.csv"');
    expect(Buffer.from(await res.arrayBuffer()).toString("utf8")).toBe("\uFEFF名前");
    expect(logSecurityEvent).not.toHaveBeenCalled();
  });

  it("塊の間は CRLF でつなぎ、末尾に改行を付けない。式に見える値は文字にする", async () => {
    const res = respond(
      (async function* () {
        yield [{ name: "a" }, { name: "=1+1" }];
        yield [{ name: "b,c" }];
      })()
    );

    expect(Buffer.from(await res.arrayBuffer()).toString("utf8")).toBe('\uFEFF名前\r\na\r\n\'=1+1\r\n"b,c"');
  });

  it("途中で読めなくなったら、export_stream_failed を 1 回出してエラーにする", async () => {
    const res = respond(
      (async function* (): AsyncGenerator<Row[], void, unknown> {
        yield [{ name: "a" }];
        throw new Error("db down");
      })()
    );

    await expect(res.text()).rejects.toThrow("db down");
    expect(logSecurityEvent).toHaveBeenCalledTimes(1);
    expect(logSecurityEvent).toHaveBeenCalledWith({
      event: "data.exported",
      result: "failure",
      severity: "ERROR",
      reason: "export_stream_failed",
      message: "失敗しました",
      staffId: "staff-1",
      targetType: "offers",
    });
  });

  it("塊を読んだあとに中断したら、続きを読まず、ログを出さない", async () => {
    const finished = vi.fn();
    let reads = 0;
    const res = respond(
      (async function* () {
        try {
          for (;;) {
            reads++;
            yield [{ name: "a" }];
          }
        } finally {
          finished();
        }
      })()
    );
    const reader = res.body!.getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();
    const readsAtCancel = reads;
    await tick();

    expect(finished).toHaveBeenCalled();
    expect(reads).toBe(readsAtCancel);
    expect(logSecurityEvent).not.toHaveBeenCalled();
  });

  it.each([
    ["塊が返る", "batch"],
    ["終わりになる", "done"],
    ["読み取りが失敗する", "error"],
  ])("次の塊を待っている間に中断し、そのあと%sときも、ログを出さない", async (_, outcome) => {
    const wait = deferred();
    const waiting = deferred();
    const finished = vi.fn();
    const res = respond(
      (async function* () {
        try {
          waiting.resolve();
          await wait.promise;
          if (outcome === "batch") yield [{ name: "a" }];
        } finally {
          finished();
        }
      })()
    );
    const reader = res.body!.getReader();
    await reader.read(); // 見出し
    await waiting.promise; // pull が batches.next() を待っている
    const cancelled = reader.cancel();
    if (outcome === "error") wait.reject(new Error("db down"));
    else wait.resolve();
    await cancelled.catch(() => {});
    await tick();

    expect(finished).toHaveBeenCalled();
    expect(logSecurityEvent).not.toHaveBeenCalled();
  });
});
