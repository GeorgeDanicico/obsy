// The Settings page shows whether the bot token works. getMe is called at most once per 10 minutes
// (page reloads and several viewers share the result); the token itself never leaves the notifier.

import type { TelegramNotifier } from "./notify/telegram";

export const VERIFY_TTL_MS = 10 * 60_000;
export type VerifyResult = ({ ok: true; username: string } | { ok: false; error: string }) & { checkedAt: string };

type Cache = { at: number; result: VerifyResult } | { at: number; pending: Promise<VerifyResult> } | null;
const globalForVerify = globalThis as typeof globalThis & { __obsyTelegramVerify?: Cache };

export async function cachedVerify(telegram: Pick<TelegramNotifier, "verify">, now: () => number = Date.now): Promise<VerifyResult> {
  const cache = globalForVerify.__obsyTelegramVerify ?? null;
  if (cache && now() - cache.at < VERIFY_TTL_MS) return "pending" in cache ? cache.pending : cache.result;
  const at = now();
  const pending = telegram.verify().then((result): VerifyResult => ({ ...result, checkedAt: new Date(at).toISOString() }));
  globalForVerify.__obsyTelegramVerify = { at, pending };
  const result = await pending.catch((error): VerifyResult => ({ ok: false, error: error instanceof Error ? error.message : "verify failed", checkedAt: new Date(at).toISOString() }));
  globalForVerify.__obsyTelegramVerify = { at, result };
  return result;
}

export function resetVerifyCache(): void {
  globalForVerify.__obsyTelegramVerify = null;
}
