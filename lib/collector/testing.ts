// Test helpers for the collector: fake Docker, a fake host sampler, a services config. Not imported by the app.
import { vi } from "vitest";
import type { ServicesConfig } from "../config/types";
import type { DockerRunner } from "./docker";
import type { HostSampler } from "./host";
import type { SystemMetrics } from "./snapshot";

export const testConfig: ServicesConfig = {
  version: 2,
  services: [
    {
      id: "expense-tracker",
      name: "Expense Tracker",
      accent: "violet",
      port: 3000,
      containers: [
        { name: "expense-tracker-web", role: "web" },
        { name: "expense-tracker-worker", role: "worker" },
      ],
      checks: [{ id: "home", type: "http", url: "http://localhost:3000/" }],
    },
    { id: "obsy", name: "Obsy", containers: [{ name: "obsy-obsy-1", role: "web" }] },
  ],
};

export type FakeContainer = { running: boolean; health?: string; restarts?: number; cpu?: string; mem?: string };

/** A `docker` CLI for `version`, `inspect --format` and `stats`; containers missing from the map don't exist. */
export function fakeDocker(containers: Record<string, FakeContainer>, options: { down?: boolean } = {}) {
  const calls: string[][] = [];
  const run: DockerRunner = async (args) => {
    calls.push(args);
    if (options.down) throw Object.assign(new Error("Cannot connect to the Docker daemon"), { stdout: "", stderr: "Cannot connect to the Docker daemon" });
    if (args[0] === "version") return { stdout: "27.0.0\n", stderr: "" };
    const names = args.slice(args.indexOf("--") + 1);
    if (args[0] === "inspect") {
      const found = names.filter((name) => containers[name]);
      const stdout = found
        .map((name) => {
          const c = containers[name];
          return JSON.stringify({
            Name: `/${name}`,
            State: { Running: c.running, StartedAt: "2026-11-27T11:00:00Z", ...(c.health ? { Health: { Status: c.health } } : {}) },
            RestartCount: c.restarts ?? 0,
            Config: { Image: `${name}:latest` },
          });
        })
        .join("\n");
      if (found.length < names.length) {
        throw Object.assign(new Error("exit 1"), { stdout, stderr: `Error response from daemon: No such container: ${names.find((name) => !containers[name])}` });
      }
      return { stdout, stderr: "" };
    }
    if (args[0] === "stats") {
      const stdout = names
        .map((name) => JSON.stringify({ Name: name, CPUPerc: containers[name]?.cpu ?? "1.50%", MemUsage: containers[name]?.mem ?? "100MiB / 1GiB", MemPerc: "9.77%", NetIO: "1kB / 2kB", BlockIO: "0B / 0B" }))
        .join("\n");
      return { stdout, stderr: "" };
    }
    throw new Error(`unexpected docker ${args.join(" ")}`);
  };
  return { run, calls };
}

export function system(overrides: Partial<SystemMetrics> = {}): SystemMetrics {
  return {
    cpuPercent: 10,
    cpuCores: 4,
    loadAverage: 0.5,
    memoryUsedBytes: 1000,
    memoryTotalBytes: 4000,
    memoryPercent: 25,
    networkRxBytesPerSecond: 100,
    networkTxBytesPerSecond: 50,
    diskUsedBytes: 10,
    diskTotalBytes: 100,
    diskPercent: 10,
    ...overrides,
  };
}

export function fakeHost(read: () => SystemMetrics = () => system()) {
  const processes = vi.fn(async () => [{ pid: 1, name: "node", command: "node server.js", cpuPercent: 1, memoryBytes: 1, memoryPercent: 0 }]);
  const host: HostSampler = { read: () => ({ system: read(), rated: true }), processes };
  return { host, processes };
}
