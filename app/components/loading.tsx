export function Loading({ title = "Connecting to your VPS", text = "Collecting the first snapshot…" }: { title?: string; text?: string }) {
  return <div className="loading-state"><div className="loading-mark"><span /></div><strong>{title}</strong><span>{text}</span></div>;
}
