import { Icon, type IconName } from "./icons";
import { Progress, Sparkline } from "./sparkline";

const COLORS: Record<string, string> = { blue: "#6c63e9", green: "#1c9a72", orange: "#df8a42", slate: "#708093" };

export function MetricCard({ icon, label, value, detail, series, tone, progress }: { icon: IconName; label: string; value: string; detail: string; series: number[]; tone: string; progress?: number }) {
  return <article className="metric-card">
    <div className="metric-card-top"><div className={`metric-icon metric-icon-${tone}`}><Icon name={icon} size={17} /></div><span className="metric-label">{label}</span><span className="metric-hint">24 h</span></div>
    <div className="metric-value-row"><strong>{value}</strong><div className="metric-spark"><Sparkline color={COLORS[tone] ?? COLORS.slate} data={series} /></div></div>
    {progress !== undefined ? <Progress tone={tone} value={progress} /> : null}
    <div className="metric-detail">{detail}</div>
  </article>;
}
