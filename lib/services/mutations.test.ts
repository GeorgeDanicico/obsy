import { describe, expect, it } from "vitest";

import type { ServicesConfig } from "../config/types";
import { validateServicesConfig } from "../config/validate";
import {
  addCheck, addContainer, addService, MutationError, removeCheck, removeContainer, removeService, reorderServices, setContainerRole, slugify, uniqueId, updateCheck, updateService,
} from "./mutations";

const frozen = <T>(value: T): T => {
  const freeze = (v: unknown): unknown => {
    if (typeof v === "object" && v !== null) Object.values(v).forEach(freeze), Object.freeze(v);
    return v;
  };
  return freeze(value) as T;
};

const base = (): ServicesConfig =>
  frozen({
    version: 2,
    services: [
      { id: "expense-tracker", name: "Expense Tracker", containers: [{ name: "expense-tracker-web", role: "web" }, { name: "expense-tracker-worker", role: "worker" }], checks: [{ id: "home", type: "http", url: "http://host.docker.internal:3000/" }] },
      { id: "postgres", name: "Database", checks: [{ id: "port", type: "tcp", host: "host.docker.internal", port: 5432 }] },
    ],
  } as ServicesConfig);

const fails = (fn: () => unknown, kind: "not_found" | "invalid", match: RegExp) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(MutationError);
    expect((error as MutationError).kind).toBe(kind);
    expect((error as MutationError).errors.join()).toMatch(match);
    return;
  }
  throw new Error("expected a MutationError");
};

describe("slugify / uniqueId", () => {
  it("slugifies names", () => {
    expect(slugify("Expense Tracker!")).toBe("expense-tracker");
    expect(slugify("  Café  Ünïcode ")).toBe("cafe-unicode");
    expect(slugify("!!!", "service")).toBe("service");
    expect(slugify("a".repeat(100))).toHaveLength(63);
  });
  it("dedupes with -2, -3 and stays within 63 characters", () => {
    expect(uniqueId("db", ["db"])).toBe("db-2");
    expect(uniqueId("db", ["db", "db-2"])).toBe("db-3");
    expect(uniqueId("db", [])).toBe("db");
    expect(uniqueId("a".repeat(63), ["a".repeat(63)])).toBe(`${"a".repeat(61)}-2`);
  });
});

describe("services", () => {
  it("addService generates and dedupes the id, without mutating the input", () => {
    const config = base();
    const once = addService(config, { name: "Database", checks: [{ id: "c", type: "tcp", host: "h", port: 1 }] });
    const twice = addService(once, { name: "Database", checks: [{ id: "c", type: "tcp", host: "h", port: 1 }] });
    expect(once.services.map((s) => s.id)).toEqual(["expense-tracker", "postgres", "database"]);
    expect(twice.services.map((s) => s.id)).toEqual(["expense-tracker", "postgres", "database", "database-2"]);
    expect(config.services).toHaveLength(2);
    expect(validateServicesConfig(twice)).toMatchObject({ ok: true });
  });
  it("addService keeps a given id and rejects collisions, bad ids and missing names", () => {
    expect(addService(base(), { id: "mine", name: "X", containers: [] }).services[2].id).toBe("mine");
    fails(() => addService(base(), { id: "postgres", name: "X" }), "invalid", /services\[2\]\.id: "postgres" is already used/);
    fails(() => addService(base(), { id: "Bad Id", name: "X" }), "invalid", /services\[2\]\.id/);
    fails(() => addService(base(), { name: " " }), "invalid", /services\[2\]\.name/);
    fails(() => addService(base(), null as never), "invalid", /must be an object/);
  });
  it("updateService merges, null removes a field, and containers/checks can be replaced", () => {
    const next = updateService(base(), "expense-tracker", { name: "ET", accent: "violet", checks: null, containers: [{ name: "et-web", role: "web" }] });
    expect(next.services[0]).toEqual({ id: "expense-tracker", name: "ET", accent: "violet", containers: [{ name: "et-web", role: "web" }] });
    const removed = updateService(next, "expense-tracker", { accent: null });
    expect(removed.services[0].accent).toBeUndefined();
  });
  it("updateService renames only through newId and rejects collisions", () => {
    const renamed = updateService(base(), "postgres", { name: "DB" }, { newId: "db" });
    expect(renamed.services.map((s) => s.id)).toEqual(["expense-tracker", "db"]);
    expect(updateService(base(), "postgres", {}, { newId: "postgres" }).services[1].id).toBe("postgres");
    fails(() => updateService(base(), "postgres", {}, { newId: "expense-tracker" }), "invalid", /already used/);
    fails(() => updateService(base(), "postgres", {}, { newId: "NOPE" }), "invalid", /\.id/);
    fails(() => updateService(base(), "postgres", { id: "x" } as never), "invalid", /pass newId/);
    fails(() => updateService(base(), "ghost", {}), "not_found", /no service with id "ghost"/);
  });
  it("removeService", () => {
    expect(removeService(base(), "postgres").services.map((s) => s.id)).toEqual(["expense-tracker"]);
    fails(() => removeService(base(), "ghost"), "not_found", /ghost/);
  });
  it("reorderServices needs a full permutation", () => {
    expect(reorderServices(base(), ["postgres", "expense-tracker"]).services.map((s) => s.id)).toEqual(["postgres", "expense-tracker"]);
    fails(() => reorderServices(base(), ["postgres"]), "invalid", /missing service "expense-tracker"/);
    fails(() => reorderServices(base(), ["postgres", "postgres", "expense-tracker"]), "invalid", /listed twice/);
    fails(() => reorderServices(base(), ["postgres", "expense-tracker", "x"]), "invalid", /ids\[2\]: no service/);
    fails(() => reorderServices(base(), "nope" as never), "invalid", /array/);
  });
});

