import "server-only";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getStorage } from "firebase-admin/storage";
import { adminApp } from "@/lib/firebase/admin";
import { CSV_BOM, csvHeaderLine, csvLines, type CsvHeaders } from "@/lib/csv";

/**
 * 書き出しのファイルの置き場所（ADR-0003）。書類のバケットとは別の、専用の非公開のバケットを使う。
 * 設定がなければ使わない（書類のバケットに置き換えない）。エミュレーターでは決まった名前を使う。
 */
function exportBucket() {
  const name = process.env.EXPORT_BUCKET?.trim() || (process.env.FIREBASE_STORAGE_EMULATOR_HOST ? "ats-exports-local" : "");
  // 書類のバケットと同じ名前は使わない（1 日で消すルールと権限の分離が前提のため）
  const documentsBucket =
    process.env.FIREBASE_STORAGE_BUCKET ?? `${process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID}.firebasestorage.app`;
  if (!name || name === documentsBucket) throw new ExportStorageNotConfigured();
  return getStorage(adminApp).bucket(name);
}

export class ExportStorageNotConfigured extends Error {
  constructor() {
    super("書き出しのバケットが設定されていません");
  }
}

/** パスは ID だけで作る（氏名や条件を入れない） */
export function exportObjectPath(jobId: string): string {
  return `exports/${jobId}.csv`;
}

/** 行の塊を CSV にして、ストリームでバケットに書く。書いた行数を返す。失敗したら例外（呼び出し側で最初から作り直す） */
export async function writeExportCsv(
  path: string,
  headers: CsvHeaders<Record<string, string>>,
  batches: AsyncGenerator<Record<string, string>[], void, unknown>
): Promise<number> {
  let rows = 0;
  async function* chunks() {
    yield CSV_BOM + csvHeaderLine(headers);
    for await (const batch of batches) {
      rows += batch.length;
      yield "\r\n" + csvLines(batch, headers).join("\r\n");
    }
  }
  const file = exportBucket().file(path);
  await pipeline(
    Readable.from(chunks()),
    file.createWriteStream({
      resumable: false,
      contentType: "text/csv; charset=utf-8",
      metadata: { cacheControl: "private, no-store" },
    })
  );
  return rows;
}

/** ファイルを読むストリーム。無ければ null */
export async function openExportCsv(path: string): Promise<ReadableStream<Uint8Array> | null> {
  const file = exportBucket().file(path);
  const [exists] = await file.exists();
  if (!exists) return null;
  return Readable.toWeb(file.createReadStream()) as ReadableStream<Uint8Array>;
}

/** ファイルを消す。無くてもよい */
export async function deleteExportCsv(path: string): Promise<void> {
  await exportBucket().file(path).delete({ ignoreNotFound: true });
}
