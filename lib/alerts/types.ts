// Shared types of the alert engine: severities, notifications and the notifier interface (T12 implements Telegram).

export type Severity = "info" | "warning" | "critical";
export const SEVERITIES: readonly Severity[] = ["info", "warning", "critical"];

/** `above`: the condition holds while value > threshold. `below`: while value < threshold. */
export type Comparison = "above" | "below";

export type InstanceState = "ok" | "pending" | "firing";

export type NotificationKind = "firing" | "resolved" | "reminder";

/** One message about one alert instance. A `deliver` call receives a batch of these (grouped over 10 s). */
export type AlertNotification = {
  kind: NotificationKind;
  /** Sent from the "Send test notification" button: not a real alert. */
  test?: boolean;
  severity: Severity;
  ruleId: string;
  ruleName: string;
  /** `host`, `<serviceId>` or `<serviceId>:<container|checkId>`. */
  target: string;
  /** Human label of the target: "Host (vps)", "Expense Tracker", "Expense Tracker worker", "Expense Tracker · check home". */
  targetLabel: string;
  serviceId?: string;
  serviceName?: string;
  metric: string;
  /** The latest value (at firing: the value that fired it; at resolve: the value that resolved it). */
  value: number | null;
  threshold: number;
  comparison: Comparison;
  /** "%", "ms", "s", "days", "" … */
  unit: string;
  /** One line, e.g. `Host RAM is 93.1 % (above 90 %)`. */
  message: string;
  /** When the condition first held (ms). */
  startedAt: number;
  /** When this notification was created (ms). */
  at: number;
  /** `at - startedAt`; for resolved, how long the alert lasted. */
  durationMs: number;
  /** The `alert_events` row id. */
  eventId: string;
  /** Set on events raised through `POST /api/alerts/events` by an AI agent (shown with a 🤖 prefix). */
  source?: "ai";
  /** App path to open, e.g. `/services/expense-tracker` or `/host`. Prefix it with the public URL. */
  link: string;
};

/** A notification channel. `deliver` throws (or rejects) on failure; the queue retries with backoff. */
export interface Notifier {
  readonly name: string;
  deliver(batch: readonly AlertNotification[]): Promise<void>;
}
