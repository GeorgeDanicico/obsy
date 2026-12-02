import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findSyntaxErrorOffset, lineColumnAt, parseJson } from "./json";
import { parseServicesConfig, validateServicesConfig } from "./validate";

const example = JSON.parse(readFileSync(path.join(__dirname, "../../config/services.example.json"), "utf8"));

const base = () => ({
  version: 2,
  services: [
    {
      id: "app",
      name: "App",
      containers: [{ name: "app-web", role: "web" }],
      checks: [{ id: "home", type: "http", url: "http://localhost:3000/" }],
    },
  ],
});

function errorsFor(mutate: (config: any) => void): string[] {
  const config: any = base();
  mutate(config);
  const result = validateServicesConfig(config);
  return result.ok ? [] : result.errors;
}

describe("validateServicesConfig", () => {
  it("accepts the example config and returns it unchanged", () => {
    const result = validateServicesConfig(example);
    expect(result).toEqual({ ok: true, value: example });
  });

  it("accepts an empty list", () => {
    expect(validateServicesConfig({ version: 2, services: [] }).ok).toBe(true);
  });

  it("requires an object, version 2 and a services array", () => {
    expect(validateServicesConfig([])).toEqual({ ok: false, errors: [expect.stringContaining("(root): must be an object")] });
    expect(validateServicesConfig({ version: 1, services: {} })).toEqual({ ok: false, errors: ["version: must be 2", "services: must be an array"] });
  });

  it("rejects unknown keys at every level", () => {
    expect(errorsFor((c) => (c.extra = 1))).toEqual([expect.stringMatching(/^extra: unknown key/)]);
    expect(errorsFor((c) => (c.services[0].helthUrl = "x"))).toEqual([expect.stringMatching(/^services\[0\]\.helthUrl: unknown key/)]);
    expect(errorsFor((c) => (c.services[0].containers[0].image = "x"))).toEqual([expect.stringMatching(/^services\[0\]\.containers\[0\]\.image: unknown key/)]);
    expect(errorsFor((c) => (c.services[0].checks[0].expect = { statuss: [200, 299] }))).toEqual([expect.stringMatching(/^services\[0\]\.checks\[0\]\.expect\.statuss: unknown key/)]);
    expect(errorsFor((c) => (c.services[0].checks[0].port = 80))).toEqual([expect.stringMatching(/^services\[0\]\.checks\[0\]\.port: unknown key/)]);
    expect(errorsFor((c) => (c.services[0].logs = { requestMetric: true }))).toEqual([expect.stringMatching(/^services\[0\]\.logs\.requestMetric: unknown key/)]);
  });

  it("checks id format", () => {
    for (const id of ["App", "-app", "", "a_b", "a".repeat(64)]) {
      expect(errorsFor((c) => (c.services[0].id = id))).toEqual([expect.stringMatching(/^services\[0\]\.id: must be 1-63/)]);
    }
    expect(errorsFor((c) => (c.services[0].id = "a".repeat(63)))).toEqual([]);
    expect(errorsFor((c) => (c.services[0].checks[0].id = "Home"))).toEqual([expect.stringMatching(/^services\[0\]\.checks\[0\]\.id: must be/)]);
  });

  it("requires unique service ids and check ids within a service", () => {
    expect(errorsFor((c) => c.services.push({ id: "app", name: "Again", checks: [{ id: "x", type: "tcp", host: "h", port: 1 }] }))).toEqual([
      'services[1].id: "app" is already used by services[0]',
    ]);
    expect(errorsFor((c) => c.services[0].checks.push({ id: "home", type: "tcp", host: "h", port: 1 }))).toEqual([
      'services[0].checks[1].id: "home" is already used by services[0].checks[0]',
    ]);
    // The same check id in two services is fine.
    expect(errorsFor((c) => c.services.push({ id: "b", name: "B", checks: [{ id: "home", type: "tcp", host: "h", port: 1 }] }))).toEqual([]);
  });

  it("requires container names to be unique across services and valid for Docker", () => {
    expect(errorsFor((c) => c.services.push({ id: "b", name: "B", containers: [{ name: "app-web", role: "web" }] }))).toEqual([
      'services[1].containers[0].name: "app-web" is already used by services[0].containers[0]',
    ]);
    for (const name of ["-x", "a", "a b", "a/b", ""]) {
      expect(errorsFor((c) => (c.services[0].containers[0].name = name))).toEqual([expect.stringMatching(/containers\[0\]\.name: must be a Docker container name/)]);
    }
    expect(errorsFor((c) => (c.services[0].containers[0].name = "obsy_obsy.1-x"))).toEqual([]);
    expect(errorsFor((c) => (c.services[0].containers[0].role = "db"))).toEqual(['services[0].containers[0].role: must be "web", "worker" or "other"']);
  });

  it("needs at least one container or one check", () => {
    expect(errorsFor((c) => (c.services[0] = { id: "app", name: "App" }))).toEqual(["services[0]: needs at least one container or one check"]);
    expect(errorsFor((c) => (c.services[0] = { id: "app", name: "App", containers: [], checks: [] }))).toEqual(["services[0]: needs at least one container or one check"]);
    expect(errorsFor((c) => delete c.services[0].checks)).toEqual([]);
    expect(errorsFor((c) => delete c.services[0].containers)).toEqual([]);
  });

  it("checks http urls, methods and expectations", () => {
    expect(errorsFor((c) => (c.services[0].checks[0].url = "ftp://x/"))).toEqual(["services[0].checks[0].url: must be an http(s) URL"]);
    expect(errorsFor((c) => (c.services[0].checks[0].url = "not a url"))).toEqual(["services[0].checks[0].url: must be an http(s) URL"]);
    expect(errorsFor((c) => (c.services[0].checks[0].method = "POST"))).toEqual(['services[0].checks[0].method: must be "GET" or "HEAD"']);
    expect(errorsFor((c) => (c.services[0].checks[0].expect = { status: [299, 200] }))).toEqual([expect.stringMatching(/expect\.status: the first code/)]);
    expect(errorsFor((c) => (c.services[0].checks[0].expect = { status: [200] }))).toEqual([expect.stringMatching(/expect\.status: must be a range/)]);
    expect(errorsFor((c) => (c.services[0].checks[0].expect = { maxResponseMs: 0 }))).toEqual([expect.stringMatching(/expect\.maxResponseMs/)]);
    expect(errorsFor((c) => (c.services[0].checks[0].expect = { bodyContains: 5 }))).toEqual([expect.stringMatching(/expect\.bodyContains/)]);
    expect(errorsFor((c) => (c.services[0].checks[0].expect = { bodyContains: null, status: [200, 399], maxResponseMs: 100 }))).toEqual([]);
    expect(errorsFor((c) => (c.services[0].checks[0].type = "ping"))).toEqual(['services[0].checks[0].type: must be "http" or "tcp"']);
  });

  it("checks tcp host and port 1-65535", () => {
    const tcp = (port: unknown) => (c: any) => (c.services[0].checks[0] = { id: "db", type: "tcp", host: "host.docker.internal", port });
    expect(errorsFor(tcp(5432))).toEqual([]);
    expect(errorsFor(tcp(65535))).toEqual([]);
    for (const port of [0, 65536, 80.5, "80", undefined]) {
      expect(errorsFor(tcp(port))).toEqual(["services[0].checks[0].port: must be a whole number from 1 to 65535"]);
    }
    expect(errorsFor((c) => (c.services[0].checks[0] = { id: "db", type: "tcp", host: "", port: 1 }))).toEqual([expect.stringMatching(/\.host: must be/)]);
    expect(errorsFor((c) => (c.services[0].port = 70000))).toEqual(["services[0].port: must be a whole number from 1 to 65535"]);
  });

  it("requires intervals of at least 10s and timeouts shorter than the interval", () => {
    const check = (fields: object) => (c: any) => Object.assign(c.services[0].checks[0], fields);
    expect(errorsFor(check({ interval: "10s", timeout: "9s" }))).toEqual([]);
    expect(errorsFor(check({ interval: "9s" }))).toEqual(["services[0].checks[0].interval: must be at least 10s"]);
    expect(errorsFor(check({ interval: "soon" }))).toEqual([expect.stringMatching(/\.interval: must be a duration/)]);
    expect(errorsFor(check({ timeout: "60s" }))).toEqual(["services[0].checks[0].timeout: must be shorter than the interval (60s)"]);
    expect(errorsFor(check({ interval: "10s" }))).toEqual([]);
    expect(errorsFor(check({ interval: "10s", timeout: "10s" }))).toEqual([expect.stringMatching(/timeout: must be shorter than the interval \(10s\)/)]);
    expect(errorsFor(check({ timeout: 5 }))).toEqual([expect.stringMatching(/\.timeout: must be a duration/)]);
  });

  it("checks name, accent and flag types", () => {
    expect(errorsFor((c) => (c.services[0].name = " "))).toEqual(["services[0].name: must be a non-empty string"]);
    expect(errorsFor((c) => (c.services[0].accent = "Violet!"))).toEqual([expect.stringMatching(/accent/)]);
    expect(errorsFor((c) => (c.services[0].alerts = { mute: "yes" }))).toEqual(["services[0].alerts.mute: must be true or false"]);
    expect(errorsFor((c) => (c.services[0].logs = []))).toEqual(["services[0].logs: must be an object"]);
  });

  it("reports every problem at once", () => {
    expect(errorsFor((c) => {
      c.services[0].id = "X";
      c.services[0].checks[0].url = "nope";
    })).toHaveLength(2);
  });
});

