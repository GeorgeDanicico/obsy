// What the Settings page shows about AI integrations. Booleans and the webhook origin only: never a secret value.

import type { WebhookStatus } from "./notify/webhook";

export type IntegrationsStatus = {
  webhook: WebhookStatus;
  tokens: { OBSY_API_TOKEN: boolean; OBSY_AI_TOKEN: boolean; OBSY_WEBHOOK_SECRET: boolean };
};

export const SECRETS_ENV_LINES = [
  "OBSY_API_TOKEN=<openssl rand -hex 32>",
  "OBSY_AI_TOKEN=<openssl rand -hex 32>",
  "OBSY_WEBHOOK_SECRET=<openssl rand -hex 32>",
] as const;

const isSet = (value: string | undefined) => !!value?.trim();

export function integrationsStatus(webhook: WebhookStatus, env: Record<string, string | undefined> = process.env): IntegrationsStatus {
  return {
    webhook,
    tokens: { OBSY_API_TOKEN: isSet(env.OBSY_API_TOKEN), OBSY_AI_TOKEN: isSet(env.OBSY_AI_TOKEN), OBSY_WEBHOOK_SECRET: isSet(env.OBSY_WEBHOOK_SECRET) },
  };
}
