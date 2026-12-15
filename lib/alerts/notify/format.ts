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

const SEVERITY_ICON: Record<Severity, string> = { critical: "🔴", warning: "🟡", info: "🔵" };
const REMINDER_ICON = "🔁";
/** Replaces the severity (or reminder) dot of an alert once it is acknowledged. Resolved messages keep ✅. */
export const ACK_ICON = "🟠";
/** Starts the line added to a message when one of its alerts is acknowledged. */
export const ACK_LINE_ICON = "👀";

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
  if (n.kind === "reminder") return `${test}${REMINDER_ICON} <b>STILL FIRING · ${label} · ${escapeHtml(title(n))}</b>`;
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
  const icon = n.kind === "reminder" ? REMINDER_ICON : SEVERITY_ICON[n.severity];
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

// ---- acknowledge buttons ----

export type InlineButton = { text: string; callback_data: string };
export type InlineKeyboard = InlineButton[][];

/** Telegram's limit on `callback_data` (bytes). */
export const CALLBACK_DATA_MAX_BYTES = 64;
export const ACK_CALLBACK_PREFIX = "ack:";
export const ACK_ALL_CALLBACK = "ackall";
/** Characters of the alert title shown on an ack button (Telegram cuts long buttons on phones). */
export const ACK_LABEL_MAX = 32;
/**
 * Per-alert ack buttons on one message (Telegram caps inline keyboards at about 100 buttons and limits the markup size;
 * a refused keyboard would lose the whole message). The rest are covered by "Ack all", which acks every linked event.
 */
export const MAX_ACK_BUTTONS = 20;

/** `ack:<eventId>`, or null when it would not fit Telegram's 64-byte limit (no button then). */
export function ackCallbackData(eventId: string): string | null {
  const data = `${ACK_CALLBACK_PREFIX}${eventId}`;
  return eventId && new TextEncoder().encode(data).length <= CALLBACK_DATA_MAX_BYTES ? data : null;
}

/** Parses a button's `callback_data`: one event, all events of the message, or not ours. */
export function parseAckCallback(data: string | undefined | null): { kind: "one"; eventId: string } | { kind: "all" } | null {
  if (data === ACK_ALL_CALLBACK) return { kind: "all" };
  if (data && data.startsWith(ACK_CALLBACK_PREFIX) && data.length > ACK_CALLBACK_PREFIX.length) return { kind: "one", eventId: data.slice(ACK_CALLBACK_PREFIX.length) };
  return null;
}

/** Button text (plain text, not HTML): "✅ Ack Host (vps): Host CPU", the title cut to stay readable. */
export function ackButtonText(n: AlertNotification): string {
  return `✅ Ack ${clip(title(n), ACK_LABEL_MAX)}`;
}

/**
 * One "Ack" row per firing/reminder alert of the batch (deduplicated by event id, at most MAX_ACK_BUTTONS rows), plus
 * "Ack all" when there are 2+. `eventIds` lists every acknowledgeable event, also those beyond the button cap.
 * Null when the batch has nothing to acknowledge (e.g. resolved only).
 */
export function ackKeyboard(batch: readonly AlertNotification[]): { keyboard: InlineKeyboard; eventIds: string[] } | null {
  const rows: InlineKeyboard = [];
  const eventIds: string[] = [];
  for (const n of batch) {
    if (n.kind === "resolved" || eventIds.includes(n.eventId)) continue;
    const data = ackCallbackData(n.eventId);
    if (!data) continue;
    eventIds.push(n.eventId);
    if (rows.length < MAX_ACK_BUTTONS) rows.push([{ text: ackButtonText(n), callback_data: data }]);
  }
  if (!rows.length) return null;
  if (eventIds.length >= 2) rows.push([{ text: "✅ Ack all", callback_data: ACK_ALL_CALLBACK }]);
  return { keyboard: rows, eventIds };
}

/** Keeps only the ack buttons of `remainingEventIds`; "Ack all" while 2+ events remain (also ones without a button). Empty when none remain. */
export function remainingAckKeyboard(keyboard: InlineKeyboard, remainingEventIds: readonly string[]): InlineKeyboard {
  const remaining = new Set(remainingEventIds);
  const rows = keyboard
    .map((row) => row.filter((b) => { const parsed = parseAckCallback(b.callback_data); return parsed?.kind === "one" && remaining.has(parsed.eventId); }))
    .filter((row) => row.length > 0);
  if (remaining.size >= 2) rows.push([{ text: "✅ Ack all", callback_data: ACK_ALL_CALLBACK }]);
  return rows;
}

/** "👀 Acknowledged by @george at 14:02" (HTML; `by` and `what` are escaped). `what` names the alert when the message has several. */
export function formatAckLine(by: string, at: number, timezone?: string, what?: string): string {
  const subject = what ? `${escapeHtml(clip(what, ACK_LABEL_MAX * 2))} acknowledged` : "Acknowledged";
  return `${ACK_LINE_ICON} ${subject} by ${escapeHtml(clip(by.trim() || "someone", 64))} at ${formatClock(at, timezone)}`;
}

/**
 * The line of a formatted message (`formatBatch` / `formatQuietSummary` of the same notifications and options) that
 * starts with each acknowledgeable alert's dot, by event id: what `markAlertLinesAcknowledged` recolours later.
 * Resolved notifications have none.
 */
export function alertLines(batch: readonly AlertNotification[], options: FormatOptions, single = batch.length === 1): Record<string, string> {
  const lines: Record<string, string> = {};
  for (const n of batch) {
    if (n.kind === "resolved" || !n.eventId || n.eventId in lines) continue;
    // A test headline is "🧪 Test from Obsy\n<dot> …": the dot line is the last one.
    lines[n.eventId] = single ? headline(n).split("\n").pop()! : compactLine(n, options);
  }
  return lines;
}

const ALERT_DOTS = [...Object.values(SEVERITY_ICON), REMINDER_ICON];

/**
 * Swaps the leading dot of each of `lines` (from `alertLines`) for ACK_ICON where it still appears at the start of a
 * line of `html`. Lines already recoloured, or cut from the message, are left alone, so calling it again is harmless.
 */
export function markAlertLinesAcknowledged(html: string, lines: readonly string[]): string {
  let out = html;
  for (const line of lines) {
    const dot = ALERT_DOTS.find((d) => line.startsWith(`${d} `));
    if (!dot) continue;
    let at = out.indexOf(line);
    while (at > 0 && out[at - 1] !== "\n") at = out.indexOf(line, at + 1);
    if (at < 0) continue;
    out = `${out.slice(0, at)}${ACK_ICON}${out.slice(at + dot.length)}`;
  }
  return out;
}

/**
 * Appends lines to a sent message's HTML within the Telegram limit. When it does not fit, whole lines of the original
 * are dropped from the end (each line is balanced HTML, so no tag or entity is split) and replaced by "…".
 */
export function appendLines(html: string, lines: readonly string[]): string {
  if (!lines.length) return html;
  const tail = lines.join("\n");
  const full = `${html}\n${tail}`;
  if (full.length <= TELEGRAM_LIMIT) return full;
  const original = html.split("\n");
  for (let keep = original.length - 1; keep > 0; keep -= 1) {
    const text = `${original.slice(0, keep).join("\n")}\n…\n${tail}`;
    if (text.length <= TELEGRAM_LIMIT) return text;
  }
  return cutHtml(tail, TELEGRAM_LIMIT);
}
