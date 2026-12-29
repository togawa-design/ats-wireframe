import type { WatchResult } from './watcher-core';

/**
 * 1 回の監視の結果を、HTTP のステータスと構造化ログ（全社の監視ルール §3.2）に対応づける。
 *
 * 媒体側の失敗を 200 で返すと、Cloud Run の 5xx の監視でも Cloud Scheduler の実行結果でも
 * 気づけない（2026-12 に storageState が空のまま 1 か月以上誰も気づかなかった）。そのため失敗は 5xx で返す。
 *   - ok              → 200
 *   - session_expired → 503（人が再ログインして storageState を入れ直すまで続く）
 *   - error           → 500（storageState が無い・画面の取得に失敗した など）
 * Scheduler の再試行は 0 回の設定なので、5xx にしても同じ処理が繰り返されることはない。
 */
export function httpStatusFor(status: WatchResult['status']): number {
  switch (status) {
    case 'ok':
      return 200;
    case 'session_expired':
      return 503;
    case 'error':
      return 500;
  }
}

export type RunLogEntry = {
  severity: 'INFO' | 'WARNING' | 'ERROR';
  message: string;
  event: 'rpa.watch.succeeded' | 'rpa.watch.failed';
  result: 'success' | 'failure';
  media: string;
  /** 失敗の理由: session_expired / error / exception */
  reason?: string;
  /** 失敗の詳細（エラーメッセージ）。応募者の情報は入れない。長すぎるものは切る */
  detail?: string;
  newCount?: number;
  totalCount?: number;
  requestId?: string;
};

const DETAIL_MAX = 300;

function truncate(text: string | undefined): string | undefined {
  if (!text) return undefined;
  return text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX)}…` : text;
}

export type RunResponseBody = Omit<WatchResult, 'newRecords'>;

/**
 * HTTP の応答の本文。応募者の一覧（newRecords）は個人情報なので入れない。
 * 呼び出し元の Cloud Scheduler は本文を使わず、新着は DB（applicant_watch_new_log）に残る。
 */
export function responseBodyFor(result: WatchResult): RunResponseBody {
  const { newRecords: _omit, ...body } = result;
  return body;
}

/** 監視の結果から構造化ログの 1 行を作る。応募者の一覧（newRecords）は個人情報なので出さない。 */
export function logEntryFor(media: string, result: WatchResult, requestId?: string): RunLogEntry {
  if (result.status === 'ok' && result.warning) {
    // 0 件が続いて ok に戻したとき。取得の失敗が続いている可能性も残るので、理由を残して WARNING にする
    return {
      severity: 'WARNING',
      message: '媒体の監視は成功扱いにしましたが、一覧が 0 件のままです',
      event: 'rpa.watch.succeeded',
      result: 'success',
      media,
      detail: truncate(result.detail),
      newCount: result.newCount,
      totalCount: result.totalCount,
      requestId,
    };
  }
  if (result.status === 'ok') {
    return {
      severity: 'INFO',
      message: `媒体の監視に成功しました（新着 ${result.newCount} 件）`,
      event: 'rpa.watch.succeeded',
      result: 'success',
      media,
      newCount: result.newCount,
      totalCount: result.totalCount,
      requestId,
    };
  }
  return {
    severity: 'ERROR',
    message:
      result.status === 'session_expired'
        ? '媒体のセッションが切れています。再ログインして storageState を入れ直してください'
        : '媒体の監視に失敗しました',
    event: 'rpa.watch.failed',
    result: 'failure',
    media,
    reason: result.status,
    detail: truncate(result.detail),
    requestId,
  };
}

/** runWatcher が例外で止まったとき（DB への書き込み失敗など）の構造化ログ。 */
export function logEntryForException(media: string, err: unknown, requestId?: string): RunLogEntry {
  return {
    severity: 'ERROR',
    message: '媒体の監視が例外で止まりました',
    event: 'rpa.watch.failed',
    result: 'failure',
    media,
    reason: 'exception',
    detail: truncate(err instanceof Error ? err.message : String(err)),
    requestId,
  };
}

/** Cloud Run が付ける X-Cloud-Trace-Context（TRACE_ID/SPAN_ID;o=1）からトレース ID を取る。 */
export function requestIdFrom(traceHeader: string | undefined): string | undefined {
  const id = traceHeader?.split('/')[0];
  return id || undefined;
}

/** 構造化ログを標準出力に JSON 1 行で書く（Cloud Logging が severity と各項目を解析する）。 */
export function writeLog(entry: RunLogEntry): void {
  console.log(JSON.stringify(entry));
}
