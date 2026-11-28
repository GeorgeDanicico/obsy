"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo } from "react";
import { Icon } from "@/app/components/icons";
import { Loading } from "@/app/components/loading";
import { usePolling } from "@/app/components/use-polling";
import type { DiscoveryCandidate } from "@/lib/docker-discovery";
import type { Service, ServicesConfig } from "@/lib/config/types";
import { writeJson } from "../../api";
import { buildPatch, fromService } from "../../form-model";
import { ServiceForm } from "../../service-form";

type ServicesBody = { config: ServicesConfig; version: string };

export function ServiceEditor({ id }: { id: string }) {
  const router = useRouter();
  const current = usePolling<ServicesBody>("/api/services", 0);
  const discovery = usePolling<{ candidates: DiscoveryCandidate[] }>("/api/services/discover", 0);
  const existing = current.data?.config.services.find((s) => s.id === id);
  const version = current.data?.version ?? null;
  const initial = useMemo(() => (existing ? fromService(existing) : null), [existing]);
  const known = useMemo(() => [...(existing?.containers ?? []).map((c) => c.name), ...(discovery.data?.candidates ?? []).map((c) => c.container)], [existing, discovery.data]);
  const back = `/services/${encodeURIComponent(id)}`;

  if (!current.data) return current.error ? <div className="error-banner"><Icon name="alert" size={16} />{current.error}</div> : <Loading text="Loading service…" />;
  if (!existing || !initial) return <div className="panel not-found"><h1>Service not found</h1><p>There is no service with the id &quot;{id}&quot; in services.json.</p><Link className="outline-button" href="/services"><Icon name="arrow" size={15} />Back to services</Link></div>;

  return <>
    <div className="page-heading"><div><p className="eyebrow"><Link href="/services">Services</Link> / <Link href={back}>{existing.name}</Link></p><h1>Edit service</h1></div></div>
    <ServiceForm cancelHref={back} initial={initial} key={version} known={known} mode="edit" replaceId={id} takenIds={[]}
      onReload={() => current.reload()}
      save={async (service: Service) => {
        const result = await writeJson("PUT", `/api/services/${encodeURIComponent(id)}`, { patch: buildPatch(existing, service) }, version);
        if (result.kind === "ok") router.push(back);
        return result;
      }} />
  </>;
}
