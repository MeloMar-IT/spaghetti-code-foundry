import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cgroupDirs, linuxSample, memoryPressure, parseMeminfo, parsePressure, cpuQuota } from "../src/platform/linux-sample.js";
import { linuxPlatform } from "../src/platform/index.js";
import { desktopCommands, hasDesktopSession, sendDesktop } from "../src/notify.js";
import { IONICE, NICE, priorityPrefix } from "../src/steps/process.js";
import { parseStat, procTable, startText } from "../src/steps/proc-read.js";
import { parsePs } from "../src/steps/proc-tree.js";
import { unmeasuredLine, sample } from "../src/ops/governor.js";
import { runDigest } from "../src/ops/cli.js";
import { partSupport } from "../src/platform/setup.js";

const roots: string[] = [];
afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});
/** A fake machine: `files` are paths below the root. */
const fake = (files: Record<string, string>): string => {
  const root = mkdtempSync(join(tmpdir(), "linux-load-"));
  roots.push(root);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  }
  return root;
};
const MEM = "MemTotal: 8000000 kB\nMemAvailable: 4000000 kB\nSwapTotal: 2097152 kB\nSwapFree: 1048576 kB\n";
const STAT = "cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 1 1 1 1 1 0 0 0 0 0\nbtime 1700000000\n";

describe("linuxSample", () => {
  it("reads load, CPU, memory pressure, swap and thermal state", () => {
    const root = fake({
      "proc/loadavg": "4.00 2.00 1.00 1/200 123\n",
      "proc/stat": STAT,
      "proc/meminfo": MEM,
      "proc/pressure/memory": "some avg10=0.00 avg60=12.50 avg300=1.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n",
      "sys/class/thermal/thermal_zone0/temp": "91000\n",
      "sys/class/thermal/thermal_zone0/trip_point_0_type": "passive\n",
      "sys/class/thermal/thermal_zone0/trip_point_0_temp": "90000\n",
    });
    const s = linuxSample(root, { cores: 4 });
    expect(s).toMatchObject({ load1: 1, load5: 0.5, load15: 0.25, pressure: 2, swapMb: 1024, cores: 4, cpu: { idle: 800, total: 1000 } });
    expect(s.throttled).toMatch(/thermal zone 0 at 91 °C \(passive limit 90 °C\)/);
    expect(s.unmeasured).toBeUndefined();
  });

  it("says what it cannot measure instead of showing zero", () => {
    const s = linuxSample(fake({ "proc/loadavg": "0.10 0.10 0.10 1/1 1\n", "proc/stat": STAT }), { cores: 2 });
    expect(s.unmeasured).toEqual(["memory pressure", "swap", "thermal state"]);
    expect(s.swapMb).toBeUndefined();
    expect(unmeasuredLine(s.unmeasured)).toBe("memory pressure, swap, thermal state: not measured on this system");
  });

  it("respects the cgroup v2 limits of a container", () => {
    const root = fake({
      "proc/loadavg": "1.00 1.00 1.00 1/1 1\n",
      "proc/uptime": "1000.00 900.00\n",
      "proc/meminfo": MEM,
      "sys/fs/cgroup/cgroup.controllers": "cpu memory\n",
      "sys/fs/cgroup/cpu.max": "300000 100000\n",
      "sys/fs/cgroup/cpu.stat": "usage_usec 500000000\n",
      "sys/fs/cgroup/memory.max": "1000000000\n",
      "sys/fs/cgroup/memory.current": "980000000\n",
      "sys/fs/cgroup/memory.swap.current": "52428800\n",
      "sys/fs/cgroup/memory.pressure": "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
    });
    const s = linuxSample(root, { cores: 12 });
    expect(s.cores).toBe(3);
    expect(s.pressure).toBe(4); // 2% of the container's memory is left
    expect(s.swapMb).toBe(50);
    expect(s.cpu).toEqual({ idle: 3_000_000 - 500_000, total: 3_000_000 });
  });

  it("finds the container's own cgroup when the cgroup namespace is the host's", () => {
    const root = fake({
      "proc/loadavg": "1.00 1.00 1.00 1/1 1\n",
      "proc/self/cgroup": "0::/docker/abc/init.scope\n",
      "sys/fs/cgroup/cgroup.controllers": "cpu memory\n",
      "sys/fs/cgroup/docker/abc/cpu.max": "200000 100000\n",
      "sys/fs/cgroup/docker/abc/memory.max": "max\n",
    });
    expect(linuxSample(root, { cores: 8 }).cores).toBe(2);
    expect(cgroupDirs(root)).toEqual([join(root, "sys/fs/cgroup/docker/abc"), join(root, "sys/fs/cgroup/docker"), join(root, "sys/fs/cgroup")]);
  });

  it("does not fail on an empty or missing root", () => {
    expect(linuxSample(join(tmpdir(), "no-such-root"), { cores: 1 }).cores).toBe(1);
    expect(linuxPlatform().load.sample().cores).toBeGreaterThan(0);
    expect(sample({ macProbes: false }).unmeasured).toContain("swap");
  });

  it("reads the parts", () => {
    expect(parsePressure("some avg10=1.50 avg60=0.40 avg300=0 total=1\nfull avg10=0.10 avg60=0.20 avg300=0 total=1")).toEqual({ some: { avg10: 1.5, avg60: 0.4 }, full: { avg10: 0.1, avg60: 0.2 } });
    expect(parsePressure("junk")).toBeUndefined();
    expect(parseMeminfo(MEM).MemTotal).toBe(8000000);
    expect(cpuQuota("max 100000")).toBeUndefined();
    expect(cpuQuota("150000 100000")).toBe(1.5);
    expect(memoryPressure({ some: { avg10: 0, avg60: 1 }, full: { avg10: 0, avg60: 11 } }, 50)).toBe(4);
    expect(memoryPressure(undefined, undefined)).toBeUndefined();
    expect(memoryPressure(undefined, 8)).toBe(2);
  });

  it("the digest and the support table tell it", () => {
    expect(partSupport("linux", "load").level).toBe("full");
    expect(partSupport("linux", "notifications").how).toContain("notify-send");
    const home = fake({ "governor/latest.json": JSON.stringify({ at: new Date().toISOString(), unmeasured: ["swap", "thermal state"] }) });
    const d = runDigest({ runs: [], home, now: new Date() });
    expect(d.text).toContain("swap, thermal state: not measured on this system");
  });
});

