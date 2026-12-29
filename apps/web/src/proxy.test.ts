import { describe, expect, it } from "vitest";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { config, proxy } from "./proxy";

const matches = (path: string) =>
  unstable_doesMiddlewareMatch({ config, url: `http://localhost${path}` });

describe("proxy の matcher", () => {
  it.each(["/", "/applicants", "/line-send", "/line-send/x", "/lineup", "/masters/surveys"])(
    "スタッフ用の %s は対象",
    (path) => {
      expect(matches(path)).toBe(true);
    }
  );

  it.each(["/line", "/line/register", "/line/mypage", "/line/survey", "/login", "/api/files/x"])(
    "公開の %s は対象外",
    (path) => {
      expect(matches(path)).toBe(false);
    }
  );
});

describe("proxy", () => {
  it("セッション Cookie が無ければ、戻り先を付けて /login へ移す", () => {
    const res = proxy(new NextRequest("http://localhost/line-send"));
    expect(res.headers.get("location")).toBe("http://localhost/login?next=%2Fline-send");
  });

  it("Cookie があれば通す（中身の確認はページがする）", () => {
    const res = proxy(new NextRequest("http://localhost/line-send", { headers: { cookie: "ats_session=x" } }));
    expect(res.headers.get("location")).toBeNull();
  });
});
