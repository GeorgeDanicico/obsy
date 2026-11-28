"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { Icon } from "@/app/components/icons";
import { Loading } from "@/app/components/loading";
import { usePolling } from "@/app/components/use-polling";
import type { DiscoveryCandidate } from "@/lib/docker-discovery";
import type { Service, ServicesConfig } from "@/lib/config/types";
import { writeJson } from "../api";
import { emptyForm, fromService, type FormValues } from "../form-model";
import { ServiceForm } from "../service-form";

type Discovery = { candidates: DiscoveryCandidate[]; error?: string };
type ServicesBody = { config: ServicesConfig; version: string };

function portsText(c: DiscoveryCandidate) {
  if (!c.ports.length) return "no ports";
  return c.ports.map((p) => (p.host !== undefined ? `${p.host}→${p.container}` : `${p.container}`)).join(", ");
}

export function NewService() {
  const router = useRouter();
  const discovery = usePolling<Discovery>("/api/services/discover", 0);
  const current = usePolling<ServicesBody>("/api/services", 0);
  const [start, setStart] = useState<{ values: FormValues; label: string } | null>(null);
  const takenIds = useMemo(() => (current.data?.config.services ?? []).map((s) => s.id), [current.data]);
  const known = useMemo(() => (discovery.data?.candidates ?? []).map((c) => c.container), [discovery.data]);

  const begin = (values: FormValues, label: string) => setStart({ values, label });

  if (start) return <>
    <div className="page-heading"><div><p className="eyebrow"><Link href="/services">Services</Link></p><h1>Add service</h1><p className="subheading">Step 2 of 2 · {start.label}</p></div>
      <div className="heading-actions"><button className="outline-button" onClick={() => setStart(null)} type="button">Back to step 1</button></div></div>
    <ServiceForm cancelHref="/services" initial={start.values} known={known} mode="create" takenIds={takenIds}
      save={async (service: Service) => {
        const result = await writeJson<{ service: Service }>("POST", "/api/services", { service }, current.data?.version ?? null);
        if (result.kind === "ok") router.push(`/services/${encodeURIComponent(result.body.service.id)}`);
        return result;
      }}
      onReload={() => { current.reload(); setStart(null); }} />
  </>;

  const loading = (!discovery.data && !discovery.error) || !current.data && !current.error;
  const candidates = discovery.data?.candidates ?? [];
  return <>
    <div className="page-heading"><div><p className="eyebrow"><Link href="/services">Services</Link></p><h1>Add service</h1><p className="subheading">Step 1 of 2 · Pick a running container to start from, or build the service by hand.</p></div></div>
    <section className="panel"><div className="panel-heading"><div><h2>Discovered containers</h2><p>Running containers that Obsy does not monitor yet.</p></div>
      <div className="heading-actions"><button className="outline-button" onClick={() => discovery.reload()} type="button"><Icon name="refresh" size={14} />Refresh</button><button className="outline-button" onClick={() => begin(emptyForm(), "from scratch")} type="button">Start from scratch</button></div></div>
      {discovery.data?.error ? <div className="error-banner"><Icon name="alert" size={16} />{discovery.data.error}</div> : null}
      {discovery.error && !discovery.data ? <div className="error-banner"><Icon name="alert" size={16} />{discovery.error}</div> : null}
      {loading ? <Loading text="Looking for containers…" /> : candidates.length ? <div className="sf-cards">{candidates.map((c) => <div className="sf-card disc" key={c.container}>
        <div className="sf-card-head"><strong>{c.container}</strong>{c.hasHealthcheck ? <span className="sf-badge ok">healthcheck</span> : <span className="sf-badge">no healthcheck</span>}</div>
        <dl className="disc-meta"><div><dt>Image</dt><dd title={c.image}>{c.image || "—"}</dd></div>
          <div><dt>Compose</dt><dd>{c.composeProject ? `${c.composeProject}${c.composeService ? ` / ${c.composeService}` : ""}` : "—"}</dd></div>
          <div><dt>Ports</dt><dd>{portsText(c)}</dd></div></dl>
        <button className="primary-button" onClick={() => begin(fromService(c.suggested, { idEdited: false }), `from ${c.container}`)} type="button">Use this</button>
        {c.hint ? <small className="sf-hint">{c.hint}</small> : null}
        {c.suggested.containers && c.suggested.containers.length > 1 ? <small className="sf-hint">Adds the whole compose project ({c.suggested.containers.length} containers); remove any you do not want.</small> : null}
      </div>)}</div>
        : !discovery.data?.error ? <div className="notice"><div className="notice-icon"><Icon name="box" size={18} /></div><div><strong>No unmonitored containers found</strong><p>Every running container is already in a service. You can still start from scratch.</p></div></div> : null}
    </section>
  </>;
}

