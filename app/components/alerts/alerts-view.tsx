"use client";

import { useState } from "react";
import { Icon } from "@/app/components/icons";
import { Loading } from "@/app/components/loading";
import { usePolling } from "@/app/components/use-polling";
import { ActiveAlerts } from "./active-alerts";
import { AddRuleForm } from "./add-rule-form";
import type { AlertsBody } from "./api";
import { IncidentHistory, type HistoryFilters } from "./history";
import { RulesTable } from "./rules-table";
import { TestNotification } from "./test-button";

export function AlertsView() {
  const [filters, setFilters] = useState<HistoryFilters>({ service: "", state: "", showTests: true });
  const query = new URLSearchParams();
  if (filters.service) query.set("service", filters.service);
  if (filters.state) query.set("state", filters.state);
  if (!filters.showTests) query.set("test", "exclude");
  const { data, error, reload } = usePolling<AlertsBody>(`/api/alerts${query.size ? `?${query}` : ""}`, 15_000);

  if (!data) return error ? <div className="error-banner"><Icon name="alert" size={16} />{error}</div> : <Loading text="Loading alerts…" title="Loading alerts" />;

  return <>
    <div className="page-heading"><div><p className="eyebrow">Alerting</p><h1>Alerts</h1><p className="subheading">What is firing, the rules that watch your host and services, and what happened before.</p></div><div className="heading-actions"><TestNotification body={data} onDone={reload} /></div></div>
    {error ? <div className="error-banner"><Icon name="alert" size={16} />{error}</div> : null}
    {data.configStatus.lastError ? <div className="error-banner"><Icon name="alert" size={16} />alerts.json is invalid ({data.configStatus.lastError.message}). The last valid version is in use and edits here are paused until it is fixed.</div> : null}
    <ActiveAlerts body={data} onChanged={reload} />
    <RulesTable body={data} onChanged={reload} />
    <AddRuleForm body={data} onChanged={reload} />
    <IncidentHistory body={data} filters={filters} onFilters={setFilters} onChanged={reload} />
  </>;
}
