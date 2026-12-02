// The process-wide alert engine, fed by the collector's 15 s cycles. Started from instrumentation.ts.

import path from "node:path";

import { getCollector, type Collector } from "../collector/collector";
import { configDir } from "../config/dir";
import { getStore } from "../store/store";
import { getAlertsConfig, getAlertsConfigStatus, type AlertsConfig } from "./config";
import { createAlertEngine, type AlertEngine, type EngineStatus } from "./engine";
import { LogNotifier } from "./notify/log";
import { TelegramNotifier } from "./notify/telegram";
import { WebhookNotifier } from "./notify/webhook";
import { createNotificationQueue } from "./queue";
import type { Notifier } from "./types";

export type AlertRuntime = Omit<AlertEngine, "status"> & {
  /** Subscribes to the collector (idempotent). */
  start(collector?: Collector): void;
  stop(): void;
  /** Replaces the notifiers (default: log + Telegram + webhook). */
  setNotifiers(notifiers: readonly Notifier[]): void;
  /** The Telegram notifier, for the Settings page (status, verify). */
  telegram: TelegramNotifier;
  /** The webhook notifier, for the Settings page. */
  webhook: WebhookNotifier;
  status(): EngineStatus & { started: boolean; config: ReturnType<typeof getAlertsConfigStatus> };
};

const globalForAlerts = globalThis as typeof globalThis & { __obsyAlertEngine?: AlertRuntime };

function createRuntime(): AlertRuntime {
  const telegram = new TelegramNotifier();
  const webhook = new WebhookNotifier();
  const queue = createNotificationQueue({ notifiers: [new LogNotifier(), telegram, webhook] });
  const engine = createAlertEngine({ queue, openStore: () => getStore(path.join(configDir(), "obsy.db")) });
  let unsubscribe: (() => void) | null = null;
  let lastConfig: AlertsConfig | null = null;

  return {
    ...engine,
    telegram,
    webhook,
    start(collector = getCollector()) {
      if (unsubscribe) return;
      engine.load();
      unsubscribe = collector.onCycle(async (event) => {
        // A cached read: one stat() of alerts.json; the last valid config while the file is invalid.
        try {
          lastConfig = await getAlertsConfig();
        } catch {
          // Keep the previous config.
        }
        if (lastConfig) engine.evaluate(event, lastConfig);
      });
    },
    stop() {
      unsubscribe?.();
      unsubscribe = null;
    },
    setNotifiers(notifiers) {
      queue.setNotifiers(notifiers);
    },
    status() {
      return { ...engine.status(), started: unsubscribe !== null, config: getAlertsConfigStatus() };
    },
  };
}

/** The process-wide alert engine (survives module reloads). Not started: see `startAlertEngine`. */
export function getAlertEngine(): AlertRuntime {
  return (globalForAlerts.__obsyAlertEngine ??= createRuntime());
}

/** Starts the engine once, subscribed to the process-wide collector. */
export function startAlertEngine(collector?: Collector): AlertRuntime {
  const runtime = getAlertEngine();
  runtime.start(collector);
  return runtime;
}
