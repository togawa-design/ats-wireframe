/**
 * 本番の起動時の確認（ADR-0004 の 1 節「読み方」）。instrumentation.ts から呼ぶ。
 *
 * 本番（Cloud Run の上。K_SERVICE が入る）で、状態のバケットと受信のバケットの設定が片方でも欠けていたら、
 * 例外を投げて起動を止める。欠けたまま動くと、メンテナンスに切り替えられない、またはメンテナンス中の LINE の受信をためられない。
 * 2 つのバケットと書類のバケットが同じ名前になっている設定も止める（権限と 7 日で消すルールを分けるのが前提のため）。
 * 手元とテストでは、設定がなければこの機能は無効なので確かめない。
 */
export class MaintenanceConfigMissing extends Error {
  constructor(detail: string) {
    super(`メンテナンスの設定が足りません: ${detail}`);
  }
}

import { documentsBucketName } from "@/lib/firebase/bucket-name";

export function assertMaintenanceConfig(
  env: Record<string, string | undefined> = process.env,
  documents: string | null = documentsBucketName()
): void {
  if (!env.K_SERVICE) return;
  const state = env.MAINTENANCE_STATE_BUCKET?.trim();
  const inbox = env.LINE_INBOX_BUCKET?.trim();
  const missing = [!state && "MAINTENANCE_STATE_BUCKET", !inbox && "LINE_INBOX_BUCKET"].filter(Boolean);
  if (missing.length > 0) throw new MaintenanceConfigMissing(`${missing.join("・")} が設定されていません`);
  // 書類のバケットは、保存の処理と同じ決め方で決める（ビルド時に埋め込まれた値を含む）。決められなければ比べない
  const names = documents ? [state, inbox, documents] : [state, inbox];
  if (new Set(names).size !== names.length) {
    throw new MaintenanceConfigMissing("状態・受信・書類のバケットは、それぞれ別の名前にしてください");
  }
}
