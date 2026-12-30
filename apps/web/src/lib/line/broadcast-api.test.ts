import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HTTPFetchError } from "@line/bot-sdk";
import {
  classifyLineError,
  LINE_CALL_TIMEOUT_MS,
  LineCallTimeout,
  lineApiBaseUrl,
  LineNotConfigured,
  multicastText,
  pushText,
  remainingMonthlyQuota,
} from "./broadcast-api";

const api = vi.hoisted(() => ({
  options: [] as unknown[],
  multicast: vi.fn(),
  pushMessage: vi.fn(),
  getMessageQuota: vi.fn(),
  getMessageQuotaConsumption: vi.fn(),
}));
vi.mock("@line/bot-sdk", async (actual) => ({
  ...(await actual<typeof import("@line/bot-sdk")>()),
  messagingApi: {
    MessagingApiClient: class {
      constructor(options: unknown) {
        api.options.push(options);
        return api as never;
      }
    },
  },
}));

const http = (status: number, body = "") =>
  new HTTPFetchError("x", { status, statusText: "x", headers: new Headers(), body });
const KEY = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  vi.clearAllMocks();
  api.options.length = 0;
  vi.stubEnv("LINE_CHANNEL_ACCESS_TOKEN", "fake-token");
  vi.stubEnv("LINE_API_BASE_URL", "");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("classifyLineError", () => {
  it.each([
    [409, "", "accepted"],
    [429, JSON.stringify({ message: "You have reached your monthly limit." }), "quota"],
    [429, JSON.stringify({ message: "The API rate limit has been exceeded. Try again later." }), "rate"],
    [429, "not json", "rate"],
    [429, "{}", "rate"],
    [401, "", "auth"],
    [403, "", "auth"],
    [400, "", "bad_request"],
    [404, "", "bad_request"],
    [500, "", "transient"],
    [503, "", "transient"],
  ])("HTTP %i（本文 %j）は %s", (status, body, expected) => {
    expect(classifyLineError(http(status, body))).toBe(expected);
  });

  it("時間切れ・通信の失敗は transient、トークン無しは not_configured", () => {
    expect(classifyLineError(new LineCallTimeout())).toBe("transient");
    expect(classifyLineError(new TypeError("fetch failed"))).toBe("transient");
    expect(classifyLineError(new LineNotConfigured())).toBe("not_configured");
  });
});

describe("送信", () => {
  it("multicast と push に、本文とリトライキーを渡す", async () => {
    await multicastText(["U1", "U2"], "本文", KEY);
    await pushText("U3", "個別の本文", KEY);
    expect(api.multicast).toHaveBeenCalledWith({ to: ["U1", "U2"], messages: [{ type: "text", text: "本文" }] }, KEY);
    expect(api.pushMessage).toHaveBeenCalledWith({ to: "U3", messages: [{ type: "text", text: "個別の本文" }] }, KEY);
  });

  it.each(["", "  "])("トークンが %j なら呼ばずに LineNotConfigured", async (token) => {
    vi.stubEnv("LINE_CHANNEL_ACCESS_TOKEN", token);
    await expect(multicastText(["U1"], "x", KEY)).rejects.toBeInstanceOf(LineNotConfigured);
    await expect(remainingMonthlyQuota()).rejects.toBeInstanceOf(LineNotConfigured);
    expect(api.multicast).not.toHaveBeenCalled();
  });

  it("応答がなければ、上限の時間で LineCallTimeout（transient）", async () => {
    vi.useFakeTimers();
    api.multicast.mockReturnValue(new Promise(() => {}));
    let failed: unknown;
    void multicastText(["U1"], "x", KEY).catch((e) => (failed = e));
    await vi.advanceTimersByTimeAsync(LINE_CALL_TIMEOUT_MS - 1);
    expect(failed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toBeInstanceOf(LineCallTimeout);
  });
});

describe("remainingMonthlyQuota", () => {
  it.each([
    [{ type: "limited", value: 200 }, 150, 50],
    [{ type: "limited", value: 200 }, 200, 0],
    [{ type: "limited", value: 200 }, 250, 0],
    [{ type: "none" }, 9999, null],
    [{ type: "limited" }, 1, null],
  ])("上限 %j・使用 %i なら %j", async (quota, totalUsage, expected) => {
    api.getMessageQuota.mockResolvedValue(quota);
    api.getMessageQuotaConsumption.mockResolvedValue({ totalUsage });
    await expect(remainingMonthlyQuota()).resolves.toBe(expected);
  });
});

describe("lineApiBaseUrl（偽の API に向ける設定）", () => {
  it("未設定なら SDK の既定（本物）", () => {
    expect(lineApiBaseUrl()).toBeUndefined();
  });

  it.each(["http://localhost:4000", "http://127.0.0.1:4000"])("エミュレーターのある手元で %s は使える", (url) => {
    vi.stubEnv("FIREBASE_AUTH_EMULATOR_HOST", "localhost:9099");
    vi.stubEnv("LINE_API_BASE_URL", url);
    expect(lineApiBaseUrl()).toBe(url);
  });

  it.each([
    ["外部の宛先", "https://evil.example.com", "localhost:9099", ""],
    ["localhost を含むだけの名前", "http://localhost.example.com", "localhost:9099", ""],
    ["利用者名に見せかける形", "http://localhost@evil.example.com", "localhost:9099", ""],
    ["URL でない", "localhost", "localhost:9099", ""],
    ["エミュレーターなし（本番）", "http://localhost:4000", "", ""],
    ["Cloud Run", "http://localhost:4000", "localhost:9099", "ats-web"],
  ])("%s は例外（トークンを別の宛先に送らない）", async (_, url, emulator, service) => {
    vi.stubEnv("FIREBASE_AUTH_EMULATOR_HOST", emulator);
    vi.stubEnv("K_SERVICE", service);
    vi.stubEnv("LINE_API_BASE_URL", url);
    expect(() => lineApiBaseUrl()).toThrow("localhost にだけ");
    await expect(pushText("U1", "x", KEY)).rejects.toThrow("localhost にだけ");
    expect(api.pushMessage).not.toHaveBeenCalled();
  });
});
