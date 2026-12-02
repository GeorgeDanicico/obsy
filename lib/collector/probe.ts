// One run of an HTTP or TCP check, and the TLS certificate reader. No scheduling or state here (see checks.ts).

import net from "node:net";
import tls from "node:tls";

import { checkTimeoutMs, type HttpCheck, type TcpCheck } from "../config/types";

/** What one run of a check found. */
export type CheckOutcome = {
  ok: boolean;
  /** Connect time (tcp) or time to the response headers (http); null when nothing answered. */
  latencyMs: number | null;
  statusCode: number | null;
  /** Short reason, set when `ok` is false. */
  error: string | null;
};

export const DEFAULT_EXPECT_STATUS: readonly [number, number] = [200, 399];
/** `bodyContains` looks at no more than this much of the body. */
export const MAX_BODY_BYTES = 256 * 1024;

type FetchFn = typeof fetch;
type ErrorLike = { name?: string; message?: string; code?: string; cause?: unknown };

const MESSAGE_LIMIT = 200;
const clip = (text: string) => (text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT - 1)}…` : text);

/** "5 s", "1.5 s", "250 ms". */
export function formatDuration(ms: number): string {
  return ms >= 1000 ? `${Number((ms / 1000).toFixed(2))} s` : `${Math.round(ms)} ms`;
}

function codeOf(error: unknown): string | undefined {
  const e = error as ErrorLike | undefined;
  if (e?.code) return e.code;
  const cause = e?.cause as ErrorLike | undefined;
  return cause?.code ?? (cause?.cause as ErrorLike | undefined)?.code;
}

/** A short, readable reason for a network error (`fetch failed` hides the real one in `cause`). */
export function describeNetworkError(error: unknown, host: string): string {
  const code = codeOf(error);
  switch (code) {
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return `DNS lookup failed for ${host}`;
    case "ECONNREFUSED":
    case "ECONNRESET":
    case "EHOSTUNREACH":
    case "ENETUNREACH":
    case "ETIMEDOUT":
      return code;
  }
  if (code && /CERT|SELF_SIGNED|TLS|SSL|ERR_TLS/i.test(code)) return `TLS error: ${code}`;
  const e = error as ErrorLike | undefined;
  const cause = e?.cause as ErrorLike | undefined;
  const message = cause?.message ?? e?.message ?? String(error);
  return clip(code ? `${code}: ${message}` : message);
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** Reads at most MAX_BODY_BYTES of the body, then stops; true when `needle` is in what was read. */
async function bodyHas(response: Response, needle: string): Promise<boolean> {
  const reader = response.body?.getReader();
  if (!reader) return needle === "";
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (bytes < MAX_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = bytes + value.byteLength > MAX_BODY_BYTES ? value.subarray(0, MAX_BODY_BYTES - bytes) : value;
      bytes += chunk.byteLength;
      text += decoder.decode(chunk, { stream: true });
      if (text.includes(needle)) return true;
    }
    text += decoder.decode();
    return text.includes(needle);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function runHttpCheck(check: HttpCheck, options: { fetch?: FetchFn; now?: () => number } = {}): Promise<CheckOutcome> {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? (() => performance.now());
  const timeoutMs = checkTimeoutMs(check);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const started = now();
  let latencyMs: number | null = null;
  let statusCode: number | null = null;
  try {
    const response = await doFetch(check.url, { method: check.method ?? "GET", signal: controller.signal, cache: "no-store", redirect: "manual" });
    latencyMs = Math.round(now() - started);
    statusCode = response.status;
    const expect = check.expect;
    const [min, max] = expect?.status ?? DEFAULT_EXPECT_STATUS;
    let error: string | null = null;
    if (statusCode < min || statusCode > max) error = `HTTP ${statusCode} (expected ${min}–${max})`;
    else if (expect?.maxResponseMs !== undefined && latencyMs > expect.maxResponseMs) error = `slow: ${latencyMs} ms > ${expect.maxResponseMs} ms`;
    const needle = expect?.bodyContains;
    if (!error && needle) {
      const found = check.method === "HEAD" ? false : await bodyHas(response, needle);
      if (!found) error = clip(`body does not contain ${JSON.stringify(needle)}`);
    } else {
      await response.body?.cancel().catch(() => {});
    }
    return { ok: error === null, latencyMs, statusCode, error };
  } catch (error) {
    const message = timedOut ? `timeout after ${formatDuration(timeoutMs)}` : describeNetworkError(error, hostOf(check.url));
    return { ok: false, latencyMs, statusCode, error: message };
  } finally {
    clearTimeout(timer);
  }
}

export async function runTcpCheck(check: TcpCheck, options: { now?: () => number } = {}): Promise<CheckOutcome> {
  const now = options.now ?? (() => performance.now());
  const timeoutMs = checkTimeoutMs(check);
  const started = now();
  return new Promise<CheckOutcome>((resolve) => {
    const socket = net.connect({ host: check.host, port: check.port });
    let settled = false;
    const finish = (outcome: CheckOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ ok: false, latencyMs: null, statusCode: null, error: `timeout after ${formatDuration(timeoutMs)}` }), timeoutMs);
    socket.once("connect", () => finish({ ok: true, latencyMs: Math.round(now() - started), statusCode: null, error: null }));
    socket.once("error", (error) => finish({ ok: false, latencyMs: null, statusCode: null, error: describeNetworkError(error, check.host) }));
  });
}

/** The certificate of a TLS endpoint: its expiry (ms since epoch) and, separately, whether it is trusted. */
export type TlsReading = { validTo: number | null; error: string | null };
export type TlsReader = (host: string, port: number, timeoutMs: number) => Promise<TlsReading>;

/** Connects only to read the certificate (`rejectUnauthorized: false`); an untrusted certificate is reported in `error`. */
export const readTlsCertificate: TlsReader = (host, port, timeoutMs) =>
  new Promise<TlsReading>((resolve) => {
    let settled = false;
    const finish = (reading: TlsReading) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(reading);
    };
    const socket = tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false }, () => {
      const cert = socket.getPeerCertificate();
      const validTo = cert && cert.valid_to ? Date.parse(cert.valid_to) : NaN;
      const error = socket.authorized ? null : `invalid certificate: ${String(socket.authorizationError ?? "not trusted")}`;
      finish({ validTo: Number.isFinite(validTo) ? validTo : null, error });
    });
    const timer = setTimeout(() => finish({ validTo: null, error: `TLS timeout after ${formatDuration(timeoutMs)}` }), timeoutMs);
    socket.once("error", (error) => finish({ validTo: null, error: describeNetworkError(error, host) }));
  });

/** Whole days from `now` until `validTo` (negative once expired). */
export function daysUntil(validTo: number, now: number): number {
  return Math.floor((validTo - now) / 86_400_000);
}
