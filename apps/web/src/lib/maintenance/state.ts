/**
 * メンテナンスの状態を読む（ADR-0004 の 1 節「読み方」「状態を読めないとき」）。
 *
 * - 状態は専用の非公開のバケットの JSON 1 つ。値は globalThis に 15 秒持ち（proxy とルートで共有）、
 *   切れたらそのリクエストで読み直す。定期のタイマーは使わない（リクエストの外で CPU が保証されないため）
 * - 時間切れは 2 秒。同時のリクエストは 1 つの読み取りを待つ
 * - 読めない・オブジェクトがない・形が壊れている、はどれも「読み取りの失敗」。間隔を空けて（5 秒）読み直す
 * - 画面向けは直前に読めた値を使う（一度も読めていなければ通常どおり）。裏の処理は「不明」として扱う
 * - バケットの設定がなければこの機能は無効（本番で欠けたら起動を止める確認は startup-check.ts）
 */
import {
  MAINTENANCE_STATE_OBJECT,
  MaintenanceStateInvalid,
  parseMaintenanceState,
  type MaintenanceState,
} from "./state-schema";

const CACHE_MS = 15_000;
const RETRY_AFTER_FAILURE_MS = 5_000;
const READ_TIMEOUT_MS = 2_000;
/**
 * 一度も読めていない間の時間切れ。初回は firebase-admin の読み込みと認証情報の取得が入り、2 秒では足りないことがある。
 * ここで時間切れになると、メンテナンス中でも「通常どおり」で開いてしまうので、初回だけ長くする
 */
const FIRST_READ_TIMEOUT_MS = 8_000;

export type MaintenanceSnapshot =
  /** 機能が無効（バケットの設定がない） */
  | { status: "disabled" }
  /** 直近の読み取りが成功した */
  | { status: "ok"; state: MaintenanceState }
  /** 直近の読み取りが失敗した。lastKnown は直前に読めた値（一度も読めていなければ null） */
  | { status: "failed"; lastKnown: MaintenanceState | null };

type CacheEntry = {
  snapshot: MaintenanceSnapshot;
  /** この時刻を過ぎたら読み直す */
  expiresAt: number;
  lastKnown: MaintenanceState | null;
  inflight: Promise<MaintenanceSnapshot> | null;
  /** 読み取りの通し番号。遅れて届いた古い結果で、新しい結果を上書きしないため */
  seq: number;
  /** 最後に成功した読み取りの番号 */
  okSeq: number;
};

type Reader = (bucket: string, object: string) => Promise<string>;

const GLOBAL_KEY = Symbol.for("ats.maintenanceState");
type GlobalWithCache = typeof globalThis & { [GLOBAL_KEY]?: CacheEntry; [READER_KEY]?: Reader };
const READER_KEY = Symbol.for("ats.maintenanceStateReader");

export function maintenanceStateBucket(): string | null {
  return process.env.MAINTENANCE_STATE_BUCKET?.trim() || null;
}

/** 手元のエミュレーターに向けているときだけ、保持の時間を短くできる（E2E 用。本番では効かない） */
function cacheMs(): number {
  if (process.env.FIREBASE_STORAGE_EMULATOR_HOST) {
    const v = Number(process.env.MAINTENANCE_STATE_CACHE_MS);
    if (Number.isFinite(v) && v >= 0) return v;
  }
  return CACHE_MS;
}

async function defaultReader(bucket: string, object: string): Promise<string> {
  // firebase-admin の読み込みは、機能が有効なときだけにする（proxy は全リクエストを通るため）
  const [{ getStorage }, { adminApp }] = await Promise.all([
    import("firebase-admin/storage"),
    import("@/lib/firebase/admin"),
  ]);
  const [buf] = await getStorage(adminApp).bucket(bucket).file(object).download();
  return buf.toString("utf8");
}

