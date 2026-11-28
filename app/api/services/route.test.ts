import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getAlertsConfig, saveAlertsConfig } from "@/lib/alerts/config";
import { getServicesConfig, saveServicesConfig } from "@/lib/config";
import { clearDiscoveryCache } from "@/lib/docker-discovery";
import { GET, POST } from "./route";
import { GET as DISCOVER } from "./discover/route";
import { POST as REORDER } from "./reorder/route";
import { POST as VALIDATE } from "./validate/route";
import { DELETE, PUT } from "./[id]/route";
import { POST as ADD_CHECK } from "./[id]/checks/route";
import { DELETE as DELETE_CHECK, PUT as PUT_CHECK } from "./[id]/checks/[checkId]/route";

let dir: string;
const env = { ...process.env };

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "obsy-svc-api-"));
  process.env.OBSY_CONFIG_DIR = dir;
  process.env.OBSY_APPS_CONFIG = "[]";
  vi.spyOn(console, "log").mockImplementation(() => {});
  await saveServicesConfig({ version: 2, services: [{ id: "web", name: "Web", containers: [{ name: "web-1", role: "web" }], checks: [{ id: "home", type: "http", url: "http://h/" }] }] });
});
afterEach(async () => {
  process.env = { ...env };
  vi.restoreAllMocks();
  clearDiscoveryCache();
  await rm(dir, { recursive: true, force: true });
});

