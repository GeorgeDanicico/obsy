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

function install(withStore = true) {
  globalForCollector.__obsyCollector = createCollector({
    runDocker: fakeDocker({ "obsy-obsy-1": { running: true } }).run,
    host: fakeHost().host,
    probe: async () => true,
    getConfig: async () => testConfig,
    ensureConfig: async () => ({ created: false }),
    configStatus: () => ({ path: "services.json", loadedAt: null }),
    openStore: () => {
      if (!withStore) throw new Error("no store");
      return getStore(":memory:");
    },
    readLogMetrics: async () => [],
    log: () => {},
  });
  // The route starts the collector, which opens the store.
}

afterEach(() => {
  globalForCollector.__obsyCollector?.stop();
  delete globalForCollector.__obsyCollector;
  closeStore();
});

const call = (qs: string) => GET(new Request(`http://localhost/api/history?${qs}`));

describe("GET /api/history", () => {
  it("returns a series for valid params", async () => {
    install();
    const response = await call("scope=service&id=expense-tracker&range=1h");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body).toMatchObject({ scope: "service", id: "expense-tracker" });
    expect(body.to - body.from).toBe(3_600_000);
    expect(Object.keys(body.series).sort()).toEqual(["containers", "logMetrics"]);
  });

  it("answers 400 with a message for bad params", async () => {
    install();
    for (const qs of ["", "scope=host&range=9d", "scope=container&id=x'%3B--&range=1h", "scope=check&id=obsy&range=1h"]) {
      const response = await call(qs);
      expect(response.status, qs).toBe(400);
      expect(typeof (await response.json()).error).toBe("string");
    }
  });

  it("answers 404 for unknown ids and 503 without a store", async () => {
    install();
    expect((await call("scope=service&id=nope&range=1h")).status).toBe(404);
    globalForCollector.__obsyCollector?.stop();
    closeStore();
    install(false);
    expect((await call("scope=host&range=1h")).status).toBe(503);
  });
});
