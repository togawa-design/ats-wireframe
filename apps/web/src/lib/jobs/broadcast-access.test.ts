import { describe, expect, it, vi } from "vitest";
import { canAccessBroadcastJob } from "./broadcast-access";

vi.mock("@/lib/security-log", () => ({ logPermissionDenied: vi.fn() }));

const staff = (role: string, access = "both", id = "me") => ({ id, role, position_type_access: access }) as never;
const job = (created_by: string, type = "line_broadcast") => ({ type, created_by }) as never;

describe("canAccessBroadcastJob（送信履歴と同じ見え方）", () => {
  it.each([
    ["本人（採用担当）", staff("recruiter"), job("me"), true],
    ["本人（区分が限られる）", staff("recruiter", "sogo"), job("me"), true],
    ["他人の分・限られていない採用担当", staff("recruiter"), job("other"), true],
    ["他人の分・限られていない管理者", staff("admin"), job("other"), true],
    ["他人の分・区分が限られる管理者", staff("admin", "gino"), job("other"), false],
    ["面接官は本人でも不可", staff("interviewer"), job("me"), false],
    ["閲覧のみは本人でも不可", staff("viewer"), job("me"), false],
    ["書き出しのジョブは対象外", staff("admin"), job("me", "export_offers"), false],
  ])("%s → %s", (_, who, target, expected) => {
    expect(canAccessBroadcastJob(who, target)).toBe(expected);
  });
});
