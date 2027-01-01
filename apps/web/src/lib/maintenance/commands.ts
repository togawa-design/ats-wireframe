/**
 * 切り替えのコマンドが状態に加える変更（ADR-0004 の 1 節「切り替えの操作」）。
 * 読み書きは scripts/maintenance.ts が行い、ここは状態を受け取って新しい状態を返すだけ（テストしやすくするため）。
 */
import type { IssuedBypass } from "./bypass";
import { MAINTENANCE_WINDOWS_KEPT, type MaintenanceState } from "./state-schema";

/** 同時に持てる通しの数（状態の JSON の確かめの上限 100 より十分小さく） */
const MAX_BYPASS = 50;

export class MaintenanceCommandError extends Error {}

const DEFAULT_DURATION_MS = 2 * 60 * 60 * 1000;
const MAX_TEXT = 200;

/** 日時の入力。時差（Z か +09:00 など）を必須にして、端末の時刻の設定で解釈がずれないようにする */
export function parseCommandDate(value: string | undefined, name: string): Date {
  if (!value) throw new MaintenanceCommandError(`${name} を指定してください（例: 2027-01-05T22:00+09:00）`);
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(value)) {
    throw new MaintenanceCommandError(`${name} には時差を付けてください（例: 2027-01-05T22:00+09:00）`);
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new MaintenanceCommandError(`${name} を日時として読めません`);
  // 2 月 30 日のような存在しない日付を、繰り上げて受け付けない
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!m) throw new MaintenanceCommandError(`${name} は 2027-01-05T22:00+09:00 の形で指定してください`);
  const [year, month, day, hour, minute] = m.slice(1).map(Number);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth || hour > 23 || minute > 59) {
    throw new MaintenanceCommandError(`${name} に存在しない日時が入っています`);
  }
  return d;
}

function stamp(state: MaintenanceState, now: Date): MaintenanceState {
  return { ...state, updatedAt: now.toISOString(), updatedBy: "cli" };
}

function future(v: string | undefined, now: Date): Date | null {
  if (!v) return null;
  const d = new Date(v);
  return d.getTime() > now.getTime() ? d : null;
}

/** 予定を入れる。開始と終了はどちらも必須 */
export function applySchedule(state: MaintenanceState, start: Date, end: Date, now: Date): MaintenanceState {
  if (state.enabled) throw new MaintenanceCommandError("メンテナンス中は予定を入れられません（extend で終了予定を延ばしてください）");
  if (end.getTime() <= start.getTime()) throw new MaintenanceCommandError("終了は開始より後にしてください");
  if (end.getTime() <= now.getTime()) throw new MaintenanceCommandError("終了が過ぎています");
  return stamp({ ...state, startAt: start.toISOString(), endAt: end.toISOString() }, now);
}

/** 予定を取り消す */
export function applyCancel(state: MaintenanceState, now: Date): MaintenanceState {
  if (state.enabled) throw new MaintenanceCommandError("メンテナンス中は取り消せません（off で切ってください）");
  const next = { ...state };
  delete next.startAt;
  delete next.endAt;
  return stamp(next, now);
}

/**
 * 入にする。終了予定は、指定があればその時刻、なければ予定の終了（未来のとき）、どちらもなければ 2 時間後。
 * 実際に入れた期間（windows）に開始を足す（掃除役がジョブの待ち時間から引く）。
 */
export function applyOn(state: MaintenanceState, until: Date | undefined, now: Date): MaintenanceState {
  if (state.enabled) throw new MaintenanceCommandError("すでにメンテナンス中です");
  if (until && until.getTime() <= now.getTime()) throw new MaintenanceCommandError("終了予定が過ぎています");
  const end = until ?? future(state.endAt, now) ?? new Date(now.getTime() + DEFAULT_DURATION_MS);
  const windows = [...state.windows, { startedAt: now.toISOString() }].slice(-MAINTENANCE_WINDOWS_KEPT);
  return stamp({ ...state, enabled: true, startAt: state.startAt ?? now.toISOString(), endAt: end.toISOString(), windows }, now);
}

