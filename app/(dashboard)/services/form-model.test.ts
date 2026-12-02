import { describe, expect, it } from "vitest";

import type { Service } from "@/lib/config/types";
import { validateServicesConfig } from "@/lib/config";
import { autoId, availableContainers, buildPatch, emptyForm, fromService, mapErrors, newCheck, toService, withName } from "./form-model";

const service: Service = {
  id: "wiki",
  name: "Wiki",
  accent: "violet",
  port: 3000,
  containers: [{ name: "wiki-web", role: "web" }],
  checks: [
    { id: "http", type: "http", url: "http://host.docker.internal:3000/", interval: "30s", expect: { status: [200, 299], maxResponseMs: 800, bodyContains: "ok" } },
    { id: "db", type: "tcp", host: "host.docker.internal", port: 5432 },
  ],
  logs: { requestMetrics: false },
  alerts: { mute: true },
};

describe("form-model", () => {
  it("round-trips a full service", () => {
    expect(toService(fromService(service))).toEqual(service);
  });

  it("round-trips a minimal service without empty fields", () => {
    const minimal: Service = { id: "a", name: "A", containers: [{ name: "a-web", role: "web" }] };
    expect(toService(fromService(minimal))).toEqual(minimal);
  });

  it("generates check ids for new checks and avoids collisions", () => {
    const values = { ...fromService(service), checks: [newCheck("http", { url: "http://x/" }), newCheck("http", { url: "http://y/" }), newCheck("tcp", { host: "h", port: "6379" })] };
    expect(toService(values).checks?.map((c) => c.id)).toEqual(["http", "http-2", "tcp-6379"]);
  });

  it("sends unparseable numbers so the server can report them", () => {
    const values = { ...fromService(service), port: "abc" };
    expect(toService(values).port).toBeNaN();
    expect(JSON.parse(JSON.stringify(toService(values))).port).toBeNull();
    const half = toService({ ...fromService(service), checks: [newCheck("http", { url: "http://x/", statusMin: "200" })] });
    expect(JSON.parse(JSON.stringify(half)).checks[0].expect.status).toEqual([200, null]);
  });

  it("produces a service the validator accepts", () => {
    const values = { ...emptyForm(), id: "n", name: "N", containers: [{ name: "n-web", role: "web" as const }], checks: [newCheck("tcp", { host: "localhost", port: "80", interval: "10s", timeout: "2s" })] };
    expect(validateServicesConfig({ version: 2, services: [toService(values)] }).ok).toBe(true);
  });

  it("builds a patch that nulls removed fields and never carries the id", () => {
    const next = toService({ ...fromService(service), accent: "", port: "", requestMetrics: true });
    const patch = buildPatch(service, next);
    expect(patch).toMatchObject({ accent: null, port: null, logs: null, name: "Wiki" });
    expect(patch).not.toHaveProperty("id");
    expect(patch.alerts).toEqual({ mute: true });
  });

  it("maps error paths to field keys", () => {
    const mapped = mapErrors([
      "services[3].name: must be a non-empty string",
      "services[3].checks[1].expect.status: must be a range of two status codes, e.g. [200, 299]",
      "services[3].containers[0].name: \"x\" is already used by services[1].containers[0]",
      "services[3]: needs at least one container or one check",
      "ids: missing service \"a\"",
    ]);
    expect(mapped.fields["name"]).toEqual(["must be a non-empty string"]);
    expect(mapped.fields["checks.1.expect.status"]).toHaveLength(1);
    expect(mapped.fields["containers.0.name"]).toHaveLength(1);
    expect(mapped.general).toEqual(["needs at least one container or one check", "ids: missing service \"a\""]);
  });

  it("auto-slugs the id from the name until the id is edited", () => {
    expect(autoId("LLM Wiki Study!", ["llm-wiki-study"])).toBe("llm-wiki-study-2");
    expect(autoId("  ", [])).toBe("");
    const typed = withName(emptyForm(), "My App", [], false);
    expect(typed.id).toBe("my-app");
    expect(withName({ ...typed, idEdited: true, id: "custom" }, "Other", [], false).id).toBe("custom");
    expect(withName(typed, "Other", [], true).id).toBe("my-app");
  });

  it("offers only containers not yet in the form", () => {
    expect(availableContainers(["a", "b", "a", "wiki-web"], fromService(service))).toEqual(["a", "b"]);
  });
});
