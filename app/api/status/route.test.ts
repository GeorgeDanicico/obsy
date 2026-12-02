import { afterEach, describe, expect, it, vi } from "vitest";
import { createCollector, type Collector } from "@/lib/collector/collector";
import { fakeDocker, fakeHost, testConfig } from "@/lib/collector/testing";
import { closeStore, getStore } from "@/lib/store/store";
import { GET } from "./route";

const config = vi.hoisted(() => ({ get: async (): Promise<unknown> => undefined }));
vi.mock("@/lib/config/services", async (importOriginal) => {
  const { testConfig } = await import("@/lib/collector/testing");
  config.get = async () => testConfig;
  return { ...(await importOriginal<typeof import("@/lib/config/services")>()), getServicesConfig: () => config.get() };
});

const globalForCollector = globalThis as typeof globalThis & { __obsyCollector?: Collector };

function install(overrides: Parameters<typeof createCollector>[0] = {}) {
  const docker = fakeDocker({ "expense-tracker-web": { running: true }, "expense-tracker-worker": { running: true }, "obsy-obsy-1": { running: true } });
  globalForCollector.__obsyCollector = createCollector({
    runDocker: docker.run,
    host: fakeHost().host,
    getConfig: async () => testConfig,
    ensureConfig: async () => ({ created: false }),
    configStatus: () => ({ path: "services.json", loadedAt: null }),
    openStore: () => getStore(":memory:"),
    readLogMetrics: async () => [],
    hostname: "vps",
    log: () => {},
    ...overrides,
  });
  return docker;
}

afterEach(() => {
  globalForCollector.__obsyCollector?.stop();
  delete globalForCollector.__obsyCollector;
  closeStore();
});

describe("GET /api/status", () => {
  it("collects one snapshot if needed, then serves the cache", async () => {
    const docker = install();
    const response = await GET(new Request("http://obsy.test/api/status"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body.overall).toBe("operational");
    expect(body.hostname).toBe("vps");
    expect(body.services.map((s: { id: string; status: string }) => [s.id, s.status])).toEqual([["expense-tracker", "up"], ["obsy", "up"]]);
    expect(body.collector.store.open).toBe(true);
    expect(Object.keys(body).sort()).toEqual(["collector", "counts", "dockerAvailable", "generatedAt", "host", "hostname", "incidents", "overall", "services"]);
    const inspects = docker.calls.filter((a) => a[0] === "inspect").length;
    await GET(new Request("http://obsy.test/api/status"));
    expect(docker.calls.filter((a) => a[0] === "inspect").length).toBe(inspects);
  });

  it("answers 503 when nothing can be built", async () => {
    install();
    config.get = async () => { throw new Error("broken"); };
    const response = await GET(new Request("http://obsy.test/api/status"));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Status is temporarily unavailable" });
  });
});
