import { describe, expect, it } from "vitest";
import { clientIpFromForwardedFor } from "./client-ip";

// 45 文字ちょうどの IPv6（IPv4 を埋め込んだ表記）
const LONGEST = "ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255";
// IP の形（ゾーン ID つき）だが 46 文字
const TOO_LONG = `fe80::1%${"a".repeat(38)}`;

describe("clientIpFromForwardedFor", () => {
  it.each([
    ["IPv4", "203.0.113.5", "203.0.113.5"],
    ["IPv6", "2001:db8::1", "2001:db8::1"],
    ["IPv4 を埋め込んだ IPv6", "::ffff:192.0.2.1", "::ffff:192.0.2.1"],
    ["カンマ区切りは先頭", "203.0.113.5, 10.0.0.1, 10.0.0.2", "203.0.113.5"],
    ["前後の空白", "  2001:db8::1  , 10.0.0.1", "2001:db8::1"],
    ["ちょうど 45 文字", LONGEST, LONGEST],
  ])("%s", (_, header, expected) => {
    expect(clientIpFromForwardedFor(header)).toBe(expected);
  });

  it.each([
    ["46 文字の IP の形", TOO_LONG],
    ["長い文字列", "1".repeat(200)],
    ["IP でない値", "example.com"],
    ["ポートつき", "203.0.113.5:8080"],
    ["かっこつきの IPv6", "[2001:db8::1]"],
    ["範囲外の IPv4", "999.0.0.1"],
    ["先頭だけが IP でない（後ろは使わない）", "unknown, 203.0.113.5"],
    ["先頭が空", ",203.0.113.5"],
    ["空白だけ", "   "],
    ["空", ""],
    ["null", null],
    ["undefined", undefined],
  ])("%s は unknown", (_, header) => {
    expect(clientIpFromForwardedFor(header)).toBe("unknown");
  });

  it("境目の値の長さが想定どおり", () => {
    expect([LONGEST.length, TOO_LONG.length]).toEqual([45, 46]);
  });
});
