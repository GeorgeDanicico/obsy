// Validation of /api/history query parameters.

import { HISTORY_RANGES, type HistoryRangeName, type HistoryScope } from "./types";

export const RANGE_MS: Record<HistoryRangeName, number> = {
  "1h": 3_600_000,
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
};

export const MAX_SPAN_MS = 90 * 86_400_000;
export const MAX_POINTS = 500;
export const DEFAULT_POINTS = 120;
const SCOPES: readonly HistoryScope[] = ["host", "container", "service", "check"];
/** Same shape as service ids and checks ids in services.json, and app ids. */
const SAFE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export type HistoryQuery = { scope: HistoryScope; id: string | null; from: number; to: number; points: number };
export type ParseResult = { ok: true; query: HistoryQuery } | { ok: false; error: string };

const fail = (error: string): ParseResult => ({ ok: false, error });

function parseInteger(name: string, raw: string): number | string {
  if (!/^\d{1,15}$/.test(raw)) return `${name} must be a whole number`;
  return Number(raw);
}

export function parseHistoryParams(params: URLSearchParams, now: number): ParseResult {
  const scope = params.get("scope");
  if (!scope || !(SCOPES as readonly string[]).includes(scope)) return fail(`scope must be one of ${SCOPES.join(", ")}`);

  const id = params.get("id");
  if (scope === "host") {
    if (id !== null && id !== "host") return fail('id is not used with scope=host (omit it or use "host")');
  } else {
    if (!id) return fail("id is required");
    if (scope === "check") {
      const parts = id.split(":");
      if (parts.length !== 2 || !SAFE_ID.test(parts[0]) || !SAFE_ID.test(parts[1])) return fail('id for scope=check must be "serviceId:checkId"');
    } else if (!SAFE_ID.test(id)) {
      return fail("id is not a valid identifier");
    }
  }

  const range = params.get("range");
  const fromRaw = params.get("from");
  const toRaw = params.get("to");
  let from: number;
  let to: number;
  if (range !== null) {
    if (fromRaw !== null || toRaw !== null) return fail("use either range or from/to, not both");
    if (!(HISTORY_RANGES as readonly string[]).includes(range)) return fail(`range must be one of ${HISTORY_RANGES.join(", ")}`);
    to = now;
    from = now - RANGE_MS[range as HistoryRangeName];
  } else if (fromRaw !== null || toRaw !== null) {
    if (fromRaw === null || toRaw === null) return fail("from and to must be given together");
    const f = parseInteger("from", fromRaw);
    const t = parseInteger("to", toRaw);
    if (typeof f === "string") return fail(f);
    if (typeof t === "string") return fail(t);
    if (f >= t) return fail("from must be before to");
    if (t - f > MAX_SPAN_MS) return fail("the window may span at most 90 days");
    from = f;
    to = t;
  } else {
    to = now;
    from = now - RANGE_MS["24h"];
  }

  let points = DEFAULT_POINTS;
  const pointsRaw = params.get("points");
  if (pointsRaw !== null) {
    const p = parseInteger("points", pointsRaw);
    if (typeof p === "string") return fail(p);
    if (p < 1 || p > MAX_POINTS) return fail(`points must be between 1 and ${MAX_POINTS}`);
    points = p;
  }
  return { ok: true, query: { scope: scope as HistoryScope, id, from, to, points } };
}
