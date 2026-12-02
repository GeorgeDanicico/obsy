import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHostSampler } from "./host";

let proc: string;
let now = 0;

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(proc, file)), { recursive: true });
  fs.writeFileSync(path.join(proc, file), text);
}

function setCpu(busy: number, idle: number) {
  // user nice system idle iowait …
  write("stat", `cpu  ${busy} 0 0 ${idle} 0 0 0 0 0 0\ncpu0 0 0 0 0\n`);
}

function setNet(rx: number, tx: number) {
  write("net/dev", `Inter-|   Receive\n face |bytes\n    lo: 999 0 0 0 0 0 0 0 999 0 0 0 0 0 0 0\n  eth0: ${rx} 0 0 0 0 0 0 0 ${tx} 0 0 0 0 0 0 0\n`);
}

function setProcess(pid: number, name: string, utime: number, rssKb: number) {
  // Fields after "(name) S": ppid … utime is the 12th value after the state.
  const values = Array.from({ length: 22 }, () => 0);
  values[10] = utime;
  values[19] = 1234; // start time
  write(`${pid}/stat`, `${pid} (${name}) S ${values.join(" ")}`);
  write(`${pid}/status`, `Name:\t${name}\nVmRSS:\t   ${rssKb} kB\n`);
  write(`${pid}/cmdline`, `${name}\0--flag\0`);
}

beforeEach(() => {
  proc = fs.mkdtempSync(path.join(os.tmpdir(), "obsy-proc-"));
  now = Date.parse("2026-11-27T12:00:00Z");
  write("meminfo", "MemTotal:       4000 kB\nMemFree:         500 kB\nMemAvailable:   1000 kB\n");
});
afterEach(() => fs.rmSync(proc, { recursive: true, force: true }));

describe("host sampler", () => {
  it("computes CPU and network rates between readings, and marks the first reading as unrated", () => {
    const sampler = createHostSampler({ procRoot: proc, diskPath: proc, now: () => now });
    setCpu(100, 900);
    setNet(1000, 500);
    const first = sampler.read();
    expect(first.rated).toBe(false);
    expect(first.system).toMatchObject({ memoryTotalBytes: 4000 * 1024, memoryUsedBytes: 3000 * 1024, networkRxBytesPerSecond: 0 });

    now += 15_000;
    setCpu(400, 1600); // +300 busy, +700 idle
    setNet(16_000, 2000);
    const second = sampler.read();
    expect(second.rated).toBe(true);
    expect(second.system.cpuPercent).toBeCloseTo(30);
    expect(second.system.networkRxBytesPerSecond).toBe(1000);
    expect(second.system.networkTxBytesPerSecond).toBe(100);
  });

  it("returns top processes with CPU relative to the previous call and command lines", async () => {
    const sampler = createHostSampler({ procRoot: proc, diskPath: proc, now: () => now });
    setCpu(0, 1000);
    setProcess(10, "node", 100, 2048);
    setProcess(11, "sleep", 0, 16);
    sampler.read();
    const first = await sampler.processes(4000 * 1024);
    expect(first.every((p) => p.cpuPercent === 0)).toBe(true);

    now += 15_000;
    setCpu(500, 1500); // total +1000
    setProcess(10, "node", 300, 2048); // +200 ticks
    const second = await sampler.processes(4000 * 1024);
    const node = second.find((p) => p.pid === 10)!;
    expect(node.cpuPercent).toBeCloseTo((200 / 1000) * (os.cpus().length || 1) * 100);
    expect(node).toMatchObject({ name: "node", command: "node --flag", memoryBytes: 2048 * 1024 });
  });
});
