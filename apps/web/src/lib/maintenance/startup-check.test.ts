import { describe, expect, it } from "vitest";
import { assertMaintenanceConfig, MaintenanceConfigMissing } from "./startup-check";

const prod = {
  K_SERVICE: "ats-web",
  MAINTENANCE_STATE_BUCKET: "state-b",
  LINE_INBOX_BUCKET: "inbox-b",
};
const DOCS = "docs-b";

describe("assertMaintenanceConfig", () => {
  it("本番で 2 つとも設定されていれば通す", () => {
    expect(() => assertMaintenanceConfig(prod, DOCS)).not.toThrow();
  });

  it.each([
    ["状態のバケットがない", { MAINTENANCE_STATE_BUCKET: "" }, /MAINTENANCE_STATE_BUCKET/],
    ["受信のバケットがない", { LINE_INBOX_BUCKET: undefined }, /LINE_INBOX_BUCKET/],
    ["空白だけ", { LINE_INBOX_BUCKET: "  " }, /LINE_INBOX_BUCKET/],
    ["状態と受信が同じ名前", { LINE_INBOX_BUCKET: "state-b" }, /別の名前/],
    ["受信と書類が同じ名前", { LINE_INBOX_BUCKET: "docs-b" }, /別の名前/],
  ])("本番で%sなら起動を止める", (_n, o, msg) => {
    const f = () => assertMaintenanceConfig({ ...prod, ...o }, DOCS);
    expect(f).toThrow(MaintenanceConfigMissing);
    expect(f).toThrow(msg);
  });

  it("書類のバケットの名前を決められなければ、状態と受信だけを比べる", () => {
    expect(() => assertMaintenanceConfig(prod, null)).not.toThrow();
    expect(() => assertMaintenanceConfig({ ...prod, LINE_INBOX_BUCKET: "state-b" }, null)).toThrow(/別の名前/);
  });

  it("手元（Cloud Run でない）では、設定がなくても止めない", () => {
    expect(() => assertMaintenanceConfig({}, DOCS)).not.toThrow();
    expect(() => assertMaintenanceConfig({ MAINTENANCE_STATE_BUCKET: "x" }, DOCS)).not.toThrow();
  });
});
