import { afterEach, describe, expect, it, vi } from "vitest";
import { createCollector, type Collector } from "@/lib/collector/collector";
import { fakeDocker, fakeHost, testConfig } from "@/lib/collector/testing";
import { GET } from "./route";

const globalForCollector = globalThis as typeof globalThis & { __obsyCollector?: Collector };

function install(overrides: Parameters<typeof createCollector>[0] = {}) {
  const docker = fakeDocker({ "expense-tracker-web": { running: true }, "expense-tracker-worker": { running: true }, "obsy-obsy-1": { running: true } });
  const collector = createCollector({
    runDocker: docker.run,
    host: fakeHost().host,
    getConfig: async () => testConfig,
    ensureConfig: async () => ({ created: false }),
    configStatus: () => ({ path: "services.json", loadedAt: null }),
    openStore: () => {
      throw new Error("no store in this test");
    },
    readLogMetrics: async () => [],
    hostname: "vps",
    log: () => {},
    ...overrides,
  });
  globalForCollector.__obsyCollector = collector;
  return { collector, docker };
}

afterEach(() => {
  globalForCollector.__obsyCollector?.stop();
  delete globalForCollector.__obsyCollector;
});

describe("GET /api/metrics", () => {
  it("collects a snapshot when there is none yet and returns the DashboardMetrics shape", async () => {
    const { collector, docker } = install();
    const response = await GET(new Request("http://obsy.test/api/metrics"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json();
    expect(Object.keys(body).sort()).toEqual(["apps", "dockerAvailable", "generatedAt", "hostname", "processes", "restartEnabled", "system"]);
    expect(body.apps.map((app: { id: string; status: string }) => [app.id, app.status])).toEqual([
      ["expense-tracker", "live"],
      ["expense-tracker-worker", "live"],
      ["obsy", "live"],
    ]);
    // The UI is now open, so processes were collected.
    expect(body.processes).toHaveLength(1);
    // The route also started the background schedule.
    expect(collector.status().started).toBe(true);

    // A second request is served from the snapshot.
    const inspects = docker.calls.filter((args) => args[0] === "inspect").length;
    await GET(new Request("http://obsy.test/api/metrics"));
    expect(docker.calls.filter((args) => args[0] === "inspect").length).toBe(inspects);
  });

  it("answers 503 when no snapshot could be collected", async () => {
    install({ getConfig: vi.fn(async () => { throw new Error("broken"); }) });
    const response = await GET(new Request("http://obsy.test/api/metrics"));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Metrics are temporarily unavailable" });
  });
});
