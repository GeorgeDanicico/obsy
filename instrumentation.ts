// Runs once when the Next.js server starts. Starts the background collector (lib/collector) and the alert
// engine (lib/alerts) in the Node.js runtime only; the dynamic imports keep Node-only code (node:sqlite,
// child_process) out of any edge bundle.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // `next build` also loads this file; collecting there would migrate configs and touch Docker at build time.
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const [{ startCollector, getCollector }, { startAlertEngine }] = await Promise.all([import("./lib/collector/collector"), import("./lib/alerts/runtime")]);
  // Subscribed before the collector starts, so the alert engine sees the first cycle too.
  startAlertEngine(getCollector());
  // Not awaited: register() must finish before the server accepts requests, and the first snapshot can take seconds.
  startCollector();
}
