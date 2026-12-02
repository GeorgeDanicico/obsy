// The zero-config rules (docs/plans/monitoring-v2.md, section 5), on for the host and every service.
// Expanded per service, container and check at evaluation time (see rules.ts).

import type { Check, Service, ServiceContainer } from "../config/types";
import type { MetricId, MetricScope } from "./metrics";
import type { Comparison, Severity } from "./types";

/** Which targets of a metric's scope a rule part applies to. */
export type PartFilter = {
  container?: (container: ServiceContainer, service: Service) => boolean;
  check?: (check: Check, service: Service) => boolean;
  service?: (service: Service) => boolean;
};

export type MessageInput = {
  targetLabel: string;
  value: number | null;
  threshold: number;
  unit: string;
  checkId?: string;
  /** Container targets: the container is running but Docker reports its healthcheck unhealthy. */
  unhealthy?: boolean;
};

/** One condition of a rule. Most rules have one; "Service down" has two (container up, check failing). */
export type RulePart = {
  metric: MetricId;
  comparison: Comparison;
  threshold: number;
  /** null: fire on the first evaluation where the condition holds. */
  for: string | null;
  /** Expand over these targets instead of the metric's own scope (heartbeat: per worker container). */
  scope?: MetricScope;
  filter?: PartFilter;
  message?: (input: MessageInput) => string;
};

export type DefaultRule = {
  id: string;
  name: string;
  severity: Severity;
  /** False for 0/1 conditions (service down, Docker unreachable): overrides may not set a threshold. */
  thresholdEditable: boolean;
  parts: readonly RulePart[];
};

const isWorker = (container: ServiceContainer) => container.role === "worker";
const isHttps = (check: Check) => check.type === "http" && /^https:/i.test(check.url);
const hasContainers = (service: Service) => Boolean(service.containers?.length);
const round = (value: number | null, digits = 0) => (value === null ? "?" : value.toFixed(digits));

export const DEFAULT_RULES: readonly DefaultRule[] = [
  {
    id: "service-down",
    name: "Service down",
    severity: "critical",
    thresholdEditable: false,
    parts: [
      // Stopped, missing or Docker-unhealthy for two collector cycles (15 s apart) in a row.
      {
        metric: "container.up",
        comparison: "below",
        threshold: 1,
        for: "15s",
        message: ({ targetLabel, unhealthy }) => (unhealthy ? `${targetLabel} is unhealthy (Docker healthcheck failing)` : `${targetLabel} is not running`),
      },
      // Two failed runs of the check in a row.
      {
        metric: "check.consecutive_failures",
        comparison: "above",
        threshold: 1,
        for: null,
        message: ({ targetLabel, value, checkId }) => `${targetLabel}: check "${checkId}" failed ${round(value)}× in a row`,
      },
    ],
  },
  {
    id: "slow-response",
    name: "Slow responses",
    severity: "warning",
    thresholdEditable: true,
    parts: [{ metric: "check.latency_ms", comparison: "above", threshold: 2000, for: "5m", message: ({ targetLabel, value, threshold }) => `${targetLabel} responds in ${round(value)} ms (above ${threshold} ms)` }],
  },
  {
    id: "restart-loop",
    name: "Restart loop",
    severity: "critical",
    thresholdEditable: true,
    parts: [{ metric: "container.restarts_10m", comparison: "above", threshold: 2, for: null, message: ({ targetLabel, value }) => `${targetLabel} restarted ${round(value)}× in 10 min` }],
  },
  {
    id: "container-memory",
    name: "Container memory near limit",
    severity: "warning",
    thresholdEditable: true,
    parts: [{ metric: "container.memory.percent_of_limit", comparison: "above", threshold: 90, for: "5m", message: ({ targetLabel, value, threshold }) => `${targetLabel} uses ${round(value, 1)} % of its memory limit (above ${threshold} %)` }],
  },
  {
    id: "heartbeat-lost",
    name: "Worker heartbeat lost",
    severity: "critical",
    thresholdEditable: true,
    parts: [
      {
        metric: "service.heartbeat_age_s",
        comparison: "above",
        threshold: 90,
        for: null,
        scope: "container",
        filter: { container: isWorker },
        message: ({ targetLabel, value }) => `${targetLabel}: no heartbeat for ${round(value)} s`,
      },
    ],
  },
  {
    id: "error-rate",
    name: "Error rate",
    severity: "warning",
    thresholdEditable: true,
    parts: [
      {
        metric: "service.error_rate",
        comparison: "above",
        threshold: 5,
        for: "5m",
        filter: { service: hasContainers },
        message: ({ targetLabel, value, threshold }) => `${targetLabel}: ${round(value, 1)} % of requests fail with 5xx (above ${threshold} %)`,
      },
    ],
  },
  {
    id: "tls-expiry",
    name: "TLS certificate expiring",
    severity: "warning",
    thresholdEditable: true,
    parts: [
      {
        metric: "check.tls_days_left",
        comparison: "below",
        threshold: 14,
        for: null,
        filter: { check: isHttps },
        message: ({ targetLabel, value }) => `${targetLabel}: TLS certificate expires in ${round(value)} days`,
      },
    ],
  },
  {
    id: "host-memory",
    name: "Host RAM",
    severity: "critical",
    thresholdEditable: true,
    parts: [{ metric: "host.memory.percent", comparison: "above", threshold: 90, for: "5m", message: ({ value, threshold }) => `Host RAM is ${round(value, 1)} % used (above ${threshold} %)` }],
  },
  {
    id: "host-disk",
    name: "Host disk",
    severity: "warning",
    thresholdEditable: true,
    parts: [{ metric: "host.disk.percent", comparison: "above", threshold: 85, for: null, message: ({ value, threshold }) => `Host disk is ${round(value, 1)} % full (above ${threshold} %)` }],
  },
  {
    id: "host-disk-critical",
    name: "Host disk critical",
    severity: "critical",
    thresholdEditable: true,
    parts: [{ metric: "host.disk.percent", comparison: "above", threshold: 95, for: null, message: ({ value, threshold }) => `Host disk is ${round(value, 1)} % full (above ${threshold} %)` }],
  },
  {
    id: "host-cpu",
    name: "Host CPU",
    severity: "warning",
    thresholdEditable: true,
    parts: [{ metric: "host.cpu.percent", comparison: "above", threshold: 90, for: "10m", message: ({ value, threshold }) => `Host CPU is at ${round(value, 1)} % (above ${threshold} %)` }],
  },
  {
    id: "docker-unreachable",
    name: "Docker unreachable",
    severity: "critical",
    thresholdEditable: false,
    parts: [{ metric: "docker.available", comparison: "below", threshold: 1, for: "1m", message: () => "Obsy cannot talk to Docker" }],
  },
];

export const DEFAULT_RULE_IDS: readonly string[] = DEFAULT_RULES.map((rule) => rule.id);
export const FIXED_THRESHOLD_RULE_IDS: readonly string[] = DEFAULT_RULES.filter((rule) => !rule.thresholdEditable).map((rule) => rule.id);
