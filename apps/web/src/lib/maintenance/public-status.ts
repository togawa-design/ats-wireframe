/**
 * 状態の入口 `GET /api/maintenance` が返す値（ADR-0004 の 6 節）。
 * 返すのは、メンテナンス中か・終了予定・過ぎたか・予定・通っているか・版の識別子だけ。
 * 連絡先とハッシュは返さない。入でないときの予定は、開始の 24 時間前より前には返さない。
 */
import type { MaintenanceState } from "./state-schema";

export const SCHEDULE_NOTICE_MS = 24 * 60 * 60 * 1000;

export type PublicMaintenanceStatus = {
  maintenance: boolean;
  /** 状態を一度も読めていない（maintenance: false は「通常どおり動かしている」だけで、終わったとは限らない） */
  stateKnown: boolean;
  startAt?: string;
  endAt?: string;
  overdue: boolean;
  /** 確認用の通しで通っているか（通しは PR 2 で入れる） */
  bypass: boolean;
  /** 画面の版（ビルドのたびに作る乱数）。開いたままの画面が、版が変わったかを知るため */
  build: string;
};

function time(v: string | undefined): number | null {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

export function publicMaintenanceStatus(
  state: MaintenanceState | null,
  now: Date,
  build: string,
  bypass = false,
  stateKnown = true
): PublicMaintenanceStatus {
  const nowMs = now.getTime();
  const end = time(state?.endAt);
  if (state?.enabled) {
    return {
      maintenance: true,
      stateKnown,
      endAt: end !== null ? state.endAt : undefined,
      overdue: end !== null && end <= nowMs,
      bypass,
      build,
    };
  }
  const start = time(state?.startAt);
  // 予定は開始と終了の両方が要る。24 時間前より前、終了予定を過ぎた予定は返さない
  const showSchedule = start !== null && end !== null && nowMs >= start - SCHEDULE_NOTICE_MS && nowMs < end;
  return {
    maintenance: false,
    stateKnown,
    startAt: showSchedule ? state?.startAt : undefined,
    endAt: showSchedule ? state?.endAt : undefined,
    overdue: false,
    bypass,
    build,
  };
}
