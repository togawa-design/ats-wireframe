import "server-only";
import { randomUUID } from "node:crypto";
import { getStorage } from "firebase-admin/storage";
import { adminApp } from "./admin";

function getBucket() {
  const bucketName =
    process.env.FIREBASE_STORAGE_BUCKET ??
    `${process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID}.firebasestorage.app`;
  return getStorage(adminApp).bucket(bucketName);
}

/**
 * 非公開のまま保存し、オブジェクトのパスを返す。
 * 個人情報（書類・応募者から届いた画像）はこちら。画面には、権限を確かめる経路
 * （/api/files/...）を通して渡す。公開 URL は作らない。
 */
async function uploadPrivate(path: string, buffer: Buffer, contentType: string): Promise<string> {
  await getBucket().file(path).save(buffer, { contentType });
  return path;
}

/**
 * 公開して URL を返す。LINE のサーバーが取りに来る画像（送信する画像・リッチメニュー）だけに使う。
 * パスには推測できない乱数を入れる。
 */
async function uploadPublic(path: string, buffer: Buffer, contentType: string): Promise<string> {
  const bucket = getBucket();
  const storageFile = bucket.file(path);
  await storageFile.save(buffer, { contentType });
  await storageFile.makePublic();
  return `https://storage.googleapis.com/${bucket.name}/${path}`;
}

/**
 * DB に入っている値（パス、または以前の公開 URL）から、オブジェクトのパスを取り出す。
 * このバケットの URL でなければ null（ほかの場所のファイルは読まない）。
 */
export function objectPathFrom(stored: string): string | null {
  if (!stored) return null;
  if (!stored.startsWith("https://")) return stored.includes("..") ? null : stored;
  const prefix = `https://storage.googleapis.com/${getBucket().name}/`;
  if (!stored.startsWith(prefix)) return null;
  const path = stored.slice(prefix.length);
  return path && !path.includes("..") ? path : null;
}

/** 非公開のファイルを読む。無ければ null。 */
export async function readStoredFile(
  path: string
): Promise<{ buffer: Buffer; contentType: string } | null> {
  const storageFile = getBucket().file(path);
  const [exists] = await storageFile.exists();
  if (!exists) return null;
  const [[buffer], [metadata]] = await Promise.all([storageFile.download(), storageFile.getMetadata()]);
  return { buffer, contentType: String(metadata.contentType ?? "application/octet-stream") };
}

/** 応募者の書類・画像を非公開で保存し、オブジェクトのパスを返す(FR002)。 */
export async function uploadApplicantFile(
  applicantId: string,
  kind: "resume" | "photo",
  file: File
): Promise<string> {
  const ext = file.name.split(".").pop()?.toLowerCase() || "bin";
  const path = `applicants/${applicantId}/${kind}-${Date.now()}.${ext}`;
  const buffer = Buffer.from(await file.arrayBuffer());
  return uploadPrivate(path, buffer, file.type || "application/octet-stream");
}

/** 応募者から届いた LINE の画像を非公開で保存し、オブジェクトのパスを返す(FR032)。 */
export async function uploadInboundLineImage(
  applicantId: string,
  buffer: Buffer,
  contentType: string
): Promise<string> {
  const ext = contentType.includes("png") ? "png" : "jpg";
  const path = `line-messages/${applicantId}/in-${Date.now()}-${randomUUID()}.${ext}`;
  return uploadPrivate(path, buffer, contentType);
}

/**
 * 応募者へ送る LINE の画像を保存し、公開 URL を返す(FR032)。
 * LINE のサーバーが URL から画像を取りに来るため、公開が要る。パスは推測できない乱数にする。
 */
export async function uploadOutboundLineImage(
  buffer: Buffer,
  contentType: string
): Promise<string> {
  const ext = contentType.includes("png") ? "png" : "jpg";
  const path = `line-outbound/${randomUUID()}.${ext}`;
  return uploadPublic(path, buffer, contentType);
}

/** リッチメニュー画像をFirebase Storageに保管し、公開URLを返す(FR034、管理画面でのプレビュー用)。 */
export async function uploadRichMenuImage(
  richMenuId: string,
  buffer: Buffer,
  contentType: string
): Promise<string> {
  const ext = contentType.includes("png") ? "png" : "jpg";
  const path = `rich-menus/${richMenuId}/${Date.now()}.${ext}`;
  return uploadPublic(path, buffer, contentType);
}