function reader(): Reader {
  return (globalThis as GlobalWithCache)[READER_KEY] ?? defaultReader;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

function classifyError(e: unknown): string {
  if (e instanceof Error && e.message === "timeout") return "timeout";
  if (e instanceof MaintenanceStateInvalid) return "invalid";
  const code = (e as { code?: unknown })?.code;
  if (code === 404) return "not_found";
  if (code === 403 || code === 401) return "forbidden";
  return "read_error";
}

/**
 * 構造化ログ（security-log と同じ形の JSON 1 行）。proxy からも呼ぶので、next/headers や server-only に頼らずに出す。
 */
function logStateReadFailed(reason: string): void {
  try {
    console.log(
      JSON.stringify({
        severity: "WARNING",
        message: "メンテナンスの状態を読めませんでした",
        event: "maintenance.state_read_failed",
        result: "failure",
        reason,
      })
    );
  } catch {
    // ログが出せなくても続ける
  }
}

async function load(bucket: string, entry: CacheEntry): Promise<MaintenanceSnapshot> {
  const seq = ++entry.seq;
  const read = reader()(bucket, MAINTENANCE_STATE_OBJECT);
  const accept = (text: string) => {
    // より新しい読み取りがすでに成功していれば、この結果は使わない
    if (seq < entry.okSeq) return;
    const state = parseMaintenanceState(text);
    entry.okSeq = seq;
    entry.lastKnown = state;
    entry.snapshot = { status: "ok", state };
    entry.expiresAt = Date.now() + cacheMs();
  };
  try {
    accept(await withTimeout(read, entry.lastKnown ? READ_TIMEOUT_MS : FIRST_READ_TIMEOUT_MS));
  } catch (e) {
    if (classifyError(e) === "timeout") {
      // 時間切れの後に届いた結果も、次のリクエストから使う（ほかの読み取りがまだ始まっていなければ）
      read.then(
        (text) => {
          try {
            accept(text);
          } catch {
            // 形が壊れていれば、次の読み直しで失敗として扱う
          }
        },
        () => {}
      );
    }
    entry.snapshot = { status: "failed", lastKnown: entry.lastKnown };
    entry.expiresAt = Date.now() + Math.min(RETRY_AFTER_FAILURE_MS, cacheMs());
    // 中身・バケット名は出さない。理由の分類だけ
    logStateReadFailed(classifyError(e));
  }
  return entry.snapshot;
}

/** 今の状態を返す。保持が切れていれば読み直す（同時の呼び出しは 1 つの読み取りを待つ） */
export async function getMaintenanceSnapshot(): Promise<MaintenanceSnapshot> {
  const bucket = maintenanceStateBucket();
  if (!bucket) return { status: "disabled" };

  const g = globalThis as GlobalWithCache;
  let entry = g[GLOBAL_KEY];
  if (!entry) {
    entry = { snapshot: { status: "failed", lastKnown: null }, expiresAt: 0, lastKnown: null, inflight: null, seq: 0, okSeq: 0 };
    g[GLOBAL_KEY] = entry;
  }
  if (Date.now() < entry.expiresAt) return entry.snapshot;
  if (entry.inflight) return entry.inflight;
  const e = entry;
  const p = load(bucket, e).finally(() => {
    e.inflight = null;
  });
  e.inflight = p;
  return p;
}

/** 画面と画面向けの API が使う値。失敗なら直前に読めた値、一度も読めていなければ null（通常どおり） */
export function stateForScreens(snapshot: MaintenanceSnapshot): MaintenanceState | null {
  if (snapshot.status === "ok") return snapshot.state;
  if (snapshot.status === "failed") return snapshot.lastKnown;
  return null;
}

/** 画面向けに、メンテナンス中か */
export function isMaintenanceForScreens(snapshot: MaintenanceSnapshot): boolean {
  return stateForScreens(snapshot)?.enabled === true;
}

/**
 * 「切」と確かめられたか（ログアウトや裏の処理が DB に触れてよいか）。入と不明はどちらも false。
 * 機能が無効なら切として扱う。
 */
export function isConfirmedOff(snapshot: MaintenanceSnapshot): boolean {
  if (snapshot.status === "disabled") return true;
  return snapshot.status === "ok" && !snapshot.state.enabled;
}

/** テスト用: 保持を消し、読み取りを差し替える */
export function __resetMaintenanceStateForTest(readerOverride?: Reader): void {
  const g = globalThis as GlobalWithCache;
  delete g[GLOBAL_KEY];
  if (readerOverride) g[READER_KEY] = readerOverride;
  else delete g[READER_KEY];
}