const url = "http://obsy.test/api/services";
const write = (method: string, body?: unknown, headers: Record<string, string> = {}, action: string | null = "services-write") =>
  new Request(url, { method, headers: { ...(action ? { "x-obsy-action": action } : {}), ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
const ctx = <T extends object>(params: T) => ({ params: Promise.resolve(params) });
const version = async () => (await (await GET(new Request("http://obsy.test/api/services"))).json()).version as string;

describe("GET /api/services", () => {
  it("returns config, status and version with no-store", async () => {
    const response = await GET(new Request("http://obsy.test/api/services"));
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body.config.services[0].id).toBe("web");
    expect(body.status.path).toContain("services.json");
    expect(body.version).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("write guard", () => {
  it("400 without the action header, on every write route", async () => {
    const bad = (m: string, b?: unknown) => write(m, b, {}, null);
    const results = await Promise.all([
      POST(bad("POST", {}) as never),
      PUT(bad("PUT", {}) as never, ctx({ id: "web" })),
      DELETE(bad("DELETE") as never, ctx({ id: "web" })),
      REORDER(bad("POST", {}) as never),
      ADD_CHECK(bad("POST", {}) as never, ctx({ id: "web" })),
      PUT_CHECK(bad("PUT", {}) as never, ctx({ id: "web", checkId: "home" })),
      DELETE_CHECK(bad("DELETE") as never, ctx({ id: "web", checkId: "home" })),
    ]);
    expect(results.map((r) => r.status)).toEqual(Array(7).fill(400));
  });
  it("rejects a wrong action name and enforces OBSY_OWNER_LOGIN", async () => {
    expect((await POST(write("POST", {}, {}, "restart") as never)).status).toBe(400);
    process.env.OBSY_OWNER_LOGIN = "me@github";
    const body = { service: { name: "N", checks: [{ id: "c", type: "tcp", host: "h", port: 1 }] } };
    expect((await POST(write("POST", body) as never)).status).toBe(403);
    expect((await POST(write("POST", body, { "tailscale-user-login": "other@github" }) as never)).status).toBe(403);
    expect((await POST(write("POST", body, { "tailscale-user-login": "Me@GitHub" }) as never)).status).toBe(200);
  });
});

describe("services CRUD", () => {
  it("POST adds (id from name) and returns the saved service and a new version", async () => {
    const before = await version();
    const response = await POST(write("POST", { service: { name: "Web", checks: [{ id: "c", type: "tcp", host: "h", port: 1 }] } }) as never);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.service.id).toBe("web-2");
    expect(body.version).not.toBe(before);
    expect(body.version).toBe(await version());
    expect(JSON.parse(await readFile(path.join(dir, "services.json"), "utf8")).services).toHaveLength(2);
  });

  it("400 on bad JSON, 422 on validation and mutation errors", async () => {
    expect((await POST(write("POST", "{nope") as never)).status).toBe(400);
    expect((await POST(write("POST", "[1]") as never)).status).toBe(400);
    const invalid = await POST(write("POST", { service: { name: "X", port: 0 } }) as never);
    expect(invalid.status).toBe(422);
    expect((await invalid.json()).errors.some((e: string) => e.includes("services[1]"))).toBe(true);
    const dup = await POST(write("POST", { service: { id: "web", name: "X" } }) as never);
    expect(dup.status).toBe(422);
    expect((await dup.json()).errors[0]).toContain("already used");
    expect((await POST(write("POST", {}) as never)).status).toBe(422);
  });

  it("PUT updates, renames with newId, 404 for unknown ids", async () => {
    const ok = await PUT(write("PUT", { patch: { name: "Renamed", accent: "blue" }, newId: "site" }) as never, ctx({ id: "web" }));
    expect(ok.status).toBe(200);
    expect((await ok.json()).service).toMatchObject({ id: "site", name: "Renamed", accent: "blue" });
    expect((await PUT(write("PUT", { patch: {} }) as never, ctx({ id: "web" }))).status).toBe(404);
    expect((await PUT(write("PUT", { patch: {}, newId: 5 }) as never, ctx({ id: "site" }))).status).toBe(422);
    const bad = await PUT(write("PUT", { patch: { containers: [{ name: "x", role: "boss" }] } }) as never, ctx({ id: "site" }));
    expect(bad.status).toBe(422);
  });

  it("DELETE removes; 404 afterwards", async () => {
    const response = await DELETE(write("DELETE") as never, ctx({ id: "web" }));
    // The only service has containers+checks; removing it leaves an empty but valid config.
    expect(response.status).toBe(200);
    expect((await response.json()).removed).toBe("web");
    expect((await DELETE(write("DELETE") as never, ctx({ id: "web" }))).status).toBe(404);
  });

  it("reorder", async () => {
    await POST(write("POST", { service: { id: "second", name: "S", checks: [{ id: "c", type: "tcp", host: "h", port: 1 }] } }) as never);
    const response = await REORDER(write("POST", { ids: ["second", "web"] }) as never);
    expect((await response.json()).config.services.map((s: { id: string }) => s.id)).toEqual(["second", "web"]);
    expect((await REORDER(write("POST", { ids: ["web"] }) as never)).status).toBe(422);
  });
});

describe("checks", () => {
  it("add, update, delete", async () => {
    const added = await ADD_CHECK(write("POST", { check: { type: "tcp", host: "h", port: 6379 } }) as never, ctx({ id: "web" }));
    expect((await added.json()).check).toEqual({ id: "tcp-6379", type: "tcp", host: "h", port: 6379 });
    const updated = await PUT_CHECK(write("PUT", { patch: { interval: "30s" } }) as never, ctx({ id: "web", checkId: "home" }));
    expect((await updated.json()).check).toMatchObject({ id: "home", interval: "30s" });
    expect((await PUT_CHECK(write("PUT", { patch: { interval: "1s" } }) as never, ctx({ id: "web", checkId: "home" }))).status).toBe(422);
    expect((await PUT_CHECK(write("PUT", { patch: {} }) as never, ctx({ id: "web", checkId: "nope" }))).status).toBe(404);
    expect((await ADD_CHECK(write("POST", { check: { type: "tcp", host: "h", port: 1 } }) as never, ctx({ id: "ghost" }))).status).toBe(404);
    const removed = await DELETE_CHECK(write("DELETE") as never, ctx({ id: "web", checkId: "tcp-6379" }));
    expect((await removed.json()).service.checks.map((c: { id: string }) => c.id)).toEqual(["home"]);
  });
});

describe("version conflicts", () => {
  it("409 when If-Match, baseVersion or ?baseVersion is stale; 200 when current", async () => {
    const stale = await version();
    await PUT(write("PUT", { patch: { name: "Other tab" } }) as never, ctx({ id: "web" }));
    const viaHeader = await PUT(write("PUT", { patch: { name: "Mine" } }, { "if-match": `"${stale}"` }) as never, ctx({ id: "web" }));
    expect(viaHeader.status).toBe(409);
    expect((await viaHeader.json()).version).toBe(await version());
    expect((await PUT(write("PUT", { patch: { name: "Mine" }, baseVersion: stale }) as never, ctx({ id: "web" }))).status).toBe(409);
    const del = new Request(`${url}/web?baseVersion=${stale}`, { method: "DELETE", headers: { "x-obsy-action": "services-write" } });
    expect((await DELETE(del as never, ctx({ id: "web" }))).status).toBe(409);
    const current = await version();
    expect((await PUT(write("PUT", { patch: { name: "Mine" } }, { "if-match": current }) as never, ctx({ id: "web" }))).status).toBe(200);
  });
});

describe("hand edits and renames", () => {
  it("refuses to save over an invalid hand edit (409 invalid_file), even with the current version", async () => {
    const current = await version();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const broken = '{"version":2,"services":[{"id":"web","name":"Web","checks":[{"id":"home","type":"http","url":"http://h/"}]},{"id":"half",';
    await writeFile(path.join(dir, "services.json"), broken);
    await getServicesConfig(); // notices the broken file, keeps serving the last valid one
    expect(await version()).toBe(current);
    const response = await PUT(write("PUT", { patch: { name: "Mine" } }, { "if-match": current }) as never, ctx({ id: "web" }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "invalid_file" });
    expect(await readFile(path.join(dir, "services.json"), "utf8")).toBe(broken);
  });

  it("a rename moves the service's overrides, custom rules and mutes in alerts.json along", async () => {
    await saveAlertsConfig({
      version: 2,
      defaults: true,
      overrides: [{ rule: "service-down", service: "web", enabled: false }, { rule: "host-memory", threshold: 80 }],
      rules: [{ id: "p95", name: "p95", service: "web", metric: "service.p95_ms", above: 800, severity: "warning" }],
      mutes: [{ service: "web", until: null }],
    } as never);
    const response = await PUT(write("PUT", { patch: {}, newId: "site" }) as never, ctx({ id: "web" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ service: { id: "site" }, alertsUpdated: 3 });
    const alerts = await getAlertsConfig();
    expect(alerts.overrides?.map((o) => o.service)).toEqual(["site", undefined]);
    expect(alerts.rules?.[0].service).toBe("site");
    expect(alerts.mutes?.[0].service).toBe("site");
  });
});

describe("POST /api/services/validate", () => {
  const post = (body: unknown) => VALIDATE(new Request(`${url}/validate`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }) as never);
  it("needs no guard, never writes, and reports errors", async () => {
    const before = await readFile(path.join(dir, "services.json"), "utf8");
    expect(await (await post({ service: { name: "New", checks: [{ id: "c", type: "tcp", host: "h", port: 1 }] } })).json()).toEqual({ valid: true, errors: [] });
    const bad = await (await post({ service: { name: "New", port: 0 } })).json();
    expect(bad.valid).toBe(false);
    expect(bad.errors[0]).toContain("services[1].port");
    expect((await (await post({ service: { id: "web", name: "dup" } })).json()).errors[0]).toContain("already used");
    expect(await readFile(path.join(dir, "services.json"), "utf8")).toBe(before);
  });
  it("validates a replacement with replaceId", async () => {
    expect((await (await post({ replaceId: "web", service: { id: "web", name: "Web2", containers: [{ name: "web-1", role: "web" }] } })).json()).valid).toBe(true);
    expect((await (await post({ replaceId: "web", service: { name: "Nothing" } })).json()).valid).toBe(false);
    expect((await (await post({ replaceId: "ghost", service: { name: "X" } })).json()).errors[0]).toContain("ghost");
  });
  it("400 on bad JSON", async () => {
    expect((await post("{")).status).toBe(400);
  });
});

describe("GET /api/services/discover", () => {
  it("answers 200 with a candidates array even when docker is unavailable", async () => {
    process.env.PATH = "/nonexistent";
    const response = await DISCOVER(new Request(`${url}/discover`));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body.candidates).toEqual([]);
    expect(body.error).toContain("Docker is not reachable");
  });
});
