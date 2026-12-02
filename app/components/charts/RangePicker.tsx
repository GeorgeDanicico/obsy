"use client";

import { RANGES, rangeToWindow, type Range } from "./helpers";

export { rangeToWindow };
export type { Range };

const LABELS: Record<Range, string> = { "1h": "1 h", "24h": "24 h", "7d": "7 d", "30d": "30 d" };

export function RangePicker({ value, onChange, ranges = RANGES }: { value: Range; onChange: (r: Range) => void; ranges?: Range[] }) {
  return <div aria-label="Time range" className="ch-range" role="group">
    {ranges.map((r) => <button aria-pressed={r === value} className={r === value ? "active" : ""} key={r} onClick={() => onChange(r)} type="button">{LABELS[r]}</button>)}
  </div>;
}
