/**
 * メンテナンスの状態の JSON の形（ADR-0004 の 1 節。この ADR が正本）。
 * 状態のバケットに 1 つだけ置く。個人情報は入れない（連絡先は公開してよい値だけ）。
 *
 * proxy・Route Handler・切り替えのコマンドの 3 か所から使うので、サーバー専用の部品や DB に頼らない。
 */

export const MAINTENANCE_STATE_VERSION = 1;
/** 状態のバケットの中のオブジェクトの名前 */
export const MAINTENANCE_STATE_OBJECT = "state.json";
/** 実際に入れた期間を残す数 */
export const MAINTENANCE_WINDOWS_KEPT = 10;

export type MaintenanceBypass = {
  /** 発行ごとの短い ID。氏名を入れない */
  id: string;
  /** 通しの値の SHA-256（16 進） */
  hash: string;
  expiresAt: string;
};

export type MaintenanceWindow = {
  startedAt: string;
  /** まだ切っていない期間は無い */
  endedAt?: string;
};

export type MaintenanceState = {
  version: typeof MAINTENANCE_STATE_VERSION;
  enabled: boolean;
  /** 予定の開始・終了（予告の帯と終了予定の表示に使う） */
  startAt?: string;
  endAt?: string;
  serviceName?: string;
  contacts?: { staff?: string; applicant?: string };
  bypass: MaintenanceBypass[];
  windows: MaintenanceWindow[];
  updatedAt?: string;
  updatedBy?: string;
};

/** 状態を読んだときの壊れた形。読めないのと同じに扱う（ADR-0004: 消えた・壊れたで切にしない） */
export class MaintenanceStateInvalid extends Error {
  constructor(reason: string) {
    super(`メンテナンスの状態の形が正しくありません: ${reason}`);
  }
}

/** 文字の長さの上限（画面に出す値と ID）。大きすぎる値で画面やログを壊さない */
const MAX_TEXT = 200;

function isDateString(v: unknown): v is string {
  return typeof v === "string" && v.length <= 64 && !Number.isNaN(Date.parse(v));
}

function optionalDate(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (!isDateString(v)) throw new MaintenanceStateInvalid(`${key} が日時ではありません`);
  return v;
}

function optionalText(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || v.length > MAX_TEXT) throw new MaintenanceStateInvalid(`${key} が文字列ではありません`);
  return v;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** JSON の文字列を確かめて状態にする。形が違えば MaintenanceStateInvalid */
export function parseMaintenanceState(text: string): MaintenanceState {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new MaintenanceStateInvalid("JSON ではありません");
  }
  if (!isRecord(raw)) throw new MaintenanceStateInvalid("オブジェクトではありません");
  if (raw.version !== MAINTENANCE_STATE_VERSION) throw new MaintenanceStateInvalid("版が違います");
  if (typeof raw.enabled !== "boolean") throw new MaintenanceStateInvalid("enabled がありません");

  let contacts: MaintenanceState["contacts"];
  if (raw.contacts !== undefined && raw.contacts !== null) {
    if (!isRecord(raw.contacts)) throw new MaintenanceStateInvalid("contacts の形が違います");
    contacts = { staff: optionalText(raw.contacts, "staff"), applicant: optionalText(raw.contacts, "applicant") };
  }

  const bypassRaw = raw.bypass ?? [];
  if (!Array.isArray(bypassRaw) || bypassRaw.length > 100) throw new MaintenanceStateInvalid("bypass の形が違います");
  const bypass = bypassRaw.map((b) => {
    if (!isRecord(b)) throw new MaintenanceStateInvalid("bypass の形が違います");
    const id = optionalText(b, "id");
    const hash = b.hash;
    if (!id || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash) || !isDateString(b.expiresAt)) {
      throw new MaintenanceStateInvalid("bypass の形が違います");
    }
    return { id, hash, expiresAt: b.expiresAt };
  });

  const windowsRaw = raw.windows ?? [];
  if (!Array.isArray(windowsRaw) || windowsRaw.length > MAINTENANCE_WINDOWS_KEPT * 2) {
    throw new MaintenanceStateInvalid("windows の形が違います");
  }
  const windows = windowsRaw.map((w) => {
    if (!isRecord(w) || !isDateString(w.startedAt)) throw new MaintenanceStateInvalid("windows の形が違います");
    return { startedAt: w.startedAt, endedAt: optionalDate(w, "endedAt") };
  });

  return {
    version: MAINTENANCE_STATE_VERSION,
    enabled: raw.enabled,
    startAt: optionalDate(raw, "startAt"),
    endAt: optionalDate(raw, "endAt"),
    serviceName: optionalText(raw, "serviceName"),
    contacts,
    bypass,
    windows,
    updatedAt: optionalDate(raw, "updatedAt"),
    updatedBy: optionalText(raw, "updatedBy"),
  };
}

/** 何も入っていない状態（切）。切り替えのコマンドがオブジェクトの無いときに使う */
export function emptyMaintenanceState(): MaintenanceState {
  return { version: MAINTENANCE_STATE_VERSION, enabled: false, bypass: [], windows: [] };
}
