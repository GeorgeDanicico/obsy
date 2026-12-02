"use client";

import { useState } from "react";
import { Icon } from "@/app/components/icons";
import { write } from "./api";

type TestBody = { results: { notifier: string; ok: boolean; error?: string }[]; telegram: { configured: boolean; enabled: boolean } };

/** "Send test notification": shows what each notifier answered; "ok" while Telegram is off or unset is explained. */
export function TestNotification({ onDone, perNotifier }: { onDone?: () => void; perNotifier?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  async function send() {
    setBusy(true);
    setMessage(null);
    const result = await write<TestBody>("/api/alerts/test", "POST", "alerts-test");
    setBusy(false);
    onDone?.();
    if (!result.ok) return setMessage({ tone: "error", text: result.error });
    const { results, telegram } = result.data;
    if (perNotifier) {
      const text = results.map((r) => `${r.notifier}: ${r.ok ? "ok" : r.error ?? "failed"}`).join(" · ");
      return setMessage({ tone: results.every((r) => r.ok) ? "ok" : "error", text });
    }
    const failed = results.filter((r) => !r.ok);
    if (failed.length) return setMessage({ tone: "error", text: failed.map((r) => `${r.notifier}: ${r.error ?? "failed"}`).join(" · ") });
    if (!telegram.configured) return setMessage({ tone: "error", text: "Telegram is not configured, so nothing was sent to your phone (the test only reached the Obsy log)." });
    if (!telegram.enabled) return setMessage({ tone: "error", text: "Telegram notifications are switched off in alerts.json, so nothing was sent." });
    setMessage({ tone: "ok", text: `Sent to ${results.map((r) => r.notifier).join(", ")}. Check your phone.` });
  }

  return <div className="al-test">
    <button className={`outline-button${busy ? " spinning" : ""}`} disabled={busy} onClick={() => void send()} type="button"><Icon name="refresh" size={15} />{busy ? "Sending…" : "Send test notification"}</button>
    {message ? <div className={message.tone === "ok" ? "restart-message text-green" : "detail-error"}><Icon name={message.tone === "ok" ? "check" : "alert"} size={15} />{message.text}</div> : null}
  </div>;
}
