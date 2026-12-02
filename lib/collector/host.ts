// Host metrics from /proc (CPU, memory, network, load), statfs (disk) and the process table.
// Stateful: CPU, network and per-process CPU are rates between two consecutive samples.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { ProcessMetrics, SystemMetrics } from "./snapshot";

const execFileAsync = promisify(execFile);

export type CpuSample = { idle: number; total: number };
type NetworkSample = { rx: number; tx: number; at: number };
type ProcessCpuSample = { cpuTime: number; startTime: number };
type ProcessSample = { total: number; at: number; processes: Map<number, ProcessCpuSample> };

export type HostSamplerOptions = {
  /** Defaults to `OBSY_PROC_PATH` or `/proc`. */
  procRoot?: string;
  /** Defaults to `OBSY_DISK_PATH` or `/`. */
  diskPath?: string;
  now?: () => number;
};

export type HostReading = {
  system: SystemMetrics;
  /** false on the first reading: CPU is a load-average estimate and network rates are 0, so it isn't history-worthy. */
  rated: boolean;
};

/** A per-process CPU baseline older than this is discarded rather than averaged over (the UI was closed). */
const PROCESS_BASELINE_MAX_AGE_MS = 60_000;
const TOP_PROCESSES = 8;

export function numberOrZero(value: string | undefined) {
  const parsed = Number.parseFloat(value ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function selectTopProcesses(processes: ProcessMetrics[]) {
  const topByCpu = [...processes].sort((a, b) => b.cpuPercent - a.cpuPercent).slice(0, TOP_PROCESSES);
  const topByMemory = [...processes].sort((a, b) => b.memoryBytes - a.memoryBytes).slice(0, TOP_PROCESSES);
  return [...new Map([...topByCpu, ...topByMemory].map((process) => [process.pid, process])).values()];
}

async function readPsProcessMetrics(memoryTotalBytes: number) {
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,pcpu=,rss=,comm="], { timeout: 2500 });
    const processes = stdout.split("\n").reduce<ProcessMetrics[]>((result, line) => {
      const match = line.trim().match(/^(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/);
      if (!match) return result;
      const memoryBytes = Number.parseInt(match[3], 10) * 1024;
      result.push({
        pid: Number.parseInt(match[1], 10),
        name: match[4],
        command: match[4],
        cpuPercent: numberOrZero(match[2]),
        memoryBytes,
        memoryPercent: memoryTotalBytes ? (memoryBytes / memoryTotalBytes) * 100 : 0,
      });
      return result;
    }, []);
    return selectTopProcesses(processes);
  } catch {
    return [];
  }
}

export function createHostSampler(options: HostSamplerOptions = {}) {
  const procRoot = options.procRoot ?? process.env.OBSY_PROC_PATH ?? "/proc";
  const diskPath = options.diskPath ?? process.env.OBSY_DISK_PATH ?? "/";
  const now = options.now ?? Date.now;
  const cpuCount = () => os.cpus().length || 1;

  let previousCpuSample: CpuSample | undefined;
  let previousNetworkSample: NetworkSample | undefined;
  let previousProcessSample: ProcessSample | undefined;

  function readCpuSample(): CpuSample {
    try {
      const firstLine = fs.readFileSync(/* turbopackIgnore: true */ path.join(procRoot, "stat"), "utf8").split("\n")[0];
      const values = firstLine.trim().split(/\s+/).slice(1).map(Number);
      const idle = (values[3] ?? 0) + (values[4] ?? 0);
      return { idle, total: values.reduce((sum, value) => sum + value, 0) };
    } catch {
      const loadAverage = os.loadavg()[0] ?? 0;
      return { idle: 0, total: Math.max(1, loadAverage * cpuCount()) };
    }
  }

  function getCpuPercent(current: CpuSample) {
    const previous = previousCpuSample;
    previousCpuSample = current;
    if (!previous) {
      return Math.min(99, ((os.loadavg()[0] ?? 0) / Math.max(1, os.cpus().length)) * 100);
    }
    const totalDelta = current.total - previous.total;
    const idleDelta = current.idle - previous.idle;
    if (totalDelta <= 0) return 0;
    return Math.max(0, Math.min(100, ((totalDelta - idleDelta) / totalDelta) * 100));
  }

  function readNetworkTotals() {
    try {
      const rows = fs.readFileSync(/* turbopackIgnore: true */ path.join(procRoot, "net/dev"), "utf8").split("\n").slice(2);
      return rows.reduce(
        (totals, row) => {
          const [interfaceName, stats] = row.split(":");
          if (!stats || interfaceName.trim() === "lo") return totals;
          const values = stats.trim().split(/\s+/).map(Number);
          return { rx: totals.rx + (values[0] || 0), tx: totals.tx + (values[8] || 0) };
        },
        { rx: 0, tx: 0 },
      );
    } catch {
      return { rx: 0, tx: 0 };
    }
  }

  function getNetworkRate() {
    const current = readNetworkTotals();
    const at = now();
    const previous = previousNetworkSample;
    previousNetworkSample = { ...current, at };
    if (!previous) return { rx: 0, tx: 0 };
    const elapsedSeconds = Math.max(1, (at - previous.at) / 1000);
    return {
      rx: Math.max(0, (current.rx - previous.rx) / elapsedSeconds),
      tx: Math.max(0, (current.tx - previous.tx) / elapsedSeconds),
    };
  }

  function getMemoryUsage() {
    try {
      const entries = fs.readFileSync(/* turbopackIgnore: true */ path.join(procRoot, "meminfo"), "utf8").split("\n");
      const values = new Map(entries.map((entry) => {
        const [key, rawValue = ""] = entry.split(":");
        return [key, Number.parseFloat(rawValue) * 1024];
      }));
      const total = values.get("MemTotal") ?? 0;
      const available = values.get("MemAvailable") ?? values.get("MemFree") ?? 0;
      if (total > 0) return { total, used: Math.max(0, total - available) };
    } catch {
      // Fall back to the Node process view when /proc is unavailable.
    }
    const total = os.totalmem();
    return { total, used: total - os.freemem() };
  }

  function getDiskUsage() {
    try {
      const stats = fs.statfsSync(/* turbopackIgnore: true */ diskPath);
      const blockSize = Number(stats.bsize);
      const total = Number(stats.blocks) * blockSize;
      const free = Number(stats.bfree) * blockSize;
      return { used: Math.max(0, total - free), total };
    } catch {
      return { used: 0, total: 0 };
    }
  }

  function readProcessStat(pid: number) {
    try {
      const raw = fs.readFileSync(/* turbopackIgnore: true */ path.join(procRoot, String(pid), "stat"), "utf8").trim();
      const match = raw.match(/^\d+ \((.*)\) [A-Z?] (.+)$/);
      if (!match) return null;
      const values = match[2].split(/\s+/).map(Number);
      const cpuTime = (values[10] ?? 0) + (values[11] ?? 0);
      const startTime = values[19] ?? 0;
      if (!Number.isFinite(cpuTime) || !Number.isFinite(startTime)) return null;
      return { name: match[1], cpuTime, startTime };
    } catch {
      return null;
    }
  }

  function readProcessMemory(pid: number) {
    try {
      const status = fs.readFileSync(/* turbopackIgnore: true */ path.join(procRoot, String(pid), "status"), "utf8");
      const match = status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
      return match ? Number.parseInt(match[1], 10) * 1024 : 0;
    } catch {
      return 0;
    }
  }

  function readProcessCommand(pid: number, fallback: string) {
    try {
      const command = fs.readFileSync(/* turbopackIgnore: true */ path.join(procRoot, String(pid), "cmdline"), "utf8").replaceAll("\0", " ").trim();
      return command || fallback;
    } catch {
      return fallback;
    }
  }

  return {
    /** CPU, memory, network rate, disk and load. Call about every 15 s. */
    read(): HostReading {
      const rated = previousCpuSample !== undefined && previousNetworkSample !== undefined;
      const cpuSample = readCpuSample();
      const cpuPercent = getCpuPercent(cpuSample);
      const networkRate = getNetworkRate();
      const memory = getMemoryUsage();
      const disk = getDiskUsage();
      return {
        rated,
        system: {
          cpuPercent,
          cpuCores: os.cpus().length,
          loadAverage: os.loadavg()[0] ?? 0,
          memoryUsedBytes: memory.used,
          memoryTotalBytes: memory.total,
          memoryPercent: memory.total ? (memory.used / memory.total) * 100 : 0,
          networkRxBytesPerSecond: networkRate.rx,
          networkTxBytesPerSecond: networkRate.tx,
          diskUsedBytes: disk.used,
          diskTotalBytes: disk.total,
          diskPercent: disk.total ? (disk.used / disk.total) * 100 : 0,
        },
      };
    },

    /**
     * The top processes by CPU and by memory. CPU is relative to the previous call (0 on the first one, or when
     * the previous call is over a minute old). Reads its own CPU total, so it can run at any point of a cycle.
     */
    async processes(memoryTotalBytes: number): Promise<ProcessMetrics[]> {
      const cpuSample = readCpuSample();
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(/* turbopackIgnore: true */ procRoot, { withFileTypes: true });
      } catch {
        return readPsProcessMetrics(memoryTotalBytes);
      }

      const at = now();
      const baseline = previousProcessSample && at - previousProcessSample.at <= PROCESS_BASELINE_MAX_AGE_MS ? previousProcessSample : undefined;
      const totalDelta = cpuSample.total - (baseline?.total ?? cpuSample.total);
      const cpuTimes = new Map<number, ProcessCpuSample>();

      const processes = entries.reduce<ProcessMetrics[]>((result, entry) => {
        if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) return result;
        const pid = Number.parseInt(entry.name, 10);
        const stat = readProcessStat(pid);
        if (!stat) return result;
        cpuTimes.set(pid, { cpuTime: stat.cpuTime, startTime: stat.startTime });

        const previous = baseline?.processes.get(pid);
        const processDelta = previous && previous.startTime === stat.startTime ? stat.cpuTime - previous.cpuTime : 0;
        const cpuPercent = totalDelta > 0 ? Math.max(0, (processDelta / totalDelta) * cpuCount() * 100) : 0;
        const memoryBytes = readProcessMemory(pid);

        result.push({
          pid,
          name: stat.name,
          command: "",
          cpuPercent,
          memoryBytes,
          memoryPercent: memoryTotalBytes ? (memoryBytes / memoryTotalBytes) * 100 : 0,
        });
        return result;
      }, []);

      previousProcessSample = { total: cpuSample.total, at, processes: cpuTimes };
      // Command lines are read only for the processes that are shown.
      return selectTopProcesses(processes).map((process) => ({ ...process, command: readProcessCommand(process.pid, process.name) }));
    },
  };
}

export type HostSampler = ReturnType<typeof createHostSampler>;
