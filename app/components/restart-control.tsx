"use client";

import { useState } from "react";
import type { AppMetrics } from "@/lib/collector/snapshot";
import { Icon } from "./icons";

type Phase = "idle" | "confirm" | "restarting";

export function RestartControl({ app, enabled, onRestarted }: { app: AppMetrics; enabled: boolean; onRestarted: () => void }) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const unavailable = !enabled ? "Restarts are disabled on this server" : app.status === "unknown" ? app.error ?? "Container is unavailable" : "";

  async function restart() {
    setPhase("restarting");
    setMessage(null);
    try {
      const response = await fetch(`/api/apps/${encodeURIComponent(app.id)}/restart`, { method: "POST", headers: { "x-obsy-action": "restart" }, cache: "no-store" });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(body.error ?? "Restart failed");
      setMessage({ tone: "ok", text: `${app.container} restarted` });
      onRestarted();
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Restart failed" });
    } finally {
      setPhase("idle");
    }
  }

  return <div className="restart-control restart-inline">
    {phase === "confirm"
      ? <div className="restart-confirm"><span>Restart <strong>{app.container}</strong>? It will be briefly unavailable.</span><div><button className="outline-button" onClick={() => setPhase("idle")} type="button">Cancel</button><button className="danger-button" onClick={() => void restart()} type="button">Restart</button></div></div>
      : <button className={`outline-button restart-button ${phase === "restarting" ? "spinning" : ""}`} disabled={Boolean(unavailable) || phase === "restarting"} onClick={() => setPhase("confirm")} title={unavailable || undefined} type="button"><Icon name="refresh" size={15} />{phase === "restarting" ? "Restarting…" : "Restart"}</button>}
    {message ? <div className={message.tone === "ok" ? "restart-message text-green" : "detail-error"}><Icon name={message.tone === "ok" ? "check" : "alert"} size={15} />{message.text}</div> : null}
  </div>;
}
