export function ChartPanel({ title, sub, children }: { title: string; sub?: string; children: React.ReactNode }) {
  return <section className="panel chart-panel"><div className="panel-heading"><div><h2>{title}</h2>{sub ? <p>{sub}</p> : null}</div></div>{children}</section>;
}
