import { describe, expect, it } from "vitest";
import { findValidBypass, generateBypass, hashBypassValue, isBypassAllowedPath, isBypassValueShape } from "./bypass";
import { applyBypassIssue, applyBypassRevoke, applyOff, applyOn } from "./commands";
import { emptyMaintenanceState, parseMaintenanceState, type MaintenanceState } from "./state-schema";

const now = new Date("2027-01-05T12:00:00Z");
const onState = (): MaintenanceState => applyOn(emptyMaintenanceState(), undefined, now);

describe("確認用の通し", () => {
  it("値は 256 bit（base64url 43 文字）、状態にはハッシュと 4 時間の期限だけ", () => {
    const { value, entry } = generateBypass(now);
    expect(isBypassValueShape(value)).toBe(true);
    expect(entry.hash).toBe(hashBypassValue(value));
    expect(entry.expiresAt).toBe("2027-01-05T16:00:00.000Z");
    expect(JSON.stringify(entry)).not.toContain(value);
    expect(entry.id).toMatch(/^[0-9a-f]{8}$/);
  });

  it("メンテナンス中・期限内・ハッシュが一致するときだけ通る", () => {
    const a = generateBypass(now);
    const b = generateBypass(now);
    const s = applyBypassIssue(applyBypassIssue(onState(), a, now), b, now);
    expect(parseMaintenanceState(JSON.stringify(s)).bypass).toHaveLength(2);
    expect(findValidBypass(s, b.value, now)?.id).toBe(b.entry.id);
    expect(findValidBypass(s, generateBypass(now).value, now)).toBeNull();
    expect(findValidBypass(s, b.entry.hash, now)).toBeNull();
    expect(findValidBypass(s, "", now)).toBeNull();
    expect(findValidBypass(s, a.value, new Date("2027-01-05T16:00:00Z"))).toBeNull();
    expect(findValidBypass({ ...s, enabled: false }, a.value, now)).toBeNull();
  });

  it("取り消し・切で無効になる", () => {
    const a = generateBypass(now);
    const s = applyBypassIssue(onState(), a, now);
    expect(findValidBypass(applyBypassRevoke(s, a.entry.id, now), a.value, now)).toBeNull();
    expect(() => applyBypassRevoke(s, "nothere", now)).toThrow("ありません");
    const off = applyOff(s, now);
    expect(off.bypass).toEqual([]);
    expect(findValidBypass(applyOn(off, undefined, now), a.value, now)).toBeNull();
  });

  it("発行のときに期限切れを消す", () => {
    const old = generateBypass(new Date("2027-01-05T06:00:00Z"));
    const s = applyBypassIssue(onState(), old, new Date("2027-01-05T06:00:00Z"));
    const fresh = generateBypass(now);
    expect(applyBypassIssue(s, fresh, now).bypass.map((x) => x.id)).toEqual([fresh.entry.id]);
  });

  it.each(["/", "/login", "/applicants", "/applicants/x", "/line-send", "/masters/tags", "/api/auth/session", "/api/files/x/y", "/api/export/applicants", "/api/qr/x/image"])(
    "%s は通せる",
    (p) => expect(isBypassAllowedPath(p)).toBe(true)
  );

  it.each(["/line", "/line/mypage", "/api/qr/x", "/api/mypage/me", "/api/survey/x", "/api/line/register", "/api/webhooks/line", "/api/jobs/worker", "/api/jobs/sweep", "/applicantsx", "/unknown", "/maintenance/bypass"])(
    "%s は通せない（応募者の入口・Webhook・ジョブ）",
    (p) => expect(isBypassAllowedPath(p)).toBe(false)
  );
});

describe("通しの数の上限と発行 ID", () => {
  const fill = (n: number, at: Date) => {
    let s = onState();
    for (let i = 0; i < n; i++) {
      const g = generateBypass(at);
      s = applyBypassIssue(s, { ...g, entry: { ...g.entry, id: `id${i}` } }, at);
    }
    return s;
  };

  it("有効な通しは 50 個まで。期限切れは数えない", () => {
    const s = fill(50, now);
    expect(parseMaintenanceState(JSON.stringify(s)).bypass).toHaveLength(50);
    expect(() => applyBypassIssue(s, generateBypass(now), now)).toThrow("50");
    const later = new Date(now.getTime() + 4 * 3_600_000);
    expect(applyBypassIssue(s, generateBypass(later), later).bypass).toHaveLength(1);
  });

  it("発行 ID が重なったら足さない", () => {
    const s = fill(1, now);
    const g = generateBypass(now);
    expect(() => applyBypassIssue(s, { ...g, entry: { ...g.entry, id: "id0" } }, now)).toThrow("重なりました");
  });

  it("取り消しは指定した 1 つだけ", () => {
    expect(applyBypassRevoke(fill(3, now), "id1", now).bypass.map((b) => b.id)).toEqual(["id0", "id2"]);
  });
});
