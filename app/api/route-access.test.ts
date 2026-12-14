// The access matrix of every route handler under app/api: each exported method of each route.ts must be listed
// below, so a new route (or method) cannot skip its guard silently. A guard that lets the request through is
// recorded and the handler is stopped right there (no Docker, no restart, no config write, no notification).
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const passed = vi.hoisted(() => ({ value: false }));
class GuardPassed extends Error {}

vi.mock("@/lib/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth")>();
  const stopIfOk = <T extends { ok: boolean }>(result: T): T => {
    if (result.ok) {
      passed.value = true;
      throw new GuardPassed("guard passed");
    }
    return result;
  };
  return {
    ...real,
    checkReadAccess: (...args: Parameters<typeof real.checkReadAccess>) => stopIfOk(real.checkReadAccess(...args)),
    checkWriteAccess: (...args: Parameters<typeof real.checkWriteAccess>) => stopIfOk(real.checkWriteAccess(...args)),
    rejectBearer: (...args: Parameters<typeof real.rejectBearer>) => stopIfOk(real.rejectBearer(...args)),
    bearerMatches: (...args: Parameters<typeof real.bearerMatches>) => {
      const ok = real.bearerMatches(...args);
      if (ok) {
        passed.value = true;
        throw new GuardPassed("guard passed");
      }
      return ok;
    },
  };
});

type Kind = { guard: "read" } | { guard: "browser" } | { guard: "write"; action: string } | { guard: "ai" };
const read: Kind = { guard: "read" };
const browser: Kind = { guard: "browser" };
const write = (action: string): Kind => ({ guard: "write", action });
const services = write("services-write");

/** "<route path> <METHOD>" for every handler. Add new routes here with the guard they must have. */
const MATRIX: Record<string, Kind> = {
  "alerts GET": read,
  "alerts/config PUT": write("alerts-config"),
  "alerts/events GET": read,
  "alerts/events POST": { guard: "ai" },
  "alerts/events/[id]/ack POST": write("alerts-ack"),
  "alerts/mutes POST": write("alerts-mute"),
  "alerts/mutes DELETE": write("alerts-mute"),
  "alerts/rules POST": write("alerts-rule"),
  "alerts/rules/[ruleId] DELETE": write("alerts-rule"),
  "alerts/rules/[ruleId]/override POST": write("alerts-override"),
  "alerts/test POST": write("alerts-test"),
  "apps/[id]/restart POST": write("restart"),
  "history GET": read,
  "logs GET": read,
  "logs HEAD": read,
  "logs/metrics GET": read,
  "logs/metrics HEAD": read,
  "logs/stream GET": read,
  "logs/stream HEAD": read,
  "metrics GET": read,
  "services GET": browser,
  "services POST": services,
  "services/discover GET": browser,
  "services/reorder POST": services,
  "services/validate POST": browser,
  "services/[id] PUT": services,
  "services/[id] DELETE": services,
  "services/[id]/checks POST": services,
  "services/[id]/checks/[checkId] PUT": services,
  "services/[id]/checks/[checkId] DELETE": services,
  "settings GET": browser,
  "settings/telegram PUT": write("settings-telegram"),
  "status GET": read,
};

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
const API_DIR = path.join(__dirname);
const TOKENS = { OBSY_API_TOKEN: "read-token-value", OBSY_AI_TOKEN: "ai-token-value" };

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return routeFiles(full);
    return name === "route.ts" ? [full] : [];
  });
}

type Caller = "browser" | "read token" | "AI token" | "wrong token" | "read token (lowercase scheme)";
const AUTH: Record<Caller, string | null> = {
  browser: null,
  "read token": `Bearer ${TOKENS.OBSY_API_TOKEN}`,
  "read token (lowercase scheme)": `bearer ${TOKENS.OBSY_API_TOKEN}`,
  "AI token": `Bearer ${TOKENS.OBSY_AI_TOKEN}`,
  "wrong token": "Bearer not-a-token",
};

/** "pass" (the guard let it through) or the status the guard answered. */
function expected(kind: Kind, caller: Caller): "pass" | number {
  const bearer = caller !== "browser";
  switch (kind.guard) {
    case "read":
      return caller === "browser" || caller.startsWith("read token") ? "pass" : 401;
    case "browser":
      return bearer ? 403 : "pass";
    case "write":
      return bearer ? 403 : "pass";
    case "ai":
      return caller === "AI token" ? "pass" : 401;
  }
}

const saved = { ...process.env };
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "obsy-route-access-"));
  for (const key of Object.keys(process.env)) if (key.startsWith("TELEGRAM_") || key.startsWith("OBSY_")) delete process.env[key];
  Object.assign(process.env, TOKENS, { OBSY_CONFIG_DIR: dir });
});
afterAll(() => {
  process.env = { ...saved };
  rmSync(dir, { recursive: true, force: true });
});

const files = routeFiles(API_DIR);
const handlers: { key: string; handler: (request: Request, context: unknown) => Promise<Response> | Response }[] = [];

describe("API route access matrix", () => {
  beforeAll(async () => {
    for (const file of files) {
      const mod = (await import(file)) as Record<string, unknown>;
      const route = path.relative(API_DIR, path.dirname(file)).split(path.sep).join("/") || ".";
      for (const method of METHODS) if (typeof mod[method] === "function") handlers.push({ key: `${route} ${method}`, handler: mod[method] as never });
    }
  });

  it("lists exactly the handlers that exist", () => {
    expect(files.length).toBeGreaterThan(20);
    expect(handlers.map((h) => h.key).sort()).toEqual(Object.keys(MATRIX).sort());
  });

  const setups = [
    { name: "both tokens set", env: TOKENS, callers: Object.keys(AUTH) as Caller[] },
    // Without OBSY_API_TOKEN no bearer reads anything (the AI token is still not a read token).
    { name: "only OBSY_AI_TOKEN set", env: { OBSY_AI_TOKEN: TOKENS.OBSY_AI_TOKEN }, callers: ["browser", "AI token", "wrong token"] as Caller[] },
  ];
  for (const setup of setups) for (const caller of setup.callers) {
    it(`${setup.name}, ${caller}: every handler answers as its guard requires`, async () => {
      delete process.env.OBSY_API_TOKEN;
      delete process.env.OBSY_AI_TOKEN;
      Object.assign(process.env, setup.env);
      const outcomes: Record<string, "pass" | number> = {};
      const wanted: Record<string, "pass" | number> = {};
      for (const { key, handler } of handlers) {
        const kind = MATRIX[key];
        const method = key.split(" ")[1];
        const headers: Record<string, string> = { "content-type": "application/json" };
        // Writes get the right action header (and the owner check is off), so a token is refused for being a token.
        if (kind.guard === "write") headers["x-obsy-action"] = kind.action;
        if (AUTH[caller]) headers.authorization = AUTH[caller]!;
        const body = method === "GET" || method === "HEAD" ? undefined : "{}";
        passed.value = false;
        let outcome: "pass" | number;
        try {
          const response = await handler(new Request(`http://obsy.test/api/${key.split(" ")[0]}`, { method, headers, body }), { params: Promise.resolve({ id: "x", checkId: "y", ruleId: "z" }) });
          outcome = passed.value ? "pass" : response.status;
        } catch (error) {
          if (!(error instanceof GuardPassed) && !passed.value) throw error;
          outcome = "pass";
        }
        outcomes[key] = outcome;
        wanted[key] = expected(kind, caller);
      }
      expect(outcomes).toEqual(wanted);
    });
  }
});
