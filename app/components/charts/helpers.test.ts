import { describe, expect, it } from "vitest";

import { buildAreaPath, buildBandPath, buildPath, formatUptime, nearestIndex, niceTicks, rangeToWindow, timeTicks, uptimeTone } from "./helpers";

describe("niceTicks", () => {
  it("covers 0..100 with round values", () => {
    const t = niceTicks(0, 100, 5);
    expect(t[0]).toBe(0);
    expect(t[t.length - 1]).toBe(100);
    expect(t).toEqual([0, 25, 50, 75, 100]);
  });
  it("covers arbitrary ranges with few ticks", () => {
    for (const [a, b] of [[0, 37], [3, 3.4], [120, 5800], [0, 0.002], [-5, 12]]) {
      const t = niceTicks(a, b, 4);
      expect(t[0]).toBeLessThanOrEqual(a);
      expect(t[t.length - 1]).toBeGreaterThanOrEqual(b);
      expect(t.length).toBeGreaterThanOrEqual(2);
      expect(t.length).toBeLessThanOrEqual(6);
    }
  });
  it("handles flat and degenerate input", () => {
    expect(niceTicks(0, 0)).toEqual([0, 1]);
    const t = niceTicks(5, 5);
    expect(t[0]).toBeLessThan(5);
    expect(t[t.length - 1]).toBeGreaterThan(5);
    expect(niceTicks(NaN, 1)).toEqual([0, 1]);
  });
  it("avoids float noise", () => {
    expect(niceTicks(0, 0.3, 4)).toEqual([0, 0.1, 0.2, 0.3]);
  });
});

describe("timeTicks", () => {
  const now = new Date(2026, 5, 15, 14, 37).getTime();
  it("uses HH:mm within 24h and stays in range", () => {
    const t = timeTicks(now - 3_600_000, now, 6);
    expect(t.length).toBeGreaterThan(1);
    expect(t.length).toBeLessThanOrEqual(6);
    for (const x of t) { expect(x.label).toMatch(/^\d\d:\d\d$/); expect(x.ts).toBeGreaterThanOrEqual(now - 3_600_000); expect(x.ts).toBeLessThanOrEqual(now); }
  });
  it("uses day/month for long ranges", () => {
    const t = timeTicks(now - 30 * 86_400_000, now, 6);
    expect(t.length).toBeGreaterThan(2);
    expect(t.length).toBeLessThanOrEqual(7);
    for (const x of t) expect(x.label).toMatch(/^\d{1,2} [A-Z][a-z]{2}$/);
    expect(t.map((x) => x.ts)).toEqual([...t.map((x) => x.ts)].sort((a, b) => a - b));
  });
  it("returns nothing for an empty window", () => {
    expect(timeTicks(5, 5)).toEqual([]);
  });
});

describe("buildPath", () => {
  it("connects consecutive points", () => {
    expect(buildPath([{ x: 0, y: 1 }, { x: 10, y: 2 }])).toBe("M0 1L10 2");
  });
  it("breaks at nulls", () => {
    const d = buildPath([{ x: 0, y: 1 }, { x: 1, y: 2 }, null, { x: 3, y: 4 }, { x: 4, y: 5 }]);
    expect(d).toBe("M0 1L1 2M3 4L4 5");
  });
  it("draws lone points as dots and ignores leading/trailing nulls", () => {
    expect(buildPath([null, { x: 2, y: 3 }, null])).toBe("M2 3h0");
    expect(buildPath([null, null])).toBe("");
  });
  it("builds areas and bands per segment", () => {
    const pts = [{ x: 0, y: 5 }, { x: 10, y: 3 }, null, { x: 20, y: 4 }];
    expect(buildAreaPath(pts, 10)).toBe("M0 10L0 5L10 3L10 10Z");
    expect(buildBandPath([{ x: 0, y: 1 }, { x: 1, y: 1 }], [{ x: 0, y: 5 }, { x: 1, y: 6 }])).toBe("M0 1L1 1L1 6L0 5Z");
  });
});

describe("uptime", () => {
  it("maps thresholds to tones", () => {
    expect(uptimeTone(100)).toBe("ok");
    expect(uptimeTone(99.9)).toBe("ok");
    expect(uptimeTone(99.89)).toBe("good");
    expect(uptimeTone(99)).toBe("good");
    expect(uptimeTone(98.9)).toBe("warn");
    expect(uptimeTone(95)).toBe("warn");
    expect(uptimeTone(94.99)).toBe("bad");
    expect(uptimeTone(0)).toBe("bad");
    expect(uptimeTone(null)).toBe("none");
  });
  it("formats", () => {
    expect(formatUptime(99.98)).toBe("99.98 %");
    expect(formatUptime(100)).toBe("100.00 %");
    expect(formatUptime(99.9999)).toBe("99.99 %");
    expect(formatUptime(null)).toBe("—");
  });
});

describe("rangeToWindow / nearestIndex", () => {
  it("computes windows", () => {
    const w = rangeToWindow("24h", 1_000_000_000);
    expect(w.to).toBe(1_000_000_000);
    expect(w.to - w.from).toBe(86_400_000);
    expect(w.points).toBeGreaterThan(10);
    expect(rangeToWindow("1h", 5_000_000).to - rangeToWindow("1h", 5_000_000).from).toBe(3_600_000);
    expect(rangeToWindow("7d", 1e12).to - rangeToWindow("7d", 1e12).from).toBe(7 * 86_400_000);
    expect(rangeToWindow("30d", 1e12).to - rangeToWindow("30d", 1e12).from).toBe(30 * 86_400_000);
  });
  it("finds nearest", () => {
    expect(nearestIndex([], 1)).toBe(-1);
    expect(nearestIndex([10, 20, 30], 14)).toBe(0);
    expect(nearestIndex([10, 20, 30], 16)).toBe(1);
    expect(nearestIndex([10, 20, 30], 99)).toBe(2);
    expect(nearestIndex([10, 20, 30], -5)).toBe(0);
  });
});
