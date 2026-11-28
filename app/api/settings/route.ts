import path from "node:path";
import pkg from "@/package.json";
import { rejectBearer, writeAccessStatus } from "@/lib/auth";
import { integrationsStatus, SECRETS_ENV_LINES } from "@/lib/alerts/integrations";
import { getAlertsConfig, getAlertsConfigStatus, resolveAlertsConfig } from "@/lib/alerts/config";
import { getAlertEngine } from "@/lib/alerts/runtime";
import { cachedVerify } from "@/lib/alerts/verify-cache";
import { getCollector } from "@/lib/collector/collector";
import { configDir } from "@/lib/config/dir";
import { getServicesConfig, getServicesConfigStatus } from "@/lib/config/services";
import { getStore } from "@/lib/store/store";
import { RETENTION } from "@/lib/store/schema";
import { json } from "../alerts/_util";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const DAY_MS = 86_400_000;

export async function GET(request: Request) {
  const access = rejectBearer(request);
  if (!access.ok) return access.response;
  // Load both files once so their status (loadedAt, lastError) is current.
  const alerts = await getAlertsConfig().catch(() => null);
  await getServicesConfig().catch(() => {});

  const telegram = getAlertEngine().telegram;
  const status = telegram.status();
  // Never more than one getMe per 10 minutes; the token is not part of any result.
  const verify = status.configured ? await cachedVerify(telegram) : null;
  const channel = alerts ? resolveAlertsConfig(alerts).channels.telegram : null;

  let storage: { path: string; sizeBytes: number; rows: Record<string, number> } | { error: string };
  try {
    storage = getStore(path.join(configDir(), "obsy.db")).dbStats();
  } catch (error) {
    storage = { error: error instanceof Error ? error.message : "The database is not available" };
  }

  const collector = getCollector().status();
  return json({
    telegram: { ...status, verify, quietHours: channel?.quietHours ?? null, repeat: channel?.repeat ?? null, notifyResolved: channel?.notifyResolved ?? true },
    access: writeAccessStatus(),
    integrations: { ...integrationsStatus(await getAlertEngine().webhook.refresh()), secretsEnvLines: SECRETS_ENV_LINES },
    config: { dir: configDir(), services: getServicesConfigStatus(), alerts: getAlertsConfigStatus() },
    storage: { ...storage, retention: { rawDays: RETENTION.rawMs / DAY_MS, hourlyDays: RETENTION.hourlyMs / DAY_MS } },
    collector: {
      started: collector.started,
      lastSnapshotAt: collector.lastSnapshotAt,
      lastHistoryWriteAt: collector.lastHistoryWriteAt,
      lastLogMetricsAt: collector.lastLogMetricsAt,
      store: collector.store,
      jobs: Object.values(collector.jobs).map((job) => ({ name: job.name, runs: job.runs, failures: job.failures, lastFinishedAt: job.lastFinishedAt, lastError: job.lastError })),
    },
    process: { rssBytes: process.memoryUsage().rss, uptimeSeconds: Math.round(process.uptime()), version: pkg.version, node: process.version },
  });
}
