// The Linux load readings (#1242): /proc and /sys, with the cgroup v2 limits of a container. A root folder can be passed in, so tests use fake ones.
// On its own (imports types only): the governor reads it, and it must not pull in the server.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import type { CpuTimes, Sample } from "../ops/governor.js";

const read = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** "avg10=1.50 avg60=0.40" of the `some` or `full` line of a pressure file (PSI). */
export function parsePressure(text: string | undefined): { some: { avg10: number; avg60: number }; full?: { avg10: number; avg60: number } } | undefined {
  if (!text) return undefined;
  const line = (kind: string) => {
    const m = new RegExp(`^${kind}\\s+avg10=([\\d.]+)\\s+avg60=([\\d.]+)`, "m").exec(text);
    return m ? { avg10: Number(m[1]), avg60: Number(m[2]) } : undefined;
  };
  const some = line("some");
  const full = line("full");
  return some ? { some, ...(full ? { full } : {}) } : undefined;
}

/** Memory in kB by name from /proc/meminfo. */
export function parseMeminfo(text: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of (text ?? "").matchAll(/^(\w+):\s+(\d+)/gm)) out[m[1]!] = Number(m[2]);
  return out;
}

/** The cores a cgroup v2 CPU quota allows ("max 100000" or "300000 100000"); undefined: no quota. */
export function cpuQuota(text: string | undefined): number | undefined {
  const m = /^(\d+)\s+(\d+)/.exec(text ?? "");
  return m && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : undefined;
}

const cgNumber = (text: string | undefined): number | undefined => {
  const n = Number((text ?? "").trim());
  return /^\d+$/.test((text ?? "").trim()) && Number.isFinite(n) ? n : undefined; // "max" is no number
};

/**
 * Memory pressure on the scale of macOS: 1 normal, 2 warning, 4 critical. From the pressure stall information when the kernel has it
 * (the cgroup's own file in a container): tasks fully stalled on memory for 10% of the last minute is critical, some stalled for 10% is a
 * warning. Else, or besides, from the memory left: under 3% is critical, under 10% a warning. undefined: neither source exists.
 */
export function memoryPressure(psi: ReturnType<typeof parsePressure>, availablePct: number | undefined): number | undefined {
  let level: number | undefined;
  if (psi) level = (psi.full?.avg60 ?? 0) >= 10 ? 4 : psi.some.avg60 >= 10 ? 2 : 1;
  if (availablePct !== undefined) level = Math.max(level ?? 1, availablePct < 3 ? 4 : availablePct < 10 ? 2 : 1);
  return level;
}

/** Why a thermal zone counts as throttled: it reached its passive, hot or critical trip point; undefined for none. */
export function thermalReason(root: string): { found: boolean; throttled?: string } {
  const base = join(root, "sys/class/thermal");
  let zones: string[] = [];
  try {
    zones = readdirSync(base).filter((n) => /^thermal_zone\d+$/.test(n));
  } catch {
    return { found: false };
  }
  let found = false;
  for (const z of zones) {
    const temp = cgNumber(read(join(base, z, "temp")));
    if (temp === undefined) continue;
    found = true;
    for (let i = 0; i < 20; i++) {
      const type = read(join(base, z, `trip_point_${i}_type`))?.trim();
      const limit = cgNumber(read(join(base, z, `trip_point_${i}_temp`)));
      if (type === undefined || limit === undefined) continue;
      if (/^(passive|hot|critical)$/.test(type) && limit > 0 && temp >= limit) return { found, throttled: `throttled: thermal zone ${z.slice(12)} at ${Math.round(temp / 1000)} °C (${type} limit ${Math.round(limit / 1000)} °C)` };
    }
  }
  return { found };
}

/**
 * The cgroup folders that can hold limits for this process, the nearest first: its own (`0::/docker/<id>/init.scope` in /proc/self/cgroup, below
 * the cgroup mount; a private cgroup namespace shows "/") and each folder above it up to the mount. The mount itself is the last.
 */
export function cgroupDirs(root: string): string[] {
  const mount = join(root, "sys/fs/cgroup");
  const path = /^0::(\/.*)$/m.exec(read(join(root, "proc/self/cgroup")) ?? "")?.[1];
  const parts = path && !path.includes("..") ? path.split("/").filter(Boolean) : [];
  const dirs: string[] = [];
  for (let n = parts.length; n >= 0; n--) {
    const d = join(mount, ...parts.slice(0, n));
    if (existsSync(d)) dirs.push(d);
  }
  return dirs.length ? dirs : [mount];
}

