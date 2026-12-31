/**
 * 裏のジョブとメンテナンス（ADR-0004 の 5 節・7 節）。
 *
 * - ワーカーと掃除役は、入か不明（状態を読めない）なら DB と LINE に触れず、後回しにする
 * - 掃除役は、切った後に「直近のメンテナンスの終了より前に最後に更新された」ジョブを、試行の回数を増やさずに積み直す
 * - 順番待ちの 24 時間の条件は、待った時間からメンテナンスの期間（windows）と重なる時間を引いて数える
 * - 戻し忘れ（入のまま終了予定を過ぎた）は、掃除役が毎回 ERROR のログを出す（直前に読めた値で判断）
 *
 * DB とサーバー専用の部品に頼らない（単体テストで中身を確かめるため）。
 */
import type { MaintenanceSnapshot } from "./state";
import type { MaintenanceState, MaintenanceWindow } from "./state-schema";

export type JobsGate =
  /** 切と確かめられた（または機能が無効）。windows は直近に実際に入れた期間 */
  | { run: true; windows: MaintenanceWindow[] }
  /** 入か不明。DB と LINE に触れない。lastKnown は戻し忘れの確認に使う直前の値 */
  | { run: false; reason: "maintenance" | "state_unknown"; lastKnown: MaintenanceState | null };

export function jobsGate(snapshot: MaintenanceSnapshot): JobsGate {
  if (snapshot.status === "disabled") return { run: true, windows: [] };
  if (snapshot.status === "ok") {
    if (!snapshot.state.enabled) return { run: true, windows: snapshot.state.windows };
    return { run: false, reason: "maintenance", lastKnown: snapshot.state };
  }
  return { run: false, reason: "state_unknown", lastKnown: snapshot.lastKnown };
}

function time(v: string | undefined): number | null {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

/** 戻し忘れか（入のまま、終了予定を過ぎた）。終了予定がなければ判定しない */
export function isOverdue(state: MaintenanceState | null, now: Date): boolean {
  if (!state?.enabled) return false;
  const end = time(state.endAt);
  return end !== null && end <= now.getTime();
}

/** 直近のメンテナンスの終了時刻（終わった期間がなければ null） */
export function lastWindowEnd(windows: MaintenanceWindow[]): Date | null {
  let latest: number | null = null;
  for (const w of windows) {
    const end = time(w.endedAt);
    if (end !== null && (latest === null || end > latest)) latest = end;
  }
  return latest === null ? null : new Date(latest);
}

/**
 * [from, to) とメンテナンスの期間が重なる時間（ミリ秒）。終わっていない期間は to まで続いているとみなす。
 * 期間どうしが重なっていても二重に数えない。
 */
export function maintenanceOverlapMs(windows: MaintenanceWindow[], from: number, to: number): number {
  if (to <= from) return 0;
  const ranges: [number, number][] = [];
  for (const w of windows) {
    const s = time(w.startedAt);
    if (s === null) continue;
    const e = time(w.endedAt) ?? to;
    const a = Math.max(s, from);
    const b = Math.min(e, to);
    if (b > a) ranges.push([a, b]);
  }
  ranges.sort((x, y) => x[0] - y[0]);
  let total = 0;
  let curStart = -Infinity;
  let curEnd = -Infinity;
  for (const [a, b] of ranges) {
    if (a > curEnd) {
      if (curEnd > curStart) total += curEnd - curStart;
      curStart = a;
      curEnd = b;
    } else if (b > curEnd) {
      curEnd = b;
    }
  }
  if (curEnd > curStart) total += curEnd - curStart;
  return total;
}

/** 順番待ちの時間（メンテナンスの期間を除く） */
export function waitedExcludingMaintenance(windows: MaintenanceWindow[], since: number, now: number): number {
  return Math.max(0, now - since - maintenanceOverlapMs(windows, since, now));
}

/**
 * 構造化ログ（security-log と同じ形の JSON 1 行）。メンテナンス中は DB に触れないので、
 * next/headers などに頼らずに出す。
 */
function log(line: Record<string, unknown>): void {
  try {
    console.log(JSON.stringify(line));
  } catch {
    // ログが出せなくても続ける
  }
}

/** 戻し忘れのログ（ERROR。kanshi の監視で通知する） */
export function logMaintenanceOverdue(): void {
  log({
    severity: "ERROR",
    message: "メンテナンスの終了予定を過ぎても、メンテナンスが入のままです",
    event: "maintenance.overdue",
    result: "failure",
  });
}

/**
 * 掃除役が後回しにしたログ（job.sweeper_ran に理由を付ける）。
 * 状態を読めないときは、裏の処理が全部止まっているのに画面は通常どおり動くので、気づけるよう WARNING・失敗にする
 * （続いたときの通知は kanshi の監視で行う）
 */
export function logSweeperDeferred(reason: "maintenance" | "state_unknown"): void {
  log(
    reason === "maintenance"
      ? {
          severity: "INFO",
          message: "メンテナンス中のため、掃除役は戻し忘れの確認だけをしました",
          event: "job.sweeper_ran",
          result: "success",
          reason,
        }
      : {
          severity: "WARNING",
          message: "メンテナンスの状態を読めないため、裏の処理（ジョブ・掃除）を止めています",
          event: "job.sweeper_ran",
          result: "failure",
          reason,
        }
  );
}
