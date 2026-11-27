import { afterEach, describe, expect, it, vi } from "vitest";
import type { DockerRunner } from "./docker";
import { restartApp } from "./restart";
import { testConfig } from "./testing";

const getConfig = async () => testConfig;

afterEach(() => vi.unstubAllEnvs());

describe("restartApp", () => {
  it("restarts the container behind an app id from DashboardMetrics.apps", async () => {
    const calls: string[][] = [];
    const run: DockerRunner = async (args) => {
      calls.push(args);
      return { stdout: "", stderr: "" };
    };
    expect(await restartApp("expense-tracker-worker", { run, getConfig })).toEqual({
      ok: true,
      app: { id: "expense-tracker-worker", serviceId: "expense-tracker", container: "expense-tracker-worker" },
    });
    expect(calls.at(-1)).toEqual(["restart", "--", "expense-tracker-worker"]);
  });

  it("refuses unknown ids, raw container names, disabled restarts and a missing Docker", async () => {
    const run: DockerRunner = vi.fn(async () => ({ stdout: "", stderr: "" }));
    expect(await restartApp("expense-tracker-web", { run, getConfig })).toMatchObject({ ok: false, status: 404 });
    expect(run).not.toHaveBeenCalled();

    const down: DockerRunner = async () => {
      throw new Error("no docker");
    };
    expect(await restartApp("obsy", { run: down, getConfig })).toMatchObject({ ok: false, status: 503 });

    vi.stubEnv("OBSY_DISABLE_RESTART", "true");
    expect(await restartApp("obsy", { run, getConfig })).toMatchObject({ ok: false, status: 403 });
  });

  it("passes Docker's error message through", async () => {
    const run: DockerRunner = async (args) => {
      if (args[0] === "restart") throw Object.assign(new Error("exit 1"), { stderr: "Error: container is dead\n" });
      return { stdout: "", stderr: "" };
    };
    expect(await restartApp("obsy", { run, getConfig })).toEqual({ ok: false, status: 500, error: "Error: container is dead" });
  });
});
