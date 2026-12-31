/**
 * 開いたままの画面が、状態の入口 `GET /api/maintenance` から状態を受け取る仕組み（ADR-0004 の 6 節）。
 *
 * - 画面に部品がいくつあっても、問い合わせは 1 本にまとめる（同時の問い合わせは相乗りする）
 * - 表示中だけ 30 秒ごと（0〜5 秒ずらす）、画面に戻ったとき、送信が失敗したときに確かめる
 * - 確認そのものが失敗したときは、直前の値のまま（通信の不調で表示を変えない。画面の仕様 7.1）
 * - 版の識別子は、この画面が最初に受け取った値と比べる（ビルドの値を画面に埋め込まない）
 */
import { useSyncExternalStore } from "react";
import type { PublicMaintenanceStatus } from "./public-status";

export const POLL_INTERVAL_MS = 30_000;
export const POLL_JITTER_MS = 5_000;
/** 画面に戻ったときの確認を、この間隔より短く繰り返さない */
const MIN_REFETCH_MS = 5_000;

export type ClientMaintenanceStatus = PublicMaintenanceStatus & {
  /** この画面が最初に受け取った版と違う（リリースで画面が新しくなった） */
  buildChanged: boolean;
};

type Listener = () => void;

let current: ClientMaintenanceStatus | null = null;
let firstBuild: string | null = null;
let inflight: Promise<ClientMaintenanceStatus | null> | null = null;
let lastFetchAt = 0;
const listeners = new Set<Listener>();
let timer: ReturnType<typeof setTimeout> | null = null;

function isStatus(v: unknown): v is PublicMaintenanceStatus {
  if (!v || typeof v !== "object") return false;
  const s = v as Record<string, unknown>;
  const optionalString = (x: unknown) => x === undefined || typeof x === "string";
  return (
    typeof s.maintenance === "boolean" &&
    typeof s.stateKnown === "boolean" &&
    typeof s.overdue === "boolean" &&
    typeof s.bypass === "boolean" &&
    typeof s.build === "string" &&
    optionalString(s.startAt) &&
    optionalString(s.endAt)
  );
}

function sameStatus(a: ClientMaintenanceStatus | null, b: ClientMaintenanceStatus): boolean {
  return (
    !!a &&
    a.maintenance === b.maintenance &&
    a.stateKnown === b.stateKnown &&
    a.overdue === b.overdue &&
    a.bypass === b.bypass &&
    a.startAt === b.startAt &&
    a.endAt === b.endAt &&
    a.build === b.build &&
    a.buildChanged === b.buildChanged
  );
}

function emit() {
  for (const l of listeners) l();
}

/** 状態を問い合わせる。失敗したときは null を返し、直前の値は変えない */
export function refreshMaintenanceStatus(): Promise<ClientMaintenanceStatus | null> {
  if (inflight) return inflight;
  lastFetchAt = Date.now();
  inflight = (async () => {
    try {
      const res = await fetch("/api/maintenance", { cache: "no-store", credentials: "same-origin" });
      if (!res.ok) return null;
      const body: unknown = await res.json();
      if (!isStatus(body)) return null;
      if (firstBuild === null) firstBuild = body.build;
      const next: ClientMaintenanceStatus = { ...body, buildChanged: body.build !== firstBuild };
      // 変わっていなければ同じ値を保ち、画面を描き直させない（読み上げも繰り返さない）
      if (!sameStatus(current, next)) {
        current = next;
        emit();
      }
      return current;
    } catch {
      return null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** 直前に受け取った状態（一度も受け取っていなければ null） */
export function getMaintenanceStatus(): ClientMaintenanceStatus | null {
  return current;
}

/** メンテナンス中で、この人は通っていない（送っても止められる） */
export function isBlockedByMaintenance(s: ClientMaintenanceStatus | null): boolean {
  return !!s && s.maintenance && !s.bypass;
}

function visible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

function schedule() {
  if (timer) clearTimeout(timer);
  timer = setTimeout(tick, POLL_INTERVAL_MS + Math.floor(Math.random() * POLL_JITTER_MS));
}

function tick() {
  timer = null;
  if (listeners.size === 0) return;
  // 隠れている間は問い合わせない。戻ったときに確かめる
  if (visible()) void refreshMaintenanceStatus();
  schedule();
}

function onVisibility() {
  if (!visible() || listeners.size === 0) return;
  if (Date.now() - lastFetchAt >= MIN_REFETCH_MS) void refreshMaintenanceStatus();
}

function start() {
  document.addEventListener("visibilitychange", onVisibility);
  // 開いた直後にも 1 回確かめる（予告の帯と、通しの目印を開いたままの画面で直すため）
  if (visible()) void refreshMaintenanceStatus();
  schedule();
}

function stop() {
  document.removeEventListener("visibilitychange", onVisibility);
  if (timer) clearTimeout(timer);
  timer = null;
}

export function subscribeMaintenanceStatus(listener: Listener): () => void {
  listeners.add(listener);
  if (listeners.size === 1) start();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) stop();
  };
}

/** 状態を画面の部品で使う。サーバーの描画と最初の描画では null（まだ分からない） */
export function useMaintenanceStatus(): ClientMaintenanceStatus | null {
  return useSyncExternalStore(subscribeMaintenanceStatus, getMaintenanceStatus, () => null);
}

/** テスト用: 持っている値と問い合わせの予定を消す */
export function resetMaintenanceStatusForTest() {
  stop();
  current = null;
  firstBuild = null;
  inflight = null;
  lastFetchAt = 0;
  listeners.clear();
}