describe("priority on Linux", () => {
  it("puts ionice and nice in front", () => {
    const m = { nice: true, taskpolicy: false, ionice: true, current: 0 };
    expect(priorityPrefix("low", m)).toEqual([IONICE, "-c", "2", "-n", "7", NICE, "-n", "5"]);
    expect(priorityPrefix("background", m)).toEqual([IONICE, "-c", "3", NICE, "-n", "15"]);
    expect(priorityPrefix("normal", m)).toEqual([]);
  });
});

describe("desktop notices on Linux", () => {
  const n = { title: "Foundry", message: "- hello", url: "https://x/1" };
  it("uses notify-send, with the link in the text, and never reads a title as an option", () => {
    expect(desktopCommands(n, "linux")).toEqual([{ cmd: "notify-send", args: ["-a", "Spaghetti Code Foundry", "--", "Foundry", "- hello\nhttps://x/1"] }]);
  });
  it("needs a desktop session and fails quietly without one", async () => {
    expect(hasDesktopSession({})).toBe(false);
    expect(hasDesktopSession({ WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
    const calls: string[] = [];
    const run = async (cmd: string) => (calls.push(cmd), "ok" as const);
    expect(await sendDesktop(n, run, "linux", {})).toBe(false);
    expect(calls).toEqual([]);
    expect(await sendDesktop(n, run, "linux", { DISPLAY: ":0" })).toBe(true);
    expect(await sendDesktop(n, async () => "failed", "linux", { DISPLAY: ":0" })).toBe(false);
  });
});

describe("process table from /proc", () => {
  it("reads a stat line with blanks and brackets in the name", () => {
    const line = "42 (my (odd) name) S 7 42 42 0 -1 4194560 100 0 0 0 1 1 0 0 20 0 1 0 12345 1000 100 18446744073709551615";
    expect(parseStat(line)).toEqual({ pid: 42, comm: "my (odd) name", state: "S", ppid: 7, pgid: 42, ticks: 12345 });
    expect(parseStat("garbage")).toBeUndefined();
  });
  it("builds rows that look like those of ps", () => {
    const stat = (pid: number, ppid: number, state: string, ticks: number) => `${pid} (sh) ${state} ${ppid} ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${ticks} 1 1`;
    const root = fake({
      "proc/stat": STAT,
      "proc/10/stat": stat(10, 1, "S", 100),
      "proc/10/cmdline": "sleep\u0000600\u0000",
      "proc/11/stat": stat(11, 10, "Z", 200),
      "proc/11/cmdline": "",
      "proc/self/stat": "ignored",
    });
    const rows = procTable(root)!;
    expect(rows.map((r) => [r.pid, r.ppid, r.pgid, r.command])).toEqual([[10, 1, 10, "sleep 600"], [11, 10, 11, "[sh] <defunct>"]]);
    const start = startText((1700000000 + 1) * 1000);
    expect(rows[0]!.start).toBe(start);
    // the same text as `ps -o lstart` after parsePs collapses it
    expect(parsePs(`10 1 ${start}\n`)).toEqual([{ pid: 10, ppid: 1, start }]);
    expect(procTable(join(tmpdir(), "no-such-root"))).toBeUndefined();
  });
});
