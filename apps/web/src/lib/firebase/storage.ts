import "server-only";
import { randomUUID } from "node:crypto";
import { getStorage } from "firebase-admin/storage";
import { adminApp } from "./admin";
import { documentsBucketName } from "./bucket-name";

function getBucket() {
  // 決められないときの扱いは今までどおり（既定の名前の形のまま。起動の確認とは別）
  const bucketName = documentsBucketName() ?? `${process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID}.firebasestorage.app`;
  return getStorage(adminApp).bucket(bucketName);
}

/**
 * 非公開のまま保存し、オブジェクトのパスを返す。このアプリはファイルを公開しない（makePublic を使わない）。
 * 画面には、権限を確かめる経路（/api/files/...）を通して渡す。LINE が取りに来る送信画像だけは
 * /api/line-images/<乱数> から認証なしで渡す。バケットに allUsers の閲覧を付けて公開してはいけない
 * （書類も含めて全部が公開になる）。
 */
async function uploadPrivate(path: string, buffer: Buffer, contentType: string): Promise<string> {
  await getBucket().file(path).save(buffer, { contentType });
  return path;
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

/** パスが、決まった場所（例: applicants/<id>/）の下にあるか。DB の値が想定外でも、ほかの場所を読まないため。 */
export function isUnder(path: string, prefix: string): boolean {
  return path.startsWith(prefix) && path.length > prefix.length;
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
  // 拡張子はファイル名から取らず、種類から決める（受け付けるのは PDF と JPG だけ）
  const ext = kind === "resume" ? "pdf" : "jpg";
  const path = `applicants/${applicantId}/${kind}-${Date.now()}.${ext}`;
  const buffer = Buffer.from(await file.arrayBuffer());
  return uploadPrivate(path, buffer, file.type || "application/octet-stream");
}

/**
 * 応募者ごとの場所（書類・写真と、応募者から届いた LINE の画像）にあるファイルをすべて消す。
 * 応募者を削除したときに使う。送った LINE の画像（line-outbound/）は一斉送信で複数の応募者に
 * 共有されるため、ここでは消さない。
 */
export async function deleteApplicantFiles(applicantId: string): Promise<void> {
  const bucket = getBucket();
  // 片方が失敗しても、もう片方の削除は最後まで待つ（消し残しを減らす）。失敗があれば最後に投げる
  const results = await Promise.allSettled(
    applicantFilePrefixes(applicantId).map((prefix) => bucket.deleteFiles({ prefix, force: true }))
  );
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) throw failed.reason;
}

/** 応募者ごとのファイルの置き場所。id の後ろに / を付け、ほかの応募者の場所に当たらないようにする。 */
export function applicantFilePrefixes(applicantId: string): string[] {
  return [`applicants/${applicantId}/`, `line-messages/${applicantId}/`];
}

/** 受信した画像の拡張子。種類から決める（受け取った名前は使わない） */
export function inboundImageExt(contentType: string): "png" | "jpg" {
  return contentType.includes("png") ? "png" : "jpg";
}

/**
 * 応募者から届いた LINE の画像を非公開で保存し、オブジェクトのパスを返す(FR032)。
 * 場所はイベント ID から決める（ADR-0004 の 4 節。再送・取り込みのやり直しでも同じ場所に上書きし、増えない）。
 * eventId は呼び出し側で ULID の形を確かめた値だけを渡す
 */
export async function saveInboundLineImage(
  applicantId: string,
  eventId: string,
  buffer: Buffer,
  contentType: string
): Promise<string> {
  const path = `line-messages/${applicantId}/in-${eventId}.${inboundImageExt(contentType)}`;
  return uploadPrivate(path, buffer, contentType);
}

/** 保存したファイルを消す。無くてもよい（記録に失敗したときの後片付け） */
export async function deleteStoredFile(path: string): Promise<void> {
  await getBucket().file(path).delete({ ignoreNotFound: true });
}

/** 応募者へ送る LINE の画像の保存先。ファイル名は乱数（推測できない）。 */
export const OUTBOUND_LINE_IMAGE_PREFIX = "line-outbound/";
/** /api/line-images/<name> で受け付けるファイル名（定義は proxy からも使う別のファイル） */
export { OUTBOUND_LINE_IMAGE_NAME } from "@/lib/line-image-name";

/**
 * 応募者へ送る LINE の画像を非公開で保存し、ファイル名を返す(FR032)。
 * LINE のサーバーが URL から画像を取りに来るため、アプリの /api/line-images/<name> から
 * 認証なしで渡す（バケットは個別の公開ができない設定のため。2026-12-26 小川さん決定）。
 * ファイル名は推測できない乱数にする。
 */
export async function uploadOutboundLineImage(
  buffer: Buffer,
  contentType: string
): Promise<string> {
  const ext = contentType.includes("png") ? "png" : "jpg";
  const name = `${randomUUID()}.${ext}`;
  await uploadPrivate(`${OUTBOUND_LINE_IMAGE_PREFIX}${name}`, buffer, contentType);
  return name;
}

/**
 * リッチメニュー画像を非公開で保存し、オブジェクトのパスを返す(FR034、管理画面でのプレビュー用)。
 * LINE へは画像を直接アップロードするので、ここを公開する必要はない。
 */
export async function uploadRichMenuImage(
  richMenuId: string,
  buffer: Buffer,
  contentType: string
): Promise<string> {
  const ext = contentType.includes("png") ? "png" : "jpg";
  const path = `rich-menus/${richMenuId}/${Date.now()}.${ext}`;
  return uploadPrivate(path, buffer, contentType);
}
