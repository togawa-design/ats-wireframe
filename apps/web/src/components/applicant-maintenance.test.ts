import { createElement, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_END_TEXT, OVERDUE_TEXT } from "@/lib/maintenance/format";
import { APPLICANT_BANNER_TEXT, ApplicantMaintenanceBanner, ApplicantMaintenanceScreen } from "./applicant-maintenance";

// 単体テストは DOM が無いので、状態と副作用だけを差し替えて、部品の関数を直接呼ぶ
const hooks = vi.hoisted(() => ({ state: undefined as unknown, effects: [] as (() => unknown)[] }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => [
    hooks.state ?? initial,
    (v: unknown) => {
      hooks.state = v;
    },
  ],
  useEffect: (effect: () => unknown) => void hooks.effects.push(effect),
}));

const fetchMock = vi.fn();
const render = (props: { showLineTalk?: boolean } = {}) => {
  const element = ApplicantMaintenanceScreen(props) as ReactElement;
  expect(isValidElement(element)).toBe(true);
  return renderToStaticMarkup(element);
};
/** 描画して副作用（状態の入口の取得）を走らせ、受け取った後の表示を返す */
async function afterFetch(response: () => Promise<unknown>) {
  fetchMock.mockImplementation(response);
  render();
  hooks.effects[0]();
  await new Promise((r) => setTimeout(r, 0));
  return render();
}
const ok = (body: unknown) => async () => ({ ok: true, json: async () => body });

beforeEach(() => {
  hooks.state = undefined;
  hooks.effects.length = 0;
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-01-05T22:00:00+09:00"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("応募者の画面のメンテナンスの帯", () => {
  it("入れ物は常にあり、送れなかったときだけ文が入る。赤いエラーにしない", () => {
    const off = renderToStaticMarkup(createElement(ApplicantMaintenanceBanner, { show: false }));
    expect(off).toBe('<div role="status" class="w-full"></div>');
    const on = renderToStaticMarkup(createElement(ApplicantMaintenanceBanner, { show: true }));
    expect(on).toContain(APPLICANT_BANNER_TEXT);
    expect(on).not.toContain("destructive");
    expect(on).toContain('aria-hidden="true"');
  });
});

describe("開いた直後の案内の画面", () => {
  it("受け取る前: 見出し 1 つ・main・未定・読み込み直し・LINE の案内", () => {
    const html = render();
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html.startsWith("<main")).toBe(true);
    const texts = ["メンテナンス中です", "終了予定", NO_END_TEXT, "時間をおいて、もう一度開いてください。", "もう一度読み込む", "このページは閉じても大丈夫です。", "LINE のトーク"];
    // 画面の仕様 5 節の並び順
    let from = 0;
    for (const t of texts) {
      const at = html.indexOf(t, from);
      expect(at, t).toBeGreaterThanOrEqual(0);
      from = at;
    }
    for (const word of ["サーバー", "503"]) expect(html.replace(/class="[^"]*"/g, "")).not.toContain(word);
  });

  it("終了予定ありは 18px 太字で時刻を出し、状態の入口を 1 回だけ読む", async () => {
    const html = await afterFetch(ok({ maintenance: true, endAt: "2027-01-05T23:00:00+09:00", overdue: false }));
    expect(html).toContain('<p class="text-lg font-bold">今日の 23:00 ごろ</p>');
    expect(html).toContain("<p>終了予定</p>");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/maintenance", { cache: "no-store", credentials: "same-origin" });
  });

  it("終了予定ちょうど・過ぎたときは、予定より時間がかかっている文", async () => {
    const html = await afterFetch(ok({ maintenance: true, endAt: "2027-01-05T22:00:00+09:00", overdue: true }));
    expect(html).toContain(OVERDUE_TEXT);
    expect(html).not.toContain("<p>終了予定</p>");
  });

  it.each([
    ["終了予定なし", ok({ maintenance: true, overdue: false })],
    ["メンテナンス中でない応答", ok({ maintenance: false, endAt: "2027-01-05T23:00:00+09:00" })],
    ["2xx 以外", async () => ({ ok: false })],
    ["取得の失敗", () => Promise.reject(new TypeError("offline"))],
  ])("%s は「未定」のまま", async (_, response) => {
    expect(await afterFetch(response)).toContain(NO_END_TEXT);
  });

  it("showLineTalk=false では LINE の案内を出さない", () => {
    expect(render({ showLineTalk: false })).not.toContain("LINE のトーク");
  });
});