/** The whole-machine load readings from `<root>/proc` and `<root>/sys`; root is "/" on a real machine. Never throws. */
export function linuxSample(root = "/", host: { cores?: number } = {}): Sample {
  const p = (...parts: string[]) => join(root, ...parts);
  // the load average is the machine's, also inside a container: divide it by the machine's cores, not by the container's limit
  const stat = read(p("proc/stat")) ?? "";
  const hostCores = host.cores ?? ([...stat.matchAll(/^cpu\d+\s/gm)].length || availableParallelism());
  const dirs = cgroupDirs(root);
  const inCgroup = existsSync(p("sys/fs/cgroup/cgroup.controllers"));
  // a container: its CPU quota and memory limit count, not the machine's; the nearest folder that sets one holds it
  const cpuDir = inCgroup ? dirs.find((d) => cpuQuota(read(join(d, "cpu.max"))) !== undefined) : undefined;
  const memDir = inCgroup ? dirs.find((d) => cgNumber(read(join(d, "memory.max"))) !== undefined) : undefined;
  const cg = dirs[0]!;
  const quota = cpuDir ? cpuQuota(read(join(cpuDir, "cpu.max"))) : undefined;
  const cores = Math.max(1, quota !== undefined && quota < hostCores ? Math.ceil(quota) : hostCores);
  const [l1, l5, l15] = (read(p("proc/loadavg")) ?? "").split(/\s+/).map(Number);
  const per = (n: number | undefined) => (Number.isFinite(n) ? n! / hostCores : 0);
  // the CPU: the container's own use of its quota, else the counters of all cores
  let cpu: CpuTimes | undefined;
  const usage = /^usage_usec\s+(\d+)/m.exec(read(join(cpuDir ?? cg, "cpu.stat")) ?? "")?.[1];
  const uptime = Number((read(p("proc/uptime")) ?? "").split(/\s+/)[0]);
  if (quota !== undefined && quota < hostCores && usage !== undefined && Number.isFinite(uptime)) {
    const total = cores * uptime * 1000;
    cpu = { idle: Math.max(0, total - Number(usage) / 1000), total };
  } else {
    const m = /^cpu\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)(?:\s+(\d+))?(?:\s+(\d+))?(?:\s+(\d+))?/m.exec(stat);
    if (m) {
      const n = m.slice(1).map((x) => Number(x ?? 0));
      const idle = n[3]! + n[4]!; // idle and iowait
      cpu = { idle, total: n.reduce((a, b) => a + b, 0) };
    }
  }
  // memory: the cgroup's limit when there is one, else the machine's
  const mem = parseMeminfo(read(p("proc/meminfo")));
  const limit = memDir ? cgNumber(read(join(memDir, "memory.max"))) : undefined;
  const current = memDir ? cgNumber(read(join(memDir, "memory.current"))) : undefined;
  let availablePct: number | undefined;
  if (limit !== undefined && current !== undefined && limit > 0) availablePct = (Math.max(0, limit - current) / limit) * 100;
  else if (mem.MemTotal && mem.MemAvailable !== undefined) availablePct = (mem.MemAvailable / mem.MemTotal) * 100;
  const psi = parsePressure(read(join(memDir ?? cg, "memory.pressure"))) ?? parsePressure(read(p("proc/pressure/memory")));
  const pressure = memoryPressure(psi, availablePct);
  // swap: what the cgroup uses, else the machine's
  const cgSwap = inCgroup ? cgNumber(read(join(memDir ?? cg, "memory.swap.current"))) : undefined;
  const swapMb = cgSwap !== undefined ? cgSwap / 1048576 : mem.SwapTotal !== undefined && mem.SwapFree !== undefined ? (mem.SwapTotal - mem.SwapFree) / 1024 : undefined;
  const thermal = thermalReason(root);
  const unmeasured = [...(pressure === undefined ? ["memory pressure"] : []), ...(swapMb === undefined ? ["swap"] : []), ...(thermal.found ? [] : ["thermal state"])];
  return {
    load1: per(l1),
    load5: per(l5),
    load15: per(l15),
    pressure: pressure ?? 1,
    cores,
    ...(cpu ? { cpu } : {}),
    ...(swapMb !== undefined ? { swapMb } : {}),
    ...(thermal.throttled ? { throttled: thermal.throttled } : {}),
    ...(unmeasured.length ? { unmeasured } : {}),
  };
}
