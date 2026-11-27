import { describe, expect, it } from "vitest";
import { checkIntervalMs, checkTimeoutMs, parseDuration, tryParseDuration } from "./types";

describe("parseDuration", () => {
  it("parses ms, s, m and h", () => {
    expect(parseDuration("500ms")).toBe(500);
    expect(parseDuration("60s")).toBe(60_000);
    expect(parseDuration("5m")).toBe(300_000);
    expect(parseDuration("1h")).toBe(3_600_000);
    expect(parseDuration("1.5s")).toBe(1_500);
  });

  it.each(["", "60", "s", "-5s", "5 s", "5sec", "1d", "0s", " 5s", "5S"])("rejects %j", (value) => {
    expect(() => parseDuration(value)).toThrow(/invalid duration/);
    expect(tryParseDuration(value)).toBeUndefined();
  });

  it("rejects non-strings", () => {
    expect(() => parseDuration(60 as unknown as string)).toThrow();
  });

  it("applies check defaults", () => {
    expect(checkIntervalMs({ id: "a", type: "tcp", host: "h", port: 1 })).toBe(60_000);
    expect(checkTimeoutMs({ id: "a", type: "tcp", host: "h", port: 1 })).toBe(5_000);
    expect(checkIntervalMs({ id: "a", type: "tcp", host: "h", port: 1, interval: "2m" })).toBe(120_000);
  });
});
