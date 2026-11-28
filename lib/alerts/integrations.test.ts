import { describe, expect, it } from "vitest";

import { integrationsStatus, SECRETS_ENV_LINES } from "./integrations";
import { WebhookNotifier } from "./notify/webhook";

describe("integrationsStatus", () => {
  it("exposes booleans only, never secret values", async () => {
    const env = { OBSY_API_TOKEN: "READ-SECRET-1", OBSY_AI_TOKEN: "AI-SECRET-2", OBSY_WEBHOOK_SECRET: "HOOK-SECRET-3" };
    const webhook = new WebhookNotifier({ env, channel: async () => ({ enabled: true, url: "https://h.test/path?key=URL-SECRET-4" }) });
    const status = integrationsStatus(await webhook.refresh(), env);
    expect(status.tokens).toEqual({ OBSY_API_TOKEN: true, OBSY_AI_TOKEN: true, OBSY_WEBHOOK_SECRET: true });
    expect(status.webhook.signed).toBe(true);
    const text = JSON.stringify(status) + SECRETS_ENV_LINES.join("\n");
    for (const secret of ["READ-SECRET-1", "AI-SECRET-2", "HOOK-SECRET-3", "URL-SECRET-4"]) expect(text).not.toContain(secret);
  });
  it("reports unset tokens as false", async () => {
    const status = integrationsStatus(await new WebhookNotifier({ env: {}, channel: async () => null }).refresh(), {});
    expect(status.tokens).toEqual({ OBSY_API_TOKEN: false, OBSY_AI_TOKEN: false, OBSY_WEBHOOK_SECRET: false });
    expect(status.webhook).toMatchObject({ configured: false, signed: false });
  });
});
