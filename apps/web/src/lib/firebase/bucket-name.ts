/**
 * 書類のバケットの名前。保存（storage.ts）・書き出し（export-storage.ts）・起動の確認（startup-check.ts）で同じ決め方を使う。
 * NEXT_PUBLIC_ の値はビルド時に埋め込まれるので、process.env.<名前> の形のまま参照する（変数を経由すると埋め込まれない）。
 * どちらも無ければ null（呼び出し側で「決められない」として扱う）
 */
export function documentsBucketName(): string | null {
  const explicit = process.env.FIREBASE_STORAGE_BUCKET?.trim();
  if (explicit) return explicit;
  const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID?.trim();
  return projectId ? `${projectId}.firebasestorage.app` : null;
}
