// Writes notifications to the server log. The only notifier until Telegram (T12) lands.

import type { AlertNotification, Notifier } from "../types";

const KIND_LABEL = { firing: "FIRING", resolved: "RESOLVED", reminder: "REMINDER" } as const;

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} min`;
}

export function formatNotificationLine(notification: AlertNotification): string {
  const parts = [
    `${notification.test ? "TEST " : ""}${KIND_LABEL[notification.kind]}`,
    notification.severity,
    `${notification.ruleId}@${notification.target}`,
    notification.message,
  ];
  if (notification.kind !== "firing") parts.push(`${notification.kind === "resolved" ? "lasted" : "firing for"} ${formatDuration(notification.durationMs)}`);
  parts.push(`event ${notification.eventId}`, notification.link);
  return parts.join(" · ");
}

export class LogNotifier implements Notifier {
  readonly name = "log";
  constructor(private readonly write: (line: string) => void = (line) => console.log(line)) {}

  async deliver(batch: readonly AlertNotification[]): Promise<void> {
    this.write(`[obsy] alert batch (${batch.length})`);
    for (const notification of batch) this.write(`[obsy]   ${formatNotificationLine(notification)}`);
  }
}