/** 終了予定を延ばす */
export function applyExtend(state: MaintenanceState, until: Date, now: Date): MaintenanceState {
  if (!state.enabled) throw new MaintenanceCommandError("メンテナンス中ではありません");
  if (until.getTime() <= now.getTime()) throw new MaintenanceCommandError("終了予定が過ぎています");
  return stamp({ ...state, endAt: until.toISOString() }, now);
}

/** 切にする。期間に終了を書き、通しと予定を消す */
export function applyOff(state: MaintenanceState, now: Date): MaintenanceState {
  if (!state.enabled) throw new MaintenanceCommandError("メンテナンス中ではありません");
  const windows = state.windows.map((w, i) =>
    i === state.windows.length - 1 && !w.endedAt ? { ...w, endedAt: now.toISOString() } : w
  );
  const next: MaintenanceState = { ...state, enabled: false, bypass: [], windows };
  delete next.startAt;
  delete next.endAt;
  return stamp(next, now);
}

/**
 * 確認用の通しを足す（ADR-0004 の 3 節）。期限の切れたものはここで消す。
 * 入の前にも発行できる（off で全部消える）
 */
export function applyBypassIssue(state: MaintenanceState, issued: IssuedBypass, now: Date): MaintenanceState {
  const alive = state.bypass.filter((b) => Date.parse(b.expiresAt) > now.getTime());
  if (alive.length >= MAX_BYPASS) throw new MaintenanceCommandError(`通しは同時に ${MAX_BYPASS} 個までです`);
  if (alive.some((b) => b.id === issued.entry.id)) throw new MaintenanceCommandError("発行 ID が重なりました。もう一度実行してください");
  return stamp({ ...state, bypass: [...alive, issued.entry] }, now);
}

/** 発行 ID を指定して通しを無効にする */
export function applyBypassRevoke(state: MaintenanceState, id: string, now: Date): MaintenanceState {
  if (!state.bypass.some((b) => b.id === id)) throw new MaintenanceCommandError(`発行 ID ${id} の通しはありません`);
  return stamp({ ...state, bypass: state.bypass.filter((b) => b.id !== id) }, now);
}

export type InfoInput = { serviceName?: string; contactStaff?: string; contactApplicant?: string };

/** 画面に出す値（サービス名・連絡先）を変える。空の文字は消す。指定しなかった値はそのまま */
export function applyInfo(state: MaintenanceState, input: InfoInput, now: Date): MaintenanceState {
  for (const v of [input.serviceName, input.contactStaff, input.contactApplicant]) {
    if (v !== undefined && v.length > MAX_TEXT) throw new MaintenanceCommandError(`値は ${MAX_TEXT} 文字までにしてください`);
  }
  const clean = (v: string | undefined, old: string | undefined) => (v === undefined ? old : v.trim() || undefined);
  const contacts = {
    staff: clean(input.contactStaff, state.contacts?.staff),
    applicant: clean(input.contactApplicant, state.contacts?.applicant),
  };
  const next: MaintenanceState = {
    ...state,
    serviceName: clean(input.serviceName, state.serviceName),
    contacts: contacts.staff || contacts.applicant ? contacts : undefined,
  };
  if (!next.serviceName) delete next.serviceName;
  if (!next.contacts) delete next.contacts;
  return stamp(next, now);
}

/** status で出す内容。通しのハッシュは出さない */
export function describeState(state: MaintenanceState): Record<string, unknown> {
  return {
    enabled: state.enabled,
    startAt: state.startAt ?? null,
    endAt: state.endAt ?? null,
    serviceName: state.serviceName ?? null,
    contacts: state.contacts ?? null,
    bypass: state.bypass.map((b) => ({ id: b.id, expiresAt: b.expiresAt })),
    windows: state.windows,
    updatedAt: state.updatedAt ?? null,
  };
}
