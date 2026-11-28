"use client";

import Link from "next/link";
import { useState } from "react";
import { Icon } from "@/app/components/icons";
import { Loading } from "@/app/components/loading";
import { StatusDot, UptimeBadge } from "@/app/components/charts";
import { usePolling } from "@/app/components/use-polling";
import { Usage } from "@/app/components/status/service-row";
import type { ConfigFileStatus } from "@/lib/config";
import type { ServicesConfig } from "@/lib/config/types";
import type { StatusResponse } from "@/lib/status/types";
import { writeJson, CONFLICT_MESSAGE } from "./api";

type ServicesBody = { config: ServicesConfig; status: ConfigFileStatus; version: string };

export default function ServicesPage() {
  const status = usePolling<StatusResponse>("/api/status", 15_000);
  const current = usePolling<ServicesBody>("/api/services", 30_000);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  if (!current.data) return current.error ? <div className="error-banner"><Icon name="alert" size={16} />{current.error}</div> : <Loading />;
  const { config, version } = current.data;
  const lastError = current.data.status.lastError;
  const reports = new Map((status.data?.services ?? []).map((s) => [s.id, s]));

  async function run(action: () => ReturnType<typeof writeJson>) {
    setBusy(true);
    setMessage(null);
    const result = await action();
    setBusy(false);
    setConfirming(null);
    if (result.kind === "conflict") setMessage(`${CONFLICT_MESSAGE} The list was reloaded; try again.`);
    else if (result.kind === "invalid") setMessage(result.errors.join(" · "));
    else if (result.kind === "error") setMessage(result.message);
    current.reload();
    status.reload();
  }

  const move = (index: number, delta: -1 | 1) => {
    const ids = config.services.map((s) => s.id);
    [ids[index], ids[index + delta]] = [ids[index + delta], ids[index]];
    void run(() => writeJson("POST", "/api/services/reorder", { ids }, version));
  };
  const remove = (id: string) => void run(() => writeJson("DELETE", `/api/services/${encodeURIComponent(id)}`, undefined, version));

  return <>
    <div className="page-heading"><div><p className="eyebrow">Workloads</p><h1>Services</h1><p className="subheading">Everything Obsy monitors, with its current status.</p></div>
      <div className="heading-actions"><Link className="primary-button" href="/services/new"><Icon name="box" size={15} />Add service</Link></div></div>
    {lastError ? <div className="error-banner sf-config-error" role="alert"><Icon name="alert" size={16} /><div><strong>services.json has a problem</strong><p>{lastError.message}</p><p>Obsy keeps using the last valid version.</p></div></div> : null}
    {message ? <div className="error-banner" role="alert"><Icon name="alert" size={16} />{message}</div> : null}
    <section className="panel"><div className="panel-heading"><div><h2>All services</h2><p>{config.services.length} configured · order here is the order on the Overview</p></div></div>
      {config.services.length ? <div className="svc-table">{config.services.map((service, index) => {
        const s = reports.get(service.id);
        const containers = service.containers?.length ?? 0;
        const checks = service.checks?.length ?? 0;
        if (confirming === service.id) return <div className="svc-manage sf-confirm" key={service.id}>
          <span>Delete <strong>{service.name}</strong>? It stops being monitored; its history is kept.</span>
          <div><button className="outline-button" disabled={busy} onClick={() => setConfirming(null)} type="button">Cancel</button><button className="danger-button" disabled={busy} onClick={() => remove(service.id)} type="button">{busy ? "Deleting…" : "Delete"}</button></div>
        </div>;
        return <div className="svc-manage" key={service.id}>
          <Link className="svc-simple" href={`/services/${encodeURIComponent(service.id)}`}>
            <StatusDot pulse status={s?.status ?? "unknown"} size={10} />
            <div className="svc-simple-name"><strong>{service.name}</strong><span>{containers} container{containers === 1 ? "" : "s"}{checks ? ` · ${checks} check${checks === 1 ? "" : "s"}` : ""}</span></div>
            <div className="svc-simple-uptime"><small>30 d uptime</small>{s ? <UptimeBadge percent={s.uptime.d30} /> : <span className="text-muted">—</span>}</div>
            {s ? <Usage service={s} /> : <span />}
          </Link>
          <div className="svc-actions">
            <button aria-label={`Move ${service.name} up`} className="outline-button icon-only" disabled={busy || index === 0} onClick={() => move(index, -1)} title="Move up" type="button"><span className="flip"><Icon name="arrow" size={14} /></span></button>
            <button aria-label={`Move ${service.name} down`} className="outline-button icon-only" disabled={busy || index === config.services.length - 1} onClick={() => move(index, 1)} title="Move down" type="button"><span className="down"><Icon name="arrow" size={14} /></span></button>
            <Link className="outline-button" href={`/services/${encodeURIComponent(service.id)}/edit`}>Edit</Link>
            <button className="outline-button del" disabled={busy} onClick={() => setConfirming(service.id)} type="button">Delete</button>
          </div>
        </div>;
      })}</div>
        : <div className="notice"><div className="notice-icon"><Icon name="settings" size={18} /></div><div><strong>No services configured yet</strong><p>Add one from a running container, or build it by hand.</p><p><Link href="/services/new">Add service</Link></p></div></div>}
    </section>
  </>;
}
