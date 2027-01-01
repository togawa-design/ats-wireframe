import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { verifyLiffIdToken } from "@/lib/line/verify-id-token";
import { logAuthFailed } from "@/lib/security-log";
import { Prisma } from "@/generated/prisma/client";
import { POST } from "./route";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/line/verify-id-token", () => ({
  verifyLiffIdToken: vi.fn(async (idToken: string) => {
    if (idToken === "bad") throw new Error("invalid");
    return "U1";
  }),
}));
vi.mock("@/lib/security-log", () => ({ logAuthFailed: vi.fn() }));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;

// 紐付けは対話型トランザクション。コールバックを同じモックで実行し、トークンの消費は 1 件成功にする
beforeEach(() => {
  prismaMock.$transaction.mockImplementation(((fn: (tx: unknown) => unknown) => fn(prismaMock)) as never);
  prismaMock.lineRegistrationToken.updateMany.mockResolvedValue({ count: 1 });
});

function makeRequest(body: unknown, idToken: string | null = "good") {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (idToken) headers.Authorization = `Bearer ${idToken}`;
  return new Request("http://localhost/api/line/register", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("POST /api/line/register", () => {
  it("ID トークンが無ければ 401 で、トークンを調べない", async () => {
    const res = await POST(makeRequest({ token: "t" }, null));
    expect(res.status).toBe(401);
    expect(logAuthFailed).toHaveBeenCalledWith({ reason: "missing_token", targetType: "line_register" });
    expect(prismaMock.lineRegistrationToken.findUnique).not.toHaveBeenCalled();
  });

  it("ID トークンの検証に失敗したら 401 で、紐付けない", async () => {
    const res = await POST(makeRequest({ token: "t" }, "bad"));
    expect(res.status).toBe(401);
    expect(logAuthFailed).toHaveBeenCalledWith({ reason: "invalid_liff_token", targetType: "line_register" });
    expect(prismaMock.lineRegistrationToken.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.applicant.update).not.toHaveBeenCalled();
  });

  it.each(["Basic good", "good", "Bearer ", "bearer good"])(
    "Authorization が %j なら 401 で、検証も紐付けもしない",
    async (authorization) => {
      vi.mocked(verifyLiffIdToken).mockClear();
      const res = await POST(
        new Request("http://localhost/api/line/register", {
          method: "POST",
          headers: { Authorization: authorization },
          body: JSON.stringify({ token: "t" }),
        })
      );
      expect(res.status).toBe(401);
      expect(verifyLiffIdToken).not.toHaveBeenCalled();
      expect(prismaMock.applicant.update).not.toHaveBeenCalled();
    }
  );

  it("本文が JSON でなければ 400", async () => {
    const res = await POST(
      new Request("http://localhost/api/line/register", {
        method: "POST",
        headers: { Authorization: "Bearer good" },
        body: "{",
      })
    );
    expect(res.status).toBe(400);
  });

  it("token が無ければ400", async () => {
    const res = await POST(makeRequest({}));
    expect(res.status).toBe(400);
  });

  it("本文で lineUserId を送っても使わず、ID トークンから得た UserId で紐付ける", async () => {
    prismaMock.lineRegistrationToken.findUnique.mockResolvedValue({
      token: "t",
      applicant_id: "applicant-1",
      used_at: null,
      expires_at: new Date(Date.now() + 10000),
    } as never);
    prismaMock.applicant.findUnique.mockResolvedValue(null);

    const res = await POST(makeRequest({ token: "t", lineUserId: "U-someone-else" }));

    expect(res.status).toBe(200);
    expect(verifyLiffIdToken).toHaveBeenCalledWith("good");
    expect(prismaMock.applicant.findUnique).toHaveBeenCalledWith({ where: { line_user_id: "U1" } });
    expect(prismaMock.applicant.update).toHaveBeenCalledWith({
      where: { id: "applicant-1" },
      data: { line_user_id: "U1", line_linked_at: expect.any(Date) },
    });
  });

  it("同じ LINE アカウントで登録し直したときは、紐付けた時刻を変えない", async () => {
    prismaMock.lineRegistrationToken.findUnique.mockResolvedValue({
      token: "t",
      applicant_id: "applicant-1",
      used_at: null,
      expires_at: new Date(Date.now() + 10000),
    } as never);
    prismaMock.applicant.findUnique
      .mockResolvedValueOnce({ id: "applicant-1" } as never)
      .mockResolvedValueOnce({ line_user_id: "U1" } as never);

    const res = await POST(makeRequest({ token: "t" }));

    expect(res.status).toBe(200);
    expect(prismaMock.applicant.update).toHaveBeenCalledWith({
      where: { id: "applicant-1" },
      data: { line_user_id: "U1" },
    });
  });

  it("トークンが存在しなければ404", async () => {
    prismaMock.lineRegistrationToken.findUnique.mockResolvedValue(null);
    const res = await POST(makeRequest({ token: "t" }));
    expect(res.status).toBe(404);
  });

  it("使用済みトークンなら409", async () => {
    prismaMock.lineRegistrationToken.findUnique.mockResolvedValue({
      token: "t",
      applicant_id: "applicant-1",
      used_at: new Date(),
      expires_at: new Date(Date.now() + 10000),
    } as never);
    const res = await POST(makeRequest({ token: "t" }));
    expect(res.status).toBe(409);
  });

  it("期限切れトークンなら410", async () => {
    prismaMock.lineRegistrationToken.findUnique.mockResolvedValue({
      token: "t",
      applicant_id: "applicant-1",
      used_at: null,
      expires_at: new Date(Date.now() - 1000),
    } as never);
    const res = await POST(makeRequest({ token: "t" }));
    expect(res.status).toBe(410);
  });

  it("別応募者が既にそのLINEアカウントを使っていれば409", async () => {
    prismaMock.lineRegistrationToken.findUnique.mockResolvedValue({
      token: "t",
      applicant_id: "applicant-1",
      used_at: null,
      expires_at: new Date(Date.now() + 10000),
    } as never);
    prismaMock.applicant.findUnique.mockResolvedValue({ id: "applicant-2" } as never);
    const res = await POST(makeRequest({ token: "t" }));
    expect(res.status).toBe(409);
  });

  it("有効なトークンなら応募者のline_user_idを更新しトークンを使用済みにする", async () => {
    prismaMock.lineRegistrationToken.findUnique.mockResolvedValue({
      token: "t",
      applicant_id: "applicant-1",
      used_at: null,
      expires_at: new Date(Date.now() + 10000),
    } as never);
    prismaMock.applicant.findUnique.mockResolvedValue(null);

    const res = await POST(makeRequest({ token: "t" }));

    expect(res.status).toBe(200);
    expect(prismaMock.$transaction).toHaveBeenCalled();
    expect(prismaMock.applicant.update).toHaveBeenCalledWith({
      where: { id: "applicant-1" },
      data: { line_user_id: "U1", line_linked_at: expect.any(Date) },
    });
    expect(prismaMock.lineRegistrationToken.updateMany).toHaveBeenNthCalledWith(1, {
      where: { token: "t", used_at: null, expires_at: { gt: expect.any(Date) } },
      data: { used_at: expect.any(Date) },
    });
    expect(prismaMock.lineRegistrationToken.updateMany).toHaveBeenNthCalledWith(2, {
      where: { applicant_id: "applicant-1", used_at: null },
      data: { used_at: expect.any(Date) },
    });
  });

  it.each([null, [], "t", { token: 1 }, { token: { not: null } }, { token: ["t"] }, { token: "" }])(
    "本文が %j なら 400 で、トークンを調べない",
    async (body) => {
      const res = await POST(makeRequest(body));
      expect(res.status).toBe(400);
      expect(prismaMock.lineRegistrationToken.findUnique).not.toHaveBeenCalled();
    }
  );

  function validToken() {
    prismaMock.lineRegistrationToken.findUnique.mockResolvedValue({
      token: "t",
      applicant_id: "applicant-1",
      used_at: null,
      expires_at: new Date(Date.now() + 10000),
    } as never);
  }
  /** 1 回目は UserId での検索、2 回目はトークンの応募者の検索 */
  function applicants(byUserId: object | null, target: object | null) {
    prismaMock.applicant.findUnique
      .mockResolvedValueOnce(byUserId as never)
      .mockResolvedValueOnce(target as never);
  }

  it("応募者が別の UserId と連携済みなら 409 で、付け替えない", async () => {
    validToken();
    applicants(null, { line_user_id: "U-original" });
    const res = await POST(makeRequest({ token: "t" }));
    expect(res.status).toBe(409);
    expect(prismaMock.applicant.update).not.toHaveBeenCalled();
    expect(prismaMock.lineRegistrationToken.updateMany).not.toHaveBeenCalled();
  });

  it("同じ UserId と連携済みなら 200", async () => {
    validToken();
    applicants({ id: "applicant-1" }, { line_user_id: "U1" });
    const res = await POST(makeRequest({ token: "t" }));
    expect(res.status).toBe(200);
  });

  it.each([0, 2])("トークンを使用済みにできた件数が %i なら 409 で、紐付けない", async (count) => {
    validToken();
    applicants(null, { line_user_id: null });
    prismaMock.lineRegistrationToken.updateMany.mockResolvedValue({ count });
    const res = await POST(makeRequest({ token: "t" }));
    expect(res.status).toBe(409);
    expect(prismaMock.applicant.update).not.toHaveBeenCalled();
    expect(prismaMock.lineRegistrationToken.updateMany).toHaveBeenCalledTimes(1);
  });

  it("判定の後に同じ LINE アカウントが別の応募者に紐付けられたら（一意制約の違反）409 にする", async () => {
    prismaMock.lineRegistrationToken.findUnique.mockResolvedValue({
      token: "t",
      applicant_id: "applicant-1",
      used_at: null,
      expires_at: new Date(Date.now() + 10000),
    } as never);
    prismaMock.applicant.findUnique.mockResolvedValue(null);
    prismaMock.$transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "test",
      })
    );

    const res = await POST(makeRequest({ token: "t" }));

    expect(res.status).toBe(409);
  });

  it("一意制約の違反以外の DB の例外は、そのまま上げる", async () => {
    prismaMock.lineRegistrationToken.findUnique.mockResolvedValue({
      token: "t",
      applicant_id: "applicant-1",
      used_at: null,
      expires_at: new Date(Date.now() + 10000),
    } as never);
    prismaMock.applicant.findUnique.mockResolvedValue(null);
    prismaMock.$transaction.mockRejectedValueOnce(new Error("connection lost"));

    await expect(POST(makeRequest({ token: "t" }))).rejects.toThrow("connection lost");
  });
});
