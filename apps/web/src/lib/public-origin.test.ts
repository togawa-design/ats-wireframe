import { afterEach, describe, expect, it, vi } from "vitest";
import { headers } from "next/headers";
import { publicAppOrigin } from "./public-origin";

vi.mock("next/headers", () => ({ headers: vi.fn() }));

function requestHeaders(values: Record<string, string>) {
  vi.mocked(headers).mockResolvedValue(new Headers(values) as never);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("publicAppOrigin", () => {
  it("PUBLIC_APP_ORIGIN があれば、末尾の / を除いて使い、ヘッダーは見ない", async () => {
    vi.stubEnv("PUBLIC_APP_ORIGIN", "https://ats.example.com//");
    requestHeaders({ host: "other.example.com" });
    expect(await publicAppOrigin()).toBe("https://ats.example.com");
    expect(headers).not.toHaveBeenCalled();
  });

  it.each([
    [{ host: "localhost:3100" }, "http://localhost:3100"],
    [{ host: "app.example.com" }, "https://app.example.com"],
    [{ host: "internal", "x-forwarded-host": "app.example.com" }, "https://app.example.com"],
    [{ host: "app.example.com", "x-forwarded-proto": "http" }, "http://app.example.com"],
  ])("設定が無ければヘッダー %j から作る", async (values, expected) => {
    vi.stubEnv("PUBLIC_APP_ORIGIN", "");
    requestHeaders(values);
    expect(await publicAppOrigin()).toBe(expected);
  });

  it("どちらからも分からなければ例外", async () => {
    vi.stubEnv("PUBLIC_APP_ORIGIN", "");
    requestHeaders({});
    await expect(publicAppOrigin()).rejects.toThrow("PUBLIC_APP_ORIGIN");
  });
});
