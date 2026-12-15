import { describe, expect, it } from "vitest";

import type { AlertNotification } from "../types";
import {
  ackCallbackData,
  ackKeyboard,
  alertLines,
  appendLines,
  escapeHtml,
  formatAckLine,
  formatBatch,
  formatDuration,
  formatQuietSummary,
  markAlertLinesAcknowledged,
  MAX_ACK_BUTTONS,
  parseAckCallback,
  remainingAckKeyboard,
  TELEGRAM_LIMIT,
} from "./format";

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
    expect(text).toBe(`🟡 <b>WARNING · Host (vps): Host CPU</b>\nCheck "home" failed 2× — HTTP 502\nSince 14:28 · production-vps`);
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
    expect(lines[2]).toContain("🟡");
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

describe("ack buttons", () => {
  const E1 = "0123456789abcdef0123";
  const E2 = "abcdefabcdefabcdef01";
  it("callback data: ack:<id> within 64 bytes, parsed back", () => {
    expect(ackCallbackData(E1)).toBe(`ack:${E1}`);
    expect(ackCallbackData("test-0123456789ab")).toBe("ack:test-0123456789ab");
    expect(ackCallbackData("x".repeat(60))).toBe(`ack:${"x".repeat(60)}`);
    expect(ackCallbackData("x".repeat(61))).toBeNull();
    expect(ackCallbackData("é".repeat(31))).toBeNull(); // 62 bytes + 4
    expect(ackCallbackData("")).toBeNull();
    expect(parseAckCallback(`ack:${E1}`)).toEqual({ kind: "one", eventId: E1 });
    expect(parseAckCallback("ackall")).toEqual({ kind: "all" });
    expect(parseAckCallback("ack:")).toBeNull();
    expect(parseAckCallback("other")).toBeNull();
    expect(parseAckCallback(undefined)).toBeNull();
  });

  it("keyboard: firing and reminder only, deduplicated, Ack all for 2+", () => {
    expect(ackKeyboard([{ ...base, kind: "resolved" }])).toBeNull();
    expect(ackKeyboard([base])).toEqual({ keyboard: [[{ text: "✅ Ack Expense Tracker is down", callback_data: "ack:e1" }]], eventIds: ["e1"] });
    const two = ackKeyboard([base, { ...base, kind: "reminder" }, { ...base, eventId: "e2", source: "ai", ruleName: "Disk trend" }, { ...base, eventId: "e3", kind: "resolved" }])!;
    expect(two.eventIds).toEqual(["e1", "e2"]);
    expect(two.keyboard).toEqual([
      [{ text: "✅ Ack Expense Tracker is down", callback_data: "ack:e1" }],
      [{ text: "✅ Ack 🤖 Disk trend", callback_data: "ack:e2" }],
      [{ text: "✅ Ack all", callback_data: "ackall" }],
    ]);
  });

  it("remaining keyboard keeps unacked buttons, Ack all only for 2+", () => {
    const { keyboard } = ackKeyboard([{ ...base, eventId: E1 }, { ...base, eventId: E2 }, { ...base, eventId: "e3" }])!;
    expect(remainingAckKeyboard(keyboard, [E2, "e3"]).map((r) => r[0].callback_data)).toEqual([`ack:${E2}`, "ack:e3", "ackall"]);
    expect(remainingAckKeyboard(keyboard, [E2]).map((r) => r[0].callback_data)).toEqual([`ack:${E2}`]);
    expect(remainingAckKeyboard(keyboard, [])).toEqual([]);
    // Events beyond the button cap have no row of their own: "Ack all" still covers them.
    expect(remainingAckKeyboard(keyboard, ["e9", "e10"])).toEqual([[{ text: "✅ Ack all", callback_data: "ackall" }]]);
  });

  it("caps the per-alert rows, keeps every event id", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ ...base, eventId: `e${i}` }));
    const result = ackKeyboard(many)!;
    expect(result.keyboard).toHaveLength(MAX_ACK_BUTTONS + 1);
    expect(result.keyboard.at(-1)![0].callback_data).toBe("ackall");
    expect(result.eventIds).toHaveLength(30);
  });

  it("ack line: escaped, clock in the timezone", () => {
    expect(formatAckLine("@george", T, "Europe/Berlin")).toBe("👀 Acknowledged by @george at 14:28");
    expect(formatAckLine("<Bob & Co>", T, "UTC", "Host <CPU>")).toBe("👀 Host &lt;CPU&gt; acknowledged by &lt;Bob &amp; Co&gt; at 13:28");
    expect(formatAckLine("  ", T, "UTC")).toBe("👀 Acknowledged by someone at 13:28");
  });

  it("appendLines stays within the limit by dropping whole original lines", () => {
    expect(appendLines("a\nb", [])).toBe("a\nb");
    expect(appendLines("a\nb", ["c", "d"])).toBe("a\nb\nc\nd");
    const long = Array.from({ length: 100 }, (_, i) => `<b>line ${i}</b> ${"x".repeat(40)}`).join("\n");
    const text = appendLines(long, ["✅ Acknowledged by @george at 14:02"]);
    expect(text.length).toBeLessThanOrEqual(TELEGRAM_LIMIT);
    expect(text.endsWith("\n…\n✅ Acknowledged by @george at 14:02")).toBe(true);
    expect(text.split("\n").slice(0, -2).every((line) => /^<b>line \d+<\/b> x+$/.test(line))).toBe(true);
  });
});

describe("acknowledged alert lines", () => {
  it("recolours only the acked alert's line in a batch, and is idempotent", () => {
    const batch = [base, { ...base, eventId: "e2", severity: "warning" as const, targetLabel: "Other", serviceName: "Other" }, { ...base, eventId: "e3", kind: "resolved" as const }];
    const html = formatBatch(batch, opts);
    const lines = alertLines(batch, opts);
    expect(Object.keys(lines)).toEqual(["e1", "e2"]);
    const once = markAlertLinesAcknowledged(html, [lines.e2]);
    expect(once).toContain("\n🔴 <b>Expense Tracker is down");
    expect(once).toContain("\n🟠 <b>Other is down");
    expect(once).not.toContain("🟡");
    expect(markAlertLinesAcknowledged(once, [lines.e2])).toBe(once);
    expect(once).toContain("✅ Expense Tracker is back up"); // resolved keeps its tick
  });

  it("recolours a single alert's headline and a reminder's 🔁", () => {
    for (const n of [base, { ...base, kind: "reminder" as const }]) {
      const html = formatBatch([n], opts);
      const out = markAlertLinesAcknowledged(html, Object.values(alertLines([n], opts)));
      expect(out.startsWith("🟠 <b>")).toBe(true);
      expect(out.slice(2)).toBe(html.slice(2));
    }
  });

  it("leaves a line that is not in the message (cut by the length limit) alone", () => {
    expect(markAlertLinesAcknowledged("header\n🔴 <b>a</b>", ["🔴 <b>b</b>"])).toBe("header\n🔴 <b>a</b>");
  });
});
