"use client";

import Link from "next/link";
import { Icon } from "@/app/components/icons";
import { Loading } from "@/app/components/loading";
import { StatusDot, UptimeBadge } from "@/app/components/charts";
import { usePolling } from "@/app/components/use-polling";
import { Usage } from "@/app/components/status/service-row";
import { SERVICES_HINT } from "@/app/components/status/overview-parts";
import type { StatusResponse } from "@/lib/status/types";

export default function ServicesPage() {
  const { data, error } = usePolling<StatusResponse>("/api/status", 15_000);
  if (!data) return error ? <div className="error-banner"><Icon name="alert" size={16} />{error}</div> : <Loading />;
  return <>
    <div className="page-heading"><div><p className="eyebrow">Workloads</p><h1>Services</h1><p className="subheading">Everything Obsy monitors, with its current status.</p></div><div className="heading-actions"><div className="config-hint"><Icon name="settings" size={15} />Configured in ~/.config/obsy/services.json</div></div></div>
    <section className="panel"><div className="panel-heading"><div><h2>All services</h2><p>{data.services.length} configured · {SERVICES_HINT}</p></div></div>
      {data.services.length ? <div className="svc-table">{data.services.map((s) => <Link className="svc-simple" href={`/services/${encodeURIComponent(s.id)}`} key={s.id}>
        <StatusDot pulse status={s.status} size={10} />
        <div className="svc-simple-name"><strong>{s.name}</strong><span>{s.containers.length} container{s.containers.length === 1 ? "" : "s"}{s.checks.length ? ` · ${s.checks.length} check${s.checks.length === 1 ? "" : "s"}` : ""}</span></div>
        <div className="svc-simple-uptime"><small>30 d uptime</small><UptimeBadge percent={s.uptime.d30} /></div>
        <Usage service={s} />
        <Icon name="arrow" size={16} />
      </Link>)}</div>
        : <div className="notice"><div className="notice-icon"><Icon name="settings" size={18} /></div><div><strong>No services configured yet</strong><p>{SERVICES_HINT}</p></div></div>}
    </section>
  </>;
}