describe("checks", () => {
  it("addCheck generates ids from the type (tcp includes the port) and dedupes", () => {
    let config = addCheck(base(), "expense-tracker", { type: "http", url: "http://x/" });
    config = addCheck(config, "expense-tracker", { type: "http", url: "http://y/" });
    config = addCheck(config, "expense-tracker", { type: "tcp", host: "h", port: 6379 });
    expect(config.services[0].checks?.map((c) => c.id)).toEqual(["home", "http", "http-2", "tcp-6379"]);
    expect(validateServicesConfig(config)).toMatchObject({ ok: true });
    expect(addCheck(base(), "postgres", { id: "mine", type: "tcp", host: "h", port: 1 }).services[1].checks?.map((c) => c.id)).toEqual(["port", "mine"]);
  });
  it("addCheck errors", () => {
    fails(() => addCheck(base(), "postgres", { id: "port", type: "tcp", host: "h", port: 1 }), "invalid", /checks\[1\]\.id: "port" is already used/);
    fails(() => addCheck(base(), "ghost", { type: "http", url: "x" }), "not_found", /ghost/);
  });
  it("updateCheck merges, removes with null, and replaces when the type changes", () => {
    const merged = updateCheck(base(), "expense-tracker", "home", { interval: "30s", expect: { status: [200, 204] } });
    expect(merged.services[0].checks?.[0]).toEqual({ id: "home", type: "http", url: "http://host.docker.internal:3000/", interval: "30s", expect: { status: [200, 204] } });
    expect(updateCheck(merged, "expense-tracker", "home", { interval: null }).services[0].checks?.[0]).not.toHaveProperty("interval");
    const swapped = updateCheck(base(), "expense-tracker", "home", { type: "tcp", host: "h", port: 3000 });
    expect(swapped.services[0].checks?.[0]).toEqual({ id: "home", type: "tcp", host: "h", port: 3000 });
    expect(validateServicesConfig(swapped)).toMatchObject({ ok: true });
  });
  it("updateCheck merges nested objects (RFC 7396): null removes one nested field, arrays replace", () => {
    const withExpect = updateCheck(base(), "expense-tracker", "home", { expect: { status: [200, 299], maxResponseMs: 500, bodyContains: "ok" } });
    const trimmed = updateCheck(withExpect, "expense-tracker", "home", { expect: { maxResponseMs: null, status: [200, 204] } });
    expect(trimmed.services[0].checks?.[0]).toEqual({ id: "home", type: "http", url: "http://host.docker.internal:3000/", expect: { status: [200, 204], bodyContains: "ok" } });
    expect(validateServicesConfig(structuredClone(trimmed))).toMatchObject({ ok: true });
    const muted = updateService(base(), "postgres", { alerts: { mute: true }, logs: { requestMetrics: false } });
    expect(updateService(muted, "postgres", { logs: { requestMetrics: null } } as never).services[1]).toMatchObject({ alerts: { mute: true }, logs: {} });
  });
  it("updateCheck errors", () => {
    fails(() => updateCheck(base(), "expense-tracker", "nope", {}), "not_found", /no check with id "nope"/);
    fails(() => updateCheck(base(), "ghost", "home", {}), "not_found", /ghost/);
    fails(() => updateCheck(base(), "expense-tracker", "home", { id: "other" }), "invalid", /cannot be changed/);
  });
  it("removeCheck drops an emptied checks array", () => {
    expect(removeCheck(base(), "postgres", "port").services[1]).toEqual({ id: "postgres", name: "Database" });
    fails(() => removeCheck(base(), "postgres", "nope"), "not_found", /nope/);
  });
});

describe("containers", () => {
  it("add, role, remove", () => {
    const added = addContainer(base(), "postgres", { name: "pg", role: "other" });
    expect(added.services[1].containers).toEqual([{ name: "pg", role: "other" }]);
    expect(setContainerRole(added, "postgres", "pg", "worker").services[1].containers?.[0].role).toBe("worker");
    expect(removeContainer(added, "postgres", "pg").services[1]).not.toHaveProperty("containers");
  });
  it("errors", () => {
    fails(() => addContainer(base(), "expense-tracker", { name: "expense-tracker-web", role: "web" }), "invalid", /already in this service/);
    fails(() => addContainer(base(), "ghost", { name: "x", role: "web" }), "not_found", /ghost/);
    fails(() => removeContainer(base(), "expense-tracker", "nope"), "not_found", /nope/);
    fails(() => setContainerRole(base(), "expense-tracker", "nope", "web"), "not_found", /nope/);
  });
  it("lets validation, not the mutation, reject a bad role", () => {
    const bad = setContainerRole(base(), "expense-tracker", "expense-tracker-web", "boss" as never);
    expect(validateServicesConfig(bad)).toMatchObject({ ok: false });
  });
});
