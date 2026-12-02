import { describe, expect, it } from "vitest";
import { checkReadAccess, checkWriteAccess, writeAccessStatus } from "./auth";

function request(headers: Record<string, string>) {
  return new Request("http://127.0.0.1/api/x", { method: "POST", headers });
}

describe("checkWriteAccess", () => {
  it("rejects a request without the action header", async () => {
    const result = checkWriteAccess(request({}), "restart", {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(400);
  });

  it("rejects the header for a different action", () => {
    expect(checkWriteAccess(request({ "x-obsy-action": "mute" }), "restart", {}).ok).toBe(false);
  });

  it("allows any caller when no owner is configured", () => {
    expect(checkWriteAccess(request({ "x-obsy-action": "restart" }), "restart", {})).toEqual({ ok: true, login: null });
  });

  it("requires the owner's Tailscale login when OBSY_OWNER_LOGIN is set", () => {
    const env = { OBSY_OWNER_LOGIN: "Me@GitHub" };
    const missing = checkWriteAccess(request({ "x-obsy-action": "restart" }), "restart", env);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.response.status).toBe(403);
    expect(checkWriteAccess(request({ "x-obsy-action": "restart", "Tailscale-User-Login": "someone@github" }), "restart", env).ok).toBe(false);
    expect(checkWriteAccess(request({ "x-obsy-action": "restart", "Tailscale-User-Login": "me@github" }), "restart", env)).toEqual({ ok: true, login: "me@github" });
  });

  it("reports whether writes are restricted", () => {
    expect(writeAccessStatus({})).toEqual({ ownerRestricted: false });
    expect(writeAccessStatus({ OBSY_OWNER_LOGIN: " x " })).toEqual({ ownerRestricted: true });
  });
});

describe("checkReadAccess", () => {
  const get = (headers: Record<string, string> = {}) => new Request("http://127.0.0.1/api/status", { headers });
  const code = (r: ReturnType<typeof checkReadAccess>) => (r.ok ? 200 : r.response.status);

  it("without a configured token, lets header-less requests through but refuses any Authorization header", () => {
    expect(code(checkReadAccess(get(), {}))).toBe(200);
    expect(code(checkReadAccess(get({ authorization: "Bearer whatever" }), {}))).toBe(401);
    expect(code(checkReadAccess(get({ authorization: "Bearer whatever" }), { OBSY_API_TOKEN: "  " }))).toBe(401);
    expect(code(checkReadAccess(get({ authorization: "Bearer " }), { OBSY_API_TOKEN: "" }))).toBe(401);
  });
  it("lets header-less requests through when a token is configured (browser over Tailscale)", () => {
    expect(code(checkReadAccess(get(), { OBSY_API_TOKEN: "tok" }))).toBe(200);
  });
  it("accepts the right token and rejects wrong, malformed and AI tokens with 401", () => {
    const env = { OBSY_API_TOKEN: "tok", OBSY_AI_TOKEN: "ai" };
    expect(code(checkReadAccess(get({ authorization: "Bearer tok" }), env))).toBe(200);
    expect(code(checkReadAccess(get({ authorization: "bearer tok" }), env))).toBe(200);
    expect(code(checkReadAccess(get({ authorization: "Bearer nope" }), env))).toBe(401);
    expect(code(checkReadAccess(get({ authorization: "Bearer toks" }), env))).toBe(401);
    expect(code(checkReadAccess(get({ authorization: "tok" }), env))).toBe(401);
    expect(code(checkReadAccess(get({ authorization: "Bearer ai" }), env))).toBe(401);
    expect(code(checkReadAccess(get({ authorization: "Bearer   tok  " }), env))).toBe(200);
    expect(code(checkReadAccess(get({ authorization: "Bearer tok tok" }), env))).toBe(401);
    expect(code(checkReadAccess(get({ authorization: "Basic tok" }), env))).toBe(401);
    expect(code(checkReadAccess(get({ authorization: "Bearer" }), env))).toBe(401);
    const twice = new Headers();
    twice.append("authorization", "Bearer tok");
    twice.append("authorization", "Bearer tok");
    expect(code(checkReadAccess(new Request("http://127.0.0.1/api/status", { headers: twice }), env))).toBe(401);
  });
  it("a bearer token never authorizes a write: 403, even with the right action header and token", () => {
    const result = checkWriteAccess(new Request("http://127.0.0.1/api/x", { method: "POST", headers: { "x-obsy-action": "restart", authorization: "Bearer tok" } }), "restart", { OBSY_API_TOKEN: "tok" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(403);
      expect(result.response.json()).resolves.toEqual({ error: "API tokens are read-only" });
    }
  });
});
