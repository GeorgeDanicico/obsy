import { describe, expect, it } from "vitest";
import { checkWriteAccess, writeAccessStatus } from "./auth";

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
