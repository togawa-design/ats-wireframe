import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, type DeepMockProxy } from "vitest-mock-extended";
import type { PrismaClient } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { verifySessionCookie } from "@/lib/firebase/admin";
import { logAuthFailed } from "@/lib/security-log";
import { redirect } from "next/navigation";
import { getCurrentStaff, requireStaff } from "./auth";

vi.mock("@/lib/prisma", () => ({
  prisma: mockDeep<PrismaClient>(),
}));
vi.mock("@/lib/firebase/admin", () => ({
  verifySessionCookie: vi.fn(),
  SESSION_COOKIE_NAME: "ats_session",
}));
vi.mock("@/lib/security-log", () => ({
  logAuthFailed: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  // 本物の redirect と同じく、例外を投げて後ろの処理を止める
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT ${url}`);
  }),
}));
const cookieStoreMock = { get: vi.fn() };
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => cookieStoreMock),
}));

const prismaMock = prisma as unknown as DeepMockProxy<PrismaClient>;

beforeEach(() => {
  vi.clearAllMocks();
  cookieStoreMock.get.mockReturnValue({ value: "cookie" });
});

describe("getCurrentStaff", () => {
  it("Cookie が無ければ null を返し、失敗は記録しない（未ログインは認証失敗ではない）", async () => {
    cookieStoreMock.get.mockReturnValue(undefined);
    expect(await getCurrentStaff()).toBeNull();
    expect(logAuthFailed).not.toHaveBeenCalled();
  });

  it("Cookie が無効なら session_invalid を記録する", async () => {
    vi.mocked(verifySessionCookie).mockRejectedValue(new Error("expired"));
    expect(await getCurrentStaff()).toBeNull();
    expect(logAuthFailed).toHaveBeenCalledWith({ reason: "session_invalid", targetType: "staff_session" });
  });

  it("担当者として登録されていなければ not_registered を記録する", async () => {
    vi.mocked(verifySessionCookie).mockResolvedValue({ email: "a@b.com" } as never);
    prismaMock.staff.findUnique.mockResolvedValue(null);
    expect(await getCurrentStaff()).toBeNull();
    expect(logAuthFailed).toHaveBeenCalledWith({ reason: "not_registered", targetType: "staff_session" });
  });

  it("停止中の担当者なら inactive を記録する", async () => {
    vi.mocked(verifySessionCookie).mockResolvedValue({ email: "a@b.com" } as never);
    prismaMock.staff.findUnique.mockResolvedValue({ id: "s1", is_active: false } as never);
    expect(await getCurrentStaff()).toBeNull();
    expect(logAuthFailed).toHaveBeenCalledWith({
      reason: "inactive",
      staffId: "s1",
      targetType: "staff_session",
    });
  });

  it("有効な担当者なら返し、失敗は記録しない", async () => {
    vi.mocked(verifySessionCookie).mockResolvedValue({ email: "a@b.com" } as never);
    prismaMock.staff.findUnique.mockResolvedValue({ id: "s1", is_active: true } as never);
    expect(await getCurrentStaff()).toMatchObject({ id: "s1" });
    expect(logAuthFailed).not.toHaveBeenCalled();
  });
});

describe("requireStaff", () => {
  it("有効な担当者なら返し、移動しない", async () => {
    vi.mocked(verifySessionCookie).mockResolvedValue({ email: "a@b.com" } as never);
    prismaMock.staff.findUnique.mockResolvedValue({ id: "s1", is_active: true } as never);
    expect(await requireStaff()).toMatchObject({ id: "s1" });
    expect(redirect).not.toHaveBeenCalled();
  });

  it.each([
    ["Cookie が無い", () => cookieStoreMock.get.mockReturnValue(undefined)],
    ["Cookie が無効", () => vi.mocked(verifySessionCookie).mockRejectedValue(new Error("expired"))],
    [
      "担当者が停止中",
      () => {
        vi.mocked(verifySessionCookie).mockResolvedValue({ email: "a@b.com" } as never);
        prismaMock.staff.findUnique.mockResolvedValue({ id: "s1", is_active: false } as never);
      },
    ],
  ])("%s なら /login へ移す", async (_name, arrange) => {
    arrange();
    await expect(requireStaff()).rejects.toThrow("NEXT_REDIRECT /login");
    expect(redirect).toHaveBeenCalledWith("/login");
  });
});
