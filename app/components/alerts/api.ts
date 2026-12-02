import type { ActiveAlert, RuleView, MetricDefinition, AlertsConfig } from "@/lib/alerts";
import type { ConfigFileStatus } from "@/lib/config";
import type { AlertEvent } from "@/lib/store/types";

export type HistoryEvent = AlertEvent & { ruleName: string; targetLabel: string };

export type AlertsBody = {
  now: number;
  active: ActiveAlert[];
  rules: RuleView[];
  catalogue: MetricDefinition[];
  defaultRuleIds: string[];
  services: { id: string; name: string }[];
  config: AlertsConfig;
  configStatus: ConfigFileStatus;
  events: HistoryEvent[];
  eventsError: string | null;
};

export type WriteResult<T = unknown> = { ok: true; data: T } | { ok: false; error: string; errors: string[] };

/** A write call with the `x-obsy-action` header; errors come back as messages, never thrown. */
export async function write<T = unknown>(url: string, method: "POST" | "PUT" | "DELETE", action: string, body?: unknown): Promise<WriteResult<T>> {
  try {
    const response = await fetch(url, {
      method,
      headers: { "x-obsy-action": action, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
    const data = (await response.json().catch(() => ({}))) as { error?: string; errors?: string[] };
    if (!response.ok) return { ok: false, error: data.error ?? `Request failed (${response.status})`, errors: data.errors ?? [] };
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, error: "Could not reach the server", errors: [] };
  }
}

export const DURATION_PATTERN = /^\d+(?:\.\d+)?(?:ms|s|m|h)$/;

/** Client-side check of a threshold for a metric; returns a message or null. */
export function thresholdError(text: string, metric: MetricDefinition): string | null {
  if (text.trim() === "") return "Enter a number";
  const value = Number(text);
  if (!Number.isFinite(value)) return "Enter a number";
  if (value < 0) return "Must be 0 or more";
  if (metric.unit === "%" && metric.id !== "container.cpu.percent" && value > 100) return "Must be at most 100";
  return null;
}

export function durationError(text: string, optional: boolean): string | null {
  const value = text.trim();
  if (value === "") return optional ? null : 'Enter a duration such as "5m"';
  if (!DURATION_PATTERN.test(value) || Number.parseFloat(value) <= 0) return 'Use a number and a unit, e.g. "30s", "5m", "1h"';
  return null;
}

export function formatValue(value: number | null, unit: string): string {
  if (value === null) return "—";
  const rounded = Number.isInteger(value) ? String(value) : value.toFixed(Math.abs(value) >= 100 ? 0 : 1);
  return unit ? `${rounded}${unit === "%" ? "%" : ` ${unit}`}` : rounded;
}
