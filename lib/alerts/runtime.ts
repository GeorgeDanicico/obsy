// The process-wide alert engine, fed by the collector's 15 s cycles. Started from instrumentation.ts.

import path from "node:path";

import { getCollector, type Collector } from "../collector/collector";
import { configDir } from "../config/dir";
import { getStore } from "../store/store";
import { getAlertsConfig, getAlertsConfigStatus, type AlertsConfig } from "./config";
import { createAlertEngine, type AlertEngine, type EngineStatus } from "./engine";
import { LogNotifier } from "./notify/log";
import { TelegramNotifier } from "./notify/telegram";
import { TelegramUpdatePoller } from "./notify/telegram-updates";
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
  /** Receives Telegram ack button taps (getUpdates long polling); runs only between start() and stop(). */
  poller: TelegramUpdatePoller;
  status(): EngineStatus & { started: boolean; config: ReturnType<typeof getAlertsConfigStatus> };
};

const globalForAlerts = globalThis as typeof globalThis & { __obsyAlertEngine?: AlertRuntime };

function createRuntime(): AlertRuntime {
  // Resolved per call: the notifier exists before obsy.db may open (or while it can't). Errors are logged by the notifier.
  const openDb = () => getStore(path.join(configDir(), "obsy.db"));
  const telegram = new TelegramNotifier({
    messages: {
      link: (chatId, messageId, eventIds, sentAt) => openDb().linkTelegramMessage({ chatId, messageId, eventIds, sentAt }),
      forEvent: (eventId) => openDb().telegramMessagesForEvent(eventId),
      saveText: (chatId, messageId, message, sentAt) => openDb().saveTelegramMessageText({ chatId, messageId, sentAt, ...message }),
      text: (chatId, messageId) => openDb().telegramMessageText(chatId, messageId),
    },
  });
  const webhook = new WebhookNotifier();
  const queue = createNotificationQueue({ notifiers: [new LogNotifier(), telegram, webhook] });
  const engine = createAlertEngine({ queue, openStore: openDb });
  const poller = new TelegramUpdatePoller({ telegram, ack: (eventId, ack) => engine.ack(eventId, ack), store: openDb });
  telegram.setUpdatesStatus(() => poller.status());
  let unsubscribe: (() => void) | null = null;
  let unsubscribeAck: (() => void) | null = null;
  let lastConfig: AlertsConfig | null = null;

  return {
    ...engine,
    telegram,
    webhook,
    poller,
    start(collector = getCollector()) {
      if (unsubscribe) return;
      engine.load();
      // A web ack edits the Telegram messages of that alert too (the poller already edited Telegram acks).
      unsubscribeAck = engine.onAck((event) => void poller.syncAck(event));
      poller.start();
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
      unsubscribeAck?.();
      unsubscribeAck = null;
      void poller.stop();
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
