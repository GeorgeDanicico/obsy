import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { DockerRunner } from "./collector/docker";
import type { ServicesConfig } from "./config/types";
import { validateServicesConfig } from "./config/validate";
import { clearDiscoveryCache, discoverCandidates, DOCKER_HEALTH_HINT } from "./docker-discovery";
import { inspectOutput, OBSY_ID, psOutput } from "./docker-discovery.fixtures";

const empty: ServicesConfig = { version: 2, services: [] };

function fakeRunner() {
  const calls: string[][] = [];
  const run: DockerRunner = async (args) => {
    calls.push(args);
    if (args[0] === "ps") return { stdout: psOutput, stderr: "" };
    if (args[0] === "inspect") return { stdout: inspectOutput, stderr: "" };
    throw new Error(`unexpected docker ${args[0]}`);
  };
  return { run, calls };
}

beforeEach(clearDiscoveryCache);
afterEach(clearDiscoveryCache);

describe("discoverCandidates", () => {
  it("parses ps + inspect into candidates with ports, healthcheck, image and compose labels", async () => {
    const { run, calls } = fakeRunner();
    // As on the VPS: Obsy in its container (host name = container id) on expense-network.
    const { candidates } = await discoverCandidates({ run, config: empty, env: {}, hostname: OBSY_ID.slice(0, 12) });
    expect(calls.map((c) => c[0])).toEqual(["ps", "inspect"]);
    const wiki = candidates.find((c) => c.container === "llm-wiki-study-1");
    expect(wiki).toMatchObject({ image: "llm-wiki-study", composeProject: "llm-wiki", composeService: "study", hasHealthcheck: true, ports: [{ container: 8000, host: 3002, hostIp: "127.0.0.1" }] });
    // 127.0.0.1:3002->8000 on its own network: unreachable from Obsy's container, so the Docker healthcheck decides.
    expect(wiki?.suggested).toEqual({ id: "llm-wiki", name: "Llm Wiki", port: 3002, containers: [{ name: "llm-wiki-study-1", role: "web" }] });
    expect(wiki?.healthSource).toBe("docker");
    expect(wiki?.hint).toBe(DOCKER_HEALTH_HINT);
    const db = candidates.find((c) => c.container === "shop-db-1");
    expect(db?.hasHealthcheck).toBe(false); // Healthcheck.Test = ["NONE"]
    expect(candidates.find((c) => c.container === "expense-tracker-web")?.hasHealthcheck).toBe(false);
  });

  it("only proposes http checks for published ports, never for ports internal to a network", async () => {
    const { candidates } = await discoverCandidates({ run: fakeRunner().run, config: empty, env: {}, hostname: "other" });
    const worker = candidates.find((c) => c.container === "expense-tracker-worker");
    expect(worker?.ports).toEqual([{ container: 3000 }]);
    expect(worker?.suggested.checks).toBeUndefined();
    // The db has only an internal port; the group's check comes from the web container's published port.
    expect(candidates.find((c) => c.container === "shop-db-1")?.ports).toEqual([{ container: 5432 }]);
  });

  it("groups a compose project into one service, titles it, marks workers, and prefers a web port", async () => {
    const { candidates } = await discoverCandidates({ run: fakeRunner().run, config: empty, env: {}, hostname: OBSY_ID.slice(0, 12) });
    const shop = candidates.filter((c) => c.composeProject === "shop");
    expect(shop.map((c) => c.container)).toEqual(["shop-web-1", "shop-queue-1", "shop-db-1"]);
    for (const c of shop) expect(c.suggested).toEqual(shop[0].suggested);
    expect(shop[0].suggested).toEqual({
      id: "shop",
      name: "Shop",
      port: 8080,
      containers: [
        { name: "shop-web-1", role: "web" },
        { name: "shop-queue-1", role: "worker" },
        { name: "shop-db-1", role: "web" },
      ],
      checks: [{ id: "http", type: "http", url: "http://host.docker.internal:8080/" }], // IPv4 and IPv6 bindings collapse into one
    });
    expect(shop[0].ports).toEqual([{ container: 80, host: 8080, hostIp: "0.0.0.0" }]);
    expect(shop[0]).toMatchObject({ healthSource: "http" });
    expect(shop[0].hint).toBeUndefined();
  });

  it("suggests the container name for a container on Obsy's network, even when its port is published on loopback only", async () => {
    const { candidates } = await discoverCandidates({ run: fakeRunner().run, config: empty, env: { OBSY_CONTAINER_NAME: "obsy-obsy-1" }, hostname: "x" });
    const web = candidates.find((c) => c.container === "expense-tracker-web");
    expect(web?.suggested.checks).toEqual([{ id: "http", type: "http", url: "http://expense-tracker-web:3000/" }]);
    expect(web).toMatchObject({ healthSource: "http" });
    // No healthcheck, no published port: nothing to hint at.
    const worker = candidates.find((c) => c.container === "expense-tracker-worker");
    expect(worker).toMatchObject({ healthSource: "none" });
    expect(worker?.hint).toBeUndefined();
  });

  it("uses 127.0.0.1 when Obsy runs on the host, and the host gateway when its own networks are unknown", async () => {
    const onHost = await discoverCandidates({ run: fakeRunner().run, config: empty, env: {}, hostname: "vps", inContainer: false });
    expect(onHost.candidates.find((c) => c.container === "llm-wiki-study-1")?.suggested.checks).toEqual([{ id: "http", type: "http", url: "http://127.0.0.1:3002/" }]);
    expect(onHost.candidates.find((c) => c.container === "shop-web-1")?.suggested.checks).toEqual([{ id: "http", type: "http", url: "http://127.0.0.1:8080/" }]);
    clearDiscoveryCache();
    const unknown = await discoverCandidates({ run: fakeRunner().run, config: empty, env: {}, hostname: "vps", inContainer: true });
    expect(unknown.candidates.find((c) => c.container === "llm-wiki-study-1")?.suggested.checks).toEqual([{ id: "http", type: "http", url: "http://host.docker.internal:3002/" }]);
  });

  it("suggests services that pass validation", async () => {
    const { candidates } = await discoverCandidates({ run: fakeRunner().run, config: empty, env: {}, hostname: OBSY_ID.slice(0, 12) });
    const services = [...new Map(candidates.map((c) => [c.suggested.id, c.suggested])).values()];
    expect(validateServicesConfig({ version: 2, services })).toMatchObject({ ok: true });
  });

  it("excludes Obsy's own container by OBSY_CONTAINER_NAME or by hostname", async () => {
    const byName = await discoverCandidates({ run: fakeRunner().run, config: empty, env: { OBSY_CONTAINER_NAME: "obsy-obsy-1" }, hostname: "x" });
    expect(byName.candidates.map((c) => c.container)).not.toContain("obsy-obsy-1");
    clearDiscoveryCache();
    const byHost = await discoverCandidates({ run: fakeRunner().run, config: empty, env: {}, hostname: OBSY_ID.slice(0, 12) });
    expect(byHost.candidates.map((c) => c.container)).not.toContain("obsy-obsy-1");
    clearDiscoveryCache();
    const neither = await discoverCandidates({ run: fakeRunner().run, config: empty, env: {}, hostname: "vps" });
    expect(neither.candidates.map((c) => c.container)).toContain("obsy-obsy-1");
    // A short host name that happens to be hex (Obsy outside Docker on a host called "a") hides nothing.
    clearDiscoveryCache();
    const shortHex = await discoverCandidates({ run: fakeRunner().run, config: empty, env: {}, hostname: "a" });
    expect(shortHex.candidates.map((c) => c.container)).toContain("shop-web-1");
  });

  it("leaves out monitored containers and keeps new suggestions' ids unique", async () => {
    const config: ServicesConfig = {
      version: 2,
      services: [
        { id: "expense-tracker", name: "Expense Tracker", containers: [{ name: "expense-tracker-web", role: "web" }, { name: "expense-tracker-worker", role: "worker" }] },
        { id: "shop", name: "Other shop", containers: [{ name: "something", role: "web" }] },
      ],
    };
    const { candidates } = await discoverCandidates({ run: fakeRunner().run, config, env: { OBSY_CONTAINER_NAME: "obsy-obsy-1" }, hostname: "x" });
    expect(candidates.map((c) => c.container)).toEqual(["llm-wiki-study-1", "shop-web-1", "shop-queue-1", "shop-db-1"]);
    expect(candidates[1].suggested.id).toBe("shop-2");
  });

  it("caches the docker listing for 10 s but re-filters by the current config", async () => {
    const { run, calls } = fakeRunner();
    let t = 1000;
    const base = { run, env: { OBSY_CONTAINER_NAME: "obsy-obsy-1" }, hostname: "x", now: () => t };
    const first = await discoverCandidates({ ...base, config: empty });
    t += 9_000;
    const monitored: ServicesConfig = { version: 2, services: [{ id: "w", name: "W", containers: [{ name: "llm-wiki-study-1", role: "web" }] }] };
    const second = await discoverCandidates({ ...base, config: monitored });
    expect(calls).toHaveLength(2);
    expect(second.candidates.length).toBe(first.candidates.length - 1);
    t += 2_000;
    await discoverCandidates({ ...base, config: empty });
    expect(calls).toHaveLength(4);
  });

  it("reports docker failures instead of throwing", async () => {
    const run: DockerRunner = async () => {
      throw new Error("Cannot connect to the Docker daemon\nmore");
    };
    expect(await discoverCandidates({ run, config: empty, env: {} })).toEqual({ candidates: [], error: "Docker is not reachable: Cannot connect to the Docker daemon" });
  });
});
