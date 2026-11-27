// The "is it live?" probe for an app's health check. Deliberately minimal: one GET with the check's timeout.
// T8 (full HTTP/TCP checks with results in check_results) replaces this function.

import { checkTimeoutMs, type HttpCheck } from "../config/types";

export type ProbeFn = (check: HttpCheck) => Promise<boolean>;

export const probeHttpCheck: ProbeFn = async (check) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), checkTimeoutMs(check));
  try {
    const response = await fetch(check.url, { signal: controller.signal, cache: "no-store", redirect: "follow" });
    // Only the status matters; don't buffer the body.
    await response.body?.cancel().catch(() => {});
    const [min, max] = check.expect?.status ?? [200, 299];
    return response.status >= min && response.status <= max;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
};
