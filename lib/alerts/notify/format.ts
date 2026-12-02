// Pure Telegram (HTML parse mode) formatting of alert notification batches.

import type { AlertNotification, Severity } from "../types";

export const TELEGRAM_LIMIT = 4096;
export const DEFAULT_TIMEZONE = "Europe/Berlin";

export type FormatOptions = {
  hostname: string;
  timezone?: string;
  /** e.g. https://obsy.tailnet.ts.net (no trailing slash needed); the link line is omitted when empty. */
  publicUrl?: string;
};

export const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24) return restMinutes ? `${hours} h ${restMinutes} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `${days} d ${restHours} h` : `${days} d`;
}

function safeTimezone(timezone: string | undefined): string {
  const candidate = timezone || DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: candidate });
    return candidate;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

/** "14:28" in the given timezone. */
export function formatClock(ms: number, timezone?: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: safeTimezone(timezone), hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
}

/** Minutes since local midnight in the timezone. */
export function minutesOfDay(ms: number, timezone?: string): number {
  const [h, m] = formatClock(ms, timezone).split(":").map(Number);
  return h * 60 + m;
}

const SEVERITY_ICON: Record<Severity, string> = { critical: "🔴", warning: "🟠", info: "🔵" };

function title(n: AlertNotification): string {
  if (n.source === "ai") return `🤖 ${n.ruleName}`;
  if (n.ruleId === "service-down" && n.serviceName) return n.kind === "resolved" ? `${n.targetLabel} is back up` : `${n.targetLabel} is down`;
  return `${n.targetLabel}: ${n.ruleName}`;
}

function linkOf(n: AlertNotification, options: FormatOptions): string | null {
  const base = options.publicUrl?.trim().replace(/\/+$/, "");
  if (!base) return null;
  return `${base}${n.link.startsWith("/") ? "" : "/"}${n.link}`;
}

function headline(n: AlertNotification): string {
  const test = n.test ? "🧪 Test from Obsy\n" : "";
  const label = n.severity.toUpperCase();
  if (n.kind === "resolved") return `${test}✅ <b>RESOLVED · ${escapeHtml(title(n))}</b> (down ${formatDuration(n.durationMs)})`;
  if (n.kind === "reminder") return `${test}🔁 <b>STILL FIRING · ${label} · ${escapeHtml(title(n))}</b>`;
  return `${test}${SEVERITY_ICON[n.severity]} <b>${label} · ${escapeHtml(title(n))}</b>`;
}

function formatSingle(n: AlertNotification, options: FormatOptions): string {
  const lines = [headline(n)];
  if (n.kind !== "resolved") lines.push(escapeHtml(n.message));
  const clock = formatClock(n.kind === "resolved" ? n.at : n.startedAt, options.timezone);
  lines.push(`${n.kind === "resolved" ? "Resolved" : "Since"} ${clock} · ${escapeHtml(options.hostname)}`);
  const link = linkOf(n, options);
  if (link) lines.push(`Open: ${escapeHtml(link)}`);
  return lines.join("\n");
}

function compactLine(n: AlertNotification, options: FormatOptions): string {
  const clock = formatClock(n.kind === "resolved" ? n.at : n.startedAt, options.timezone);
  if (n.kind === "resolved") return `✅ ${escapeHtml(title(n))} (${formatDuration(n.durationMs)}) · ${clock}`;
  const icon = n.kind === "reminder" ? "🔁" : SEVERITY_ICON[n.severity];
  return `${icon} <b>${escapeHtml(title(n))}</b> — ${escapeHtml(clip(n.message, COMPACT_MESSAGE))} · ${clock}`;
}

/** Fits header + lines + optional footer into the Telegram limit, replacing the lines that do not fit by "… and N more". */
function fit(header: string, lines: string[], footer: string | null): string {
  const tail = footer ? `\n${footer}` : "";
  const build = (shown: number) => {
    const more = lines.length - shown;
    return [header, ...lines.slice(0, shown), ...(more > 0 ? [`… and ${more} more`] : [])].join("\n") + tail;
  };
  for (let shown = lines.length; shown > 0; shown -= 1) {
    const text = build(shown);
    if (text.length <= TELEGRAM_LIMIT) return text;
  }
  return cutHtml(build(0), TELEGRAM_LIMIT);
}

/** Cuts escaped HTML to `max` characters without splitting an entity such as `&amp;` (Telegram rejects that). */
export function cutHtml(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).replace(/&[#a-zA-Z0-9]*$/, "")}…`;
}

/** Shortens raw text (before escaping) to `max` characters. */
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
const COMPACT_MESSAGE = 300;

const orderRank = (n: AlertNotification) => (n.kind === "resolved" ? 1 : 0);

/** One message for a batch: a single notification in full, several as a header plus one line each (firing first, then resolved). */
export function formatBatch(batch: readonly AlertNotification[], options: FormatOptions): string {
  if (batch.length === 1) return fit(formatSingle(batch[0], options), [], null);
  const sorted = [...batch].sort((a, b) => orderRank(a) - orderRank(b));
  const base = options.publicUrl?.trim().replace(/\/+$/, "");
  const header = `<b>${batch.length} alerts on ${escapeHtml(options.hostname)}</b>${batch.some((n) => n.test) ? " (🧪 test)" : ""}`;
  return fit(header, sorted.map((n) => compactLine(n, options)), base ? `Open: ${escapeHtml(`${base}/alerts`)}` : null);
}

/** What was held during quiet hours: still-firing warnings, plus the names of those that resolved in the meantime. */
export function formatQuietSummary(held: readonly AlertNotification[], resolvedOvernight: readonly string[], options: FormatOptions): string {
  const header = `🌙 <b>Quiet hours ended · ${escapeHtml(options.hostname)}</b>`;
  const lines = held.map((n) => compactLine(n, options));
  if (resolvedOvernight.length) {
    lines.push(`✅ Resolved overnight (${resolvedOvernight.length}): ${escapeHtml(resolvedOvernight.join(", "))}`);
  }
  if (!held.length && !resolvedOvernight.length) lines.push("Nothing to report.");
  const base = options.publicUrl?.trim().replace(/\/+$/, "");
  return fit(header, lines, base && held.length ? `Open: ${escapeHtml(`${base}/alerts`)}` : null);
}
