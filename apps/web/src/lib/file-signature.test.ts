import { describe, expect, it } from "vitest";
import { matchesSignature } from "./file-signature";

const file = (bytes: number[]) => new File([new Uint8Array(bytes)], "x", { type: "application/pdf" });
const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d];
const JPG = [0xff, 0xd8, 0xff];

describe("matchesSignature", () => {
  it.each([
    ["pdf", PDF, true],
    ["pdf", [...PDF, 1, 2, 3], true],
    ["pdf", PDF.slice(0, 4), false],
    ["pdf", [0x20, ...PDF], false],
    ["pdf", JPG, false],
    ["pdf", [], false],
    ["jpeg", JPG, true],
    ["jpeg", [...JPG, 0xe0, 0, 1], true],
    ["jpeg", JPG.slice(0, 2), false],
    ["jpeg", [0x89, 0x50, 0x4e, 0x47, 0x0d], false],
    ["jpeg", [], false],
  ] as const)("%s: %j は %s", async (kind, bytes, expected) => {
    expect(await matchesSignature(file([...bytes]), kind)).toBe(expected);
  });
});