describe("JSON syntax errors", () => {
  it("reports line and column", () => {
    const text = '{\n  "version": 2,\n  "services": [\n    { "id": "a", }\n  ]\n}';
    const result = parseServicesConfig(text);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toMatch(/^line 4, column 18: /);
  });

  it.each([
    ['{"a":1,}', 1, 8],
    ['{"a":1', 1, 7],
    ['{\n "a": tru\n}', 2, 10],
    ['{"a": "x\ny"}', 1, 9],
    ["[1] x", 1, 5],
    ["", 1, 1],
    ['{\n  "a": 1\n  "b": 2\n}', 3, 3],
    ['{"a": 01}', 1, 8],
  ])("locates the error in %j at line %i, column %i", (text, line, column) => {
    const result = parseJson(text);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect({ line: result.line, column: result.column }).toEqual({ line, column });
      expect(result.error).not.toMatch(/position|is not valid JSON/);
    }
  });

  it("finds the same offset as V8 where V8 reports one", () => {
    for (const text of ['{"a":1,}', '{"a" 1}', "[1,]", '{"a":[1 2]}', "\n\n  {x}"]) {
      let reported = -1;
      try {
        JSON.parse(text);
      } catch (error) {
        reported = Number(/at position (\d+)/.exec((error as Error).message)?.[1] ?? -1);
      }
      if (reported >= 0) expect(findSyntaxErrorOffset(text)).toBe(reported);
    }
  });

  it("ignores a BOM and computes line/column from offsets", () => {
    expect(parseJson('﻿{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(lineColumnAt("ab\ncd", 4)).toEqual({ line: 2, column: 2 });
  });
});
