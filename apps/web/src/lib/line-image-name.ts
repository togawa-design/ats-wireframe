/**
 * /api/line-images/<name> で受け付けるファイル名（uuid と拡張子だけ）。
 * proxy（メンテナンス中の振り分け）からも使うので、サーバー専用の部品に頼らないファイルに置く。
 */
export const OUTBOUND_LINE_IMAGE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png)$/;
