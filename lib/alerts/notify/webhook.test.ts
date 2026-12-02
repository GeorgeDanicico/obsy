import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { validateAlertsConfig } from "../config";
import type { AlertNotification } from "../types";
import { WebhookNotifier, type WebhookNotifierOptions } from "./webhook";

const T = Date.parse("2026-11-28T12:00:00.000Z");
const URL_ = "https://hooks.example.com/obsy?token=URLSECRET";
const n = (over: Partial<AlertNotification> = {}): AlertNotification => ({
  kind: "firing", severity: "warning", ruleId: "container-memory", ruleName: "Container memory", target: "web:web-worker", targetLabel: "Web worker",
  serviceId: "web", serviceName: "Web", metric: "container.memory.percent", value: 95, threshold: 90, comparison: "above", unit: "%",
  message: "Web worker: memory is 95 %", startedAt: T - 60_000, at: T, durationMs: 60_000, eventId: "ev1", link: "/services/web", ...over,
});
const channel = (over = {}) => async () => ({ enabled: true, url: URL_, ...over });
const okFetch = () => vi.fn(async () => new Response("ok", { status: 200 })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
function make(fetchFn: typeof fetch, extra: Partial<WebhookNotifierOptions> = {}) {
  const apps = async () => [{ id: "web", serviceId: "web", container: "web-app" }, { id: "web-worker", serviceId: "web", container: "web-worker" }];
  return new WebhookNotifier({ fetch: fetchFn, env: { OBSY_WEBHOOK_SECRET: "s3cret" }, hostname: "vps", now: () => T, channel: channel(), log: () => {}, apps, ...extra });
}
const call = (f: ReturnType<typeof vi.fn>, i = 0) => {
  const init = f.mock.calls[i][1] as RequestInit;
  return { url: f.mock.calls[i][0] as string, headers: init.headers as Record<string, string>, raw: init.body as string, body: JSON.parse(init.body as string) };
};

describe("WebhookNotifier", () => {
  it("posts the documented payload", async () => {
    const f = okFetch();
    await make(f).deliver([n()]);
    const { url, body } = call(f);
    expect(url).toBe(URL_);
    expect(body).toMatchObject({ version: 1, source: "obsy", host: "vps", sentAt: "2026-11-28T12:00:00.000Z" });
    expect(body.notifications).toEqual([
      {
        eventId: "ev1", kind: "firing", severity: "warning", ruleId: "container-memory", ruleName: "Container memory", target: "web:web-worker", targetLabel: "Web worker",
        serviceId: "web", message: "Web worker: memory is 95 %", value: 95, threshold: 90, unit: "%", startedAt: "2026-11-28T11:59:00.000Z", path: "/services/web",
        // The worker container's own app id, not the service's primary (web) container.
        links: { status: "/api/status", history: "/api/history?scope=container&id=web-worker&range=1h", logs: "/api/logs?container=web-worker&since=15m&level=warn" },
      },
    ]);
  });

  it("links the primary container and service-scope alerts by the service id", async () => {
    const f = okFetch();
    await make(f).deliver([n({ target: "web:web-app" }), n({ target: "web", metric: "service.error_rate", eventId: "ev2" })]);
    const [primary, service] = call(f).body.notifications;
    expect(primary.links).toMatchObject({ history: "/api/history?scope=container&id=web&range=1h", logs: "/api/logs?container=web&since=15m&level=warn" });
    expect(service.links).toMatchObject({ history: "/api/history?scope=service&id=web&range=1h", logs: "/api/logs?container=web&since=15m&level=warn" });
  });

  it("adds durationMs on resolved, links host alerts without logs, flags AI events", async () => {
    const f = okFetch();
    await make(f).deliver([n({ kind: "resolved", target: "host:ai:disk", serviceId: undefined, metric: "ai", source: "ai" })]);
    const item = call(f).body.notifications[0];
    expect(item).toMatchObject({ kind: "resolved", durationMs: 60_000, source: "ai", links: { history: "/api/history?scope=host&range=1h" } });
    expect(item.links.logs).toBeUndefined();
  });

  it("signs `${timestamp}.${body}` with HMAC-SHA256 and verifies", async () => {
    const f = okFetch();
    await make(f).deliver([n()]);
    const { headers, raw } = call(f);
    expect(headers["x-obsy-timestamp"]).toBe(String(T / 1000));
    const expected = "sha256=" + createHmac("sha256", "s3cret").update(`${headers["x-obsy-timestamp"]}.${raw}`).digest("hex");
    expect(headers["x-obsy-signature"]).toBe(expected);
    expect(headers["x-obsy-signature"]).not.toBe("sha256=" + createHmac("sha256", "other").update(`${headers["x-obsy-timestamp"]}.${raw}`).digest("hex"));
  });

  it("sends unsigned without a secret and says so in status", async () => {
    const f = okFetch();
    const notifier = make(f, { env: {} });
    await notifier.deliver([n()]);
    expect(call(f).headers["x-obsy-signature"]).toBeUndefined();
    expect(notifier.status().signed).toBe(false);
  });

  it("filters by events, but always sends test notifications", async () => {
    const f = okFetch();
    const notifier = make(f, { channel: channel({ events: ["resolved"] }) });
    await notifier.deliver([n({ kind: "firing" }), n({ kind: "reminder" })]);
    expect(f).not.toHaveBeenCalled();
    await notifier.deliver([n({ kind: "firing" }), n({ kind: "resolved", eventId: "ev2" }), n({ kind: "firing", test: true, eventId: "t" })]);
    expect(call(f).body.notifications.map((x: { eventId: string }) => x.eventId)).toEqual(["ev2", "t"]);
  });

  it("is skipped when disabled or absent", async () => {
    const f = okFetch();
    await make(f, { channel: channel({ enabled: false }) }).deliver([n()]);
    await make(f, { channel: async () => null }).deliver([n()]);
    expect(f).not.toHaveBeenCalled();
  });

  it("throws on 5xx, 429 and network errors so the queue retries; never leaks the URL", async () => {
    for (const status of [500, 502, 429, 408]) {
      const notifier = make(vi.fn(async () => new Response("", { status })) as unknown as typeof fetch);
      await expect(notifier.deliver([n()])).rejects.toThrow(`HTTP ${status}`);
      expect(notifier.status().lastError?.message).toContain(String(status));
    }
    const failing = make(vi.fn(async () => { throw new Error(`connect ECONNREFUSED ${URL_}`); }) as unknown as typeof fetch);
    await expect(failing.deliver([n()])).rejects.toThrow("<url>");
    expect(JSON.stringify(failing.status())).not.toContain("URLSECRET");
  });

  it("records 4xx as lastError without throwing (no endless retries); a test notification throws", async () => {
    const log = vi.fn();
    const notifier = make(vi.fn(async () => new Response("", { status: 404 })) as unknown as typeof fetch, { log });
    await expect(notifier.deliver([n()])).resolves.toBeUndefined();
    expect(notifier.status().lastError?.message).toBe("Webhook receiver answered HTTP 404");
    expect(log).toHaveBeenCalled();
    await expect(notifier.deliver([n({ test: true })])).rejects.toThrow("404");
  });

  it("status reports configuration without the secret or the URL path", async () => {
    const f = okFetch();
    const notifier = make(f);
    await notifier.deliver([n()]);
    const status = notifier.status();
    expect(status).toMatchObject({ configured: true, enabled: true, urlHost: "https://hooks.example.com", signed: true, events: ["firing", "resolved"], lastError: null });
    expect(status.lastSentAt).toBe("2026-11-28T12:00:00.000Z");
    const text = JSON.stringify(status);
    expect(text).not.toContain("s3cret");
    expect(text).not.toContain("URLSECRET");
  });

  it("aborts after timeoutMs", async () => {
    const hang = vi.fn((_u: string, init: RequestInit) => new Promise((_r, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;
    await expect(make(hang, { channel: channel({ timeoutMs: 1000 }) }).deliver([n()])).rejects.toThrow("timed out after 1 s");
  }, 5000);
});

describe("channels.webhook validation", () => {
  const base = (webhook?: unknown) => ({ version: 2, channels: { telegram: { enabled: true }, ...(webhook === undefined ? {} : { webhook }) } });
  const errors = (webhook?: unknown) => { const r = validateAlertsConfig(base(webhook)); return r.ok ? [] : r.errors; };

  it("is optional and accepts a valid channel", () => {
    expect(errors()).toEqual([]);
    expect(errors({ enabled: true, url: "http://127.0.0.1:3986/hook", events: ["firing", "resolved", "reminder"], timeoutMs: 5000 })).toEqual([]);
    expect(errors({ enabled: false, url: "https://x.test" })).toEqual([]);
  });
  it("rejects bad urls, events, timeouts and unknown keys", () => {
    expect(errors({ enabled: true, url: "ftp://x.test" })).toEqual(["channels.webhook.url: must be an http:// or https:// URL"]);
    expect(errors({ enabled: true, url: "not a url" })).toHaveLength(1);
    expect(errors({ enabled: true })).toHaveLength(1);
    expect(errors({ enabled: "yes", url: "https://x.test" })).toEqual(["channels.webhook.enabled: must be true or false"]);
    expect(errors({ enabled: true, url: "https://x.test", events: [] })[0]).toMatch(/events: must be a non-empty array/);
    expect(errors({ enabled: true, url: "https://x.test", events: ["firing", "boom"] })[0]).toMatch(/events/);
    expect(errors({ enabled: true, url: "https://x.test", timeoutMs: 10 })[0]).toMatch(/timeoutMs/);
    expect(errors({ enabled: true, url: "https://x.test", secret: "x" })[0]).toMatch(/secret: unknown key/);
  });
});
