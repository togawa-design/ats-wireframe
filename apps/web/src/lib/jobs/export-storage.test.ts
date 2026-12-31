import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { csvStreamResponse } from "@/lib/csv-stream";
import { deleteExportCsv, ExportStorageNotConfigured, openExportCsv, writeExportCsv } from "./export-storage";

const bucket = vi.hoisted(() => vi.fn());
vi.mock("firebase-admin/storage", () => ({ getStorage: () => ({ bucket }) }));
vi.mock("@/lib/firebase/admin", () => ({ adminApp: {} }));
vi.mock("@/lib/security-log", () => ({ logSecurityEvent: vi.fn() }));

let written = "";
const file = {
  createWriteStream: vi.fn(
    () =>
      new Writable({
        write(chunk, _enc, done) {
          written += chunk.toString("utf8");
          done();
        },
      })
  ),
  exists: vi.fn(),
  delete: vi.fn(),
};

const headers = [{ key: "a", label: "姓" }, { key: "b", label: "名" }];
async function* batchesOf(...batches: Record<string, string>[][]) {
  for (const batch of batches) yield batch;
}

beforeEach(() => {
  vi.clearAllMocks();
  written = "";
  bucket.mockReturnValue({ file: () => file });
  vi.stubEnv("EXPORT_BUCKET", "exports-bucket");
  vi.stubEnv("FIREBASE_STORAGE_EMULATOR_HOST", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("writeExportCsv", () => {
  const data = [[{ a: "=1+1", b: 'x,"y"\r' }], [{ a: "c", b: "" }]];

  it.each([
    ["0 件", [] as Record<string, string>[][]],
    ["複数の塊", data],
  ])("%s: その場の書き出しと同じ中身を書き、行数を返す", async (_name, batches) => {
    const sync = csvStreamResponse({
      batches: batchesOf(...batches),
      headers,
      toRow: (r: Record<string, string>) => r,
      filename: "x.csv",
      staffId: "s",
      targetType: "applicants",
      failureMessage: "f",
    });
    const expected = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await sync.arrayBuffer());

    await expect(writeExportCsv("exports/j.csv", headers, batchesOf(...batches))).resolves.toBe(batches.flat().length);

    expect(written).toBe(expected);
    expect(bucket).toHaveBeenCalledWith("exports-bucket");
    expect(file.createWriteStream).toHaveBeenCalledWith(
      expect.objectContaining({ contentType: "text/csv; charset=utf-8", metadata: { cacheControl: "private, no-store" } })
    );
  });

  it("行の読み取りが失敗したら例外", async () => {
    async function* failing(): AsyncGenerator<Record<string, string>[], void, unknown> {
      yield [{ a: "1", b: "2" }];
      throw new Error("db down");
    }
    await expect(writeExportCsv("exports/j.csv", headers, failing())).rejects.toThrow("db down");
  });
});

describe("バケットの選び方", () => {
  it("設定がなくエミュレーターでもなければ、書類のバケットに置き換えず失敗する", async () => {
    vi.stubEnv("EXPORT_BUCKET", " ");
    await expect(writeExportCsv("p", headers, batchesOf())).rejects.toBeInstanceOf(ExportStorageNotConfigured);
    await expect(openExportCsv("p")).rejects.toBeInstanceOf(ExportStorageNotConfigured);
    await expect(deleteExportCsv("p")).rejects.toBeInstanceOf(ExportStorageNotConfigured);
    expect(bucket).not.toHaveBeenCalled();
  });

  it.each([
    ["FIREBASE_STORAGE_BUCKET", "docs-bucket", "docs-bucket"],
    ["NEXT_PUBLIC_FIREBASE_PROJECT_ID", "p1", "p1.firebasestorage.app"],
  ])("書類のバケット（%s）と同じ名前は使わない", async (name, value, bucketName) => {
    vi.stubEnv("FIREBASE_STORAGE_BUCKET", undefined as never);
    vi.stubEnv(name, value);
    vi.stubEnv("EXPORT_BUCKET", bucketName);
    await expect(openExportCsv("p")).rejects.toBeInstanceOf(ExportStorageNotConfigured);
    expect(bucket).not.toHaveBeenCalled();
  });

  it("エミュレーターでは ats-exports-local。無いファイルは null、削除は無くてもよい", async () => {
    vi.stubEnv("EXPORT_BUCKET", "");
    vi.stubEnv("FIREBASE_STORAGE_EMULATOR_HOST", "localhost:9199");
    file.exists.mockResolvedValue([false]);

    await expect(openExportCsv("p")).resolves.toBeNull();
    await deleteExportCsv("p");

    expect(bucket).toHaveBeenCalledWith("ats-exports-local");
    expect(file.delete).toHaveBeenCalledWith({ ignoreNotFound: true });
  });
});
