import { describe, expect, it } from "vitest";
import { isUuid } from "./uuid";

const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("isUuid", () => {
  it.each([UUID, UUID.toUpperCase(), "00000000-0000-0000-0000-000000000000"])("%s は UUID", (v) => {
    expect(isUuid(v)).toBe(true);
  });

  it.each(["", "1", UUID.slice(1), `${UUID}0`, ` ${UUID}`, `${UUID}\n`, UUID.replace(/-/g, ""), null, undefined, 1, [UUID]])(
    "%j は UUID でない",
    (v) => {
      expect(isUuid(v)).toBe(false);
    }
  );
});
