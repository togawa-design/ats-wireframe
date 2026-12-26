import { describe, expect, it, vi } from "vitest";
import { mockDeep, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { verifyLiffIdToken } from "@/lib/line/verify-id-token";
import { logAuthFailed } from "@/lib/security-log";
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
    expect(prismaMock.lineRegistrationToken.update).toHaveBeenCalledWith({
      where: { token: "t" },
      data: { used_at: expect.any(Date) },
    });
  });
});
