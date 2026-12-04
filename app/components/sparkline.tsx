export function Sparkline({ data, color = "#2f5bd3" }: { data: number[]; color?: string }) {
  const safeData = data.length > 1 ? data : [data[0] ?? 0, data[0] ?? 0];
  const min = Math.min(...safeData);
  const max = Math.max(...safeData);
  const range = max - min || 1;
  const points = safeData.map((value, index) => `${(index / (safeData.length - 1)) * 100},${26 - ((value - min) / range) * 21}`).join(" ");
  return <svg aria-hidden="true" className="sparkline" viewBox="0 0 100 28" preserveAspectRatio="none"><polyline fill="none" points={points} stroke={color} strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.3" vectorEffect="non-scaling-stroke" /></svg>;
}

export function Progress({ value, tone = "purple" }: { value: number; tone?: string }) {
  return <div className={`progress-track progress-${tone}`}><span style={{ width: `${Math.min(100, Math.max(0, value))}%` }} /></div>;
}
