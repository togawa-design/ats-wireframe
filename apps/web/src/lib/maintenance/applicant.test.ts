import { describe, expect, it, vi } from "vitest";
import {
  APPLICANT_MAINTENANCE_FALLBACK,
  ApplicantMaintenanceError,
  isApplicantMaintenanceError,
  throwIfFailed,
} from "./applicant";

const res = (status: number, body: unknown) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const caught = (r: Response) => throwIfFailed(r, "保存に失敗しました").then(
  () => null,
  (e: Error) => e
);

describe("throwIfFailed", () => {
  it("成功の応答は本文を読まない", async () => {
    const r = res(200, { a: 1 });
    const json = vi.spyOn(r, "json");
    await expect(throwIfFailed(r, "x")).resolves.toBeUndefined();
    expect(json).not.toHaveBeenCalled();
  });
  it("503 と code: maintenance は、API の文を持つ専用の例外", async () => {
    const e = await caught(res(503, { error: "ただいまメンテナンス中です。終了予定は…", code: "maintenance" }));
    expect(e).toBeInstanceOf(ApplicantMaintenanceError);
    expect(isApplicantMaintenanceError(e)).toBe(true);
    expect(e?.message).toBe("ただいまメンテナンス中です。終了予定は…");
    expect((await caught(res(503, { code: "maintenance" })))?.message).toBe(APPLICANT_MAINTENANCE_FALLBACK);
  });
  it.each([
    ["503 で code なし", 503, { error: "混み合っています" }, "混み合っています"],
    ["503 以外で code あり", 500, { code: "maintenance" }, "保存に失敗しました"],
    ["ふつうの入力の誤り", 400, { error: "電話番号の形が違います" }, "電話番号の形が違います"],
    ["JSON でない 503", 503, "<html>", "保存に失敗しました"],
    ["error が文字でない", 400, { error: 1 }, "保存に失敗しました"],
  ])("%s は今までどおりの Error", async (_, status, body, message) => {
    const e = await caught(res(status, body));
    expect(isApplicantMaintenanceError(e)).toBe(false);
    expect(e?.message).toBe(message);
  });
});
