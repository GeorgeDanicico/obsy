import { describe, expect, it } from "vitest";

import { inspectOutput, OBSY_ID } from "./docker-discovery.fixtures";
import type { DockerRunner } from "./collector/docker";
import { containerNetworkFromInspect, inspectNetworkContext, reachPort, selfNetworks, urlFor, type ContainerNetwork, type InspectRow, type SelfNetworks } from "./docker-network";

const rows = JSON.parse(inspectOutput) as InspectRow[];
const net = (name: string) => containerNetworkFromInspect(rows.find((row) => row.Name === `/${name}`)!);
const obsyRow = rows.find((row) => row.Name === "/obsy-obsy-1")!;
const inObsy = selfNetworks(obsyRow, { hint: "obsy-obsy-1", inContainer: true });
const onHost: SelfNetworks = { kind: "host" };
const unknown: SelfNetworks = { kind: "unknown" };

describe("selfNetworks", () => {
  it("reads Obsy's user-defined networks, treats host networking as the host, and is unknown without its own entry when containerized", () => {
    expect(inObsy).toEqual({ kind: "container", name: "obsy-obsy-1", networks: ["expense-network"] });
    expect(selfNetworks({ ...obsyRow, HostConfig: { NetworkMode: "host" }, NetworkSettings: { Networks: { host: {} } } }, { hint: "x", inContainer: true })).toEqual({ kind: "host" });
    expect(selfNetworks({ Name: "/o", NetworkSettings: { Networks: { bridge: {} } } }, { hint: "o", inContainer: true })).toEqual({ kind: "container", name: "o", networks: [] });
    expect(selfNetworks(undefined, { hint: null, inContainer: false })).toEqual({ kind: "host" });
    expect(selfNetworks(undefined, { hint: null, inContainer: true })).toEqual({ kind: "unknown" });
    expect(selfNetworks(undefined, { hint: OBSY_ID.slice(0, 12), inContainer: false })).toEqual({ kind: "unknown" });
  });
});

describe("reachPort", () => {
  const published = (hostIp: string): ContainerNetwork => ({ name: "app", id: "f".repeat(64), networks: { app_default: { aliases: ["app", "web"] } }, ports: [{ container: 80, bindings: [{ hostIp, hostPort: 8080 }] }], hasHealthcheck: false });

  it("uses the container name on a shared user-defined network, whatever is published", () => {
    expect(reachPort(inObsy, net("expense-tracker-web"), 3000)).toEqual({ kind: "network", host: "expense-tracker-web", port: 3000, network: "expense-network" });
    expect(reachPort(inObsy, net("expense-tracker-worker"), 3000)).toMatchObject({ kind: "network", host: "expense-tracker-worker" });
    expect(urlFor(reachPort(inObsy, net("expense-tracker-web"), 3000) as { host: string; port: number }, "/api/health?x=1")).toBe("http://expense-tracker-web:3000/api/health?x=1");
  });

  it("prefers an alias when the container name is not a DNS label", () => {
    const odd = { ...published("127.0.0.1"), name: "my_app_1", networks: { shared: { aliases: ["my_app_1", "web", "ffffffffffff"] } } };
    expect(reachPort({ kind: "container", name: "o", networks: ["shared"] }, odd, 80)).toMatchObject({ kind: "network", host: "web" });
  });

  it("never uses the default bridge as a shared network", () => {
    const self: SelfNetworks = { kind: "container", name: "o", networks: [] };
    expect(reachPort(self, { ...published("127.0.0.1"), networks: { bridge: { aliases: [] } } }, 80).kind).toBe("unreachable");
  });

  it("uses the host gateway for ports published on all interfaces (127.0.0.1 from the host)", () => {
    for (const ip of ["0.0.0.0", "::", ""]) expect(reachPort(inObsy, published(ip), 80)).toEqual({ kind: "host-gateway", host: "host.docker.internal", port: 8080 });
    expect(reachPort(onHost, published("0.0.0.0"), 80)).toEqual({ kind: "loopback", host: "127.0.0.1", port: 8080 });
    expect(reachPort(unknown, published("0.0.0.0"), 80)).toMatchObject({ kind: "host-gateway" });
    expect(reachPort(inObsy, published("10.0.0.5"), 80)).toEqual({ kind: "host-gateway", host: "10.0.0.5", port: 8080 });
  });

  it("loopback-only ports: reachable from the host, unreachable from a container on another network, unknown when Obsy's networks are", () => {
    expect(reachPort(onHost, net("llm-wiki-study-1"), 8000)).toEqual({ kind: "loopback", host: "127.0.0.1", port: 3002 });
    const fromObsy = reachPort(inObsy, net("llm-wiki-study-1"), 8000);
    expect(fromObsy).toMatchObject({ kind: "unreachable" });
    expect(fromObsy.kind === "unreachable" && fromObsy.reason).toMatch(/3002.*loopback.*llm-wiki-study-1/);
    expect(reachPort(unknown, net("llm-wiki-study-1"), 8000)).toEqual({ kind: "unknown" });
    expect(reachPort(inObsy, net("shop-db-1"), 5432).kind).toBe("unreachable");
    expect(reachPort(onHost, net("shop-db-1"), 5432).kind).toBe("unreachable");
  });

  it("limits bindings to the host port asked for", () => {
    expect(reachPort(inObsy, published("0.0.0.0"), 80, 9999)).toMatchObject({ kind: "unreachable" });
  });
});

describe("inspectNetworkContext", () => {
  const run = (fail?: Error): DockerRunner => async (args) => {
    if (fail) throw fail;
    const names = args.slice(args.indexOf("--") + 1);
    const found = rows.filter((row) => names.some((n) => row.Name === `/${n}` || row.Id?.startsWith(n)));
    if (found.length < names.length) throw Object.assign(new Error("exit 1"), { stdout: JSON.stringify(found), stderr: "Error: No such object: missing" });
    return { stdout: JSON.stringify(found), stderr: "" };
  };

  it("inspects Obsy (by host name) with the containers, tolerating missing ones", async () => {
    const context = await inspectNetworkContext(["expense-tracker-web", "missing"], { run: run(), env: {}, hostname: OBSY_ID.slice(0, 12), inContainer: true });
    expect(context?.self).toEqual({ kind: "container", name: "obsy-obsy-1", networks: ["expense-network"] });
    expect([...context!.containers.keys()].sort()).toEqual(["expense-tracker-web", "obsy-obsy-1"]);
  });

  it("is null when Docker cannot be asked", async () => {
    expect(await inspectNetworkContext(["a"], { run: run(new Error("Cannot connect to the Docker daemon")), env: {}, hostname: "vps", inContainer: false })).toBeNull();
  });
});
