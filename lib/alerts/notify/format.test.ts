import { describe, expect, it } from "vitest";

import type { AlertNotification } from "../types";
import { escapeHtml, formatBatch, formatDuration, formatQuietSummary } from "./format";

const T = Date.parse("2026-11-28T13:28:00.000Z"); // 14:28 in Europe/Berlin
const base: AlertNotification = {
  kind: "firing",
  severity: "critical",
  ruleId: "service-down",
  ruleName: "Service down",
  target: "expense-tracker",
  targetLabel: "Expense Tracker",
  serviceId: "expense-tracker",
  serviceName: "Expense Tracker",
  metric: "check.ok",
  value: 0,
  threshold: 1,
  comparison: "below",
  unit: "",
  message: 'Check "home" failed 2× — HTTP 502',
  startedAt: T,
  at: T,
  durationMs: 4 * 60_000,
  eventId: "e1",
  link: "/services/expense-tracker",
};
const opts = { hostname: "production-vps", timezone: "Europe/Berlin", publicUrl: "https://obsy.example.ts.net/" };

describe("formatDuration", () => {
  it("is human", () => {
    expect([45_000, 240_000, 7_500_000, 97_200_000, 3_600_000, 86_400_000].map(formatDuration)).toEqual(["45 s", "4 min", "2 h 5 min", "1 d 3 h", "1 h", "1 d"]);
  });
});

describe("formatBatch", () => {
  it("single firing", () => {
    expect(formatBatch([base], opts)).toBe(
      `🔴 <b>CRITICAL · Expense Tracker is down</b>\nCheck "home" failed 2× — HTTP 502\nSince 14:28 · production-vps\nOpen: https://obsy.example.ts.net/services/expense-tracker`,
    );
  });
  it("warning icon and no link without OBSY_PUBLIC_URL", () => {
    const text = formatBatch([{ ...base, severity: "warning", ruleId: "host-cpu", ruleName: "Host CPU", targetLabel: "Host (vps)" }], { ...opts, publicUrl: undefined });
    expect(text).toBe(`🟠 <b>WARNING · Host (vps): Host CPU</b>\nCheck "home" failed 2× — HTTP 502\nSince 14:28 · production-vps`);
  });
  it("single resolved", () => {
    expect(formatBatch([{ ...base, kind: "resolved" }], { ...opts, publicUrl: "" })).toBe(
      `✅ <b>RESOLVED · Expense Tracker is back up</b> (down 4 min)\nResolved 14:28 · production-vps`,
    );
  });
  it("reminder", () => {
    expect(formatBatch([{ ...base, kind: "reminder" }], opts).split("\n")[0]).toBe("🔁 <b>STILL FIRING · CRITICAL · Expense Tracker is down</b>");
  });
  it("test marker", () => {
    expect(formatBatch([{ ...base, test: true }], opts).startsWith("🧪 Test from Obsy\n")).toBe(true);
  });
  it("escapes <>&", () => {
    const text = formatBatch([{ ...base, targetLabel: "A <b> & C", message: "x < 5 && y > 3" }], opts);
    expect(text).toContain("A &lt;b&gt; &amp; C");
    expect(text).toContain("x &lt; 5 &amp;&amp; y &gt; 3");
    expect(escapeHtml("<&>")).toBe("&lt;&amp;&gt;");
  });
  it("batch: header, firing first then resolved", () => {
    const text = formatBatch([{ ...base, kind: "resolved", targetLabel: "Wiki", ruleId: "x", ruleName: "Slow" }, base, { ...base, severity: "warning", targetLabel: "Host", ruleId: "h", ruleName: "RAM" }], opts);
    const lines = text.split("\n");
    expect(lines[0]).toBe("<b>3 alerts on production-vps</b>");
    expect(lines[1]).toContain("🔴");
    expect(lines[2]).toContain("🟠");
    expect(lines[3]).toBe("✅ Wiki: Slow (4 min) · 14:28");
    expect(lines[4]).toBe("Open: https://obsy.example.ts.net/alerts");
  });
  it("truncates a long batch under 4096 chars", () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ ...base, targetLabel: `Service ${i}`, target: `s${i}` }));
    const text = formatBatch(many, opts);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toMatch(/… and \d+ more/);
  });
  it("falls back to the default timezone when invalid", () => {
    expect(formatBatch([base], { ...opts, timezone: "Nope/Zone" })).toContain("Since 14:28");
  });
});

describe("formatQuietSummary", () => {
  it("lists held and resolved overnight", () => {
    const text = formatQuietSummary([{ ...base, severity: "warning" }], ["Wiki (Slow responses)"], opts);
    expect(text).toContain("🌙 <b>Quiet hours ended · production-vps</b>");
    expect(text).toContain("Resolved overnight (1): Wiki (Slow responses)");
  });
});

describe("long AI-raised text", () => {
  // An AI event message can be 2000 characters; "&" and "<" grow five- and four-fold when escaped.
  const ai = (message: string, eventId = "e1"): AlertNotification => ({ ...base, eventId, source: "ai", ruleId: "ai", ruleName: "Disk trend", message });
  const openEntity = /&[#a-zA-Z0-9]*(?![#a-zA-Z0-9;])/;

  it("never cuts an HTML entity in half when a single message is too long", () => {
    for (let pad = 0; pad < 6; pad += 1) {
      const text = formatBatch([ai("x".repeat(pad) + "&".repeat(2000 - pad))], { hostname: "vps" });
      expect(text.length).toBeLessThanOrEqual(4096);
      expect(text.replace(/&(amp|lt|gt);/g, "")).not.toMatch(openEntity);
      expect(text).toContain("🤖 Disk trend");
    }
  });

  it("shortens each line of a batch so long messages do not hide every alert", () => {
    const text = formatBatch([ai("<".repeat(2000), "a"), ai("<".repeat(2000), "b"), ai("<".repeat(2000), "c")], { hostname: "vps" });
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).not.toContain("more");
    expect(text.match(/🤖 Disk trend/g)).toHaveLength(3);
  });
});
