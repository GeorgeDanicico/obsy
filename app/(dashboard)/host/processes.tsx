"use client";

import { useMemo, useState } from "react";
import { Icon } from "@/app/components/icons";
import { formatBytes, formatPercent } from "@/app/components/format";
import { Progress } from "@/app/components/sparkline";
import type { ProcessMetrics } from "@/lib/collector/snapshot";

type ProcessSort = "cpu" | "memory";

function ProcessRow({ process, maxCpu, maxMemory }: { process: ProcessMetrics; maxCpu: number; maxMemory: number }) {
  const cpuBar = maxCpu ? (process.cpuPercent / maxCpu) * 100 : 0;
  const memoryBar = maxMemory ? (process.memoryBytes / maxMemory) * 100 : 0;
  return <div className="process-row">
    <div className="process-identity" title={process.command}><strong>{process.name}</strong><span>PID {process.pid} · {process.command}</span></div>
    <div className="process-metric"><div className="process-value"><strong>{process.cpuPercent.toFixed(1)}%</strong><span>CPU</span></div><Progress tone="purple" value={cpuBar} /></div>
    <div className="process-metric"><div className="process-value"><strong>{formatBytes(process.memoryBytes)}</strong><span>{formatPercent(process.memoryPercent)} RAM</span></div><Progress tone="green" value={memoryBar} /></div>
    <span className="process-pid">{process.pid}</span>
  </div>;
}

export function Processes({ processes: all }: { processes: ProcessMetrics[] }) {
  const [sortBy, setSortBy] = useState<ProcessSort>("cpu");
  const processes = useMemo(() => [...all].sort((a, b) => sortBy === "cpu" ? b.cpuPercent - a.cpuPercent : b.memoryBytes - a.memoryBytes), [all, sortBy]);
  const maxCpu = processes.reduce((max, p) => Math.max(max, p.cpuPercent), 0);
  const maxMemory = processes.reduce((max, p) => Math.max(max, p.memoryBytes), 0);
  return <section className="panel process-panel"><div className="panel-heading process-panel-heading"><div><h2>Top processes</h2><p>Live readings, refreshed every 5 seconds</p></div><div aria-label="Sort processes" className="process-tabs" role="tablist"><button aria-selected={sortBy === "cpu"} className={sortBy === "cpu" ? "process-tab active" : "process-tab"} onClick={() => setSortBy("cpu")} role="tab" type="button">CPU usage</button><button aria-selected={sortBy === "memory"} className={sortBy === "memory" ? "process-tab active" : "process-tab"} onClick={() => setSortBy("memory")} role="tab" type="button">Memory usage</button></div></div>{processes.length ? <div className="process-table"><div className="process-table-header"><span>Process</span><span>CPU</span><span>Memory</span><span>PID</span></div>{processes.map((p) => <ProcessRow key={p.pid} maxCpu={maxCpu} maxMemory={maxMemory} process={p} />)}</div> : <div className="notice"><div className="notice-icon"><Icon name="server" size={18} /></div><div><strong>Process metrics are unavailable</strong><p>Obsy could not read the host process list. Make sure the host /proc filesystem is mounted and readable.</p></div></div>}</section>;
}
