import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeHeartbeat } from "../src/heartbeat.js";
import { macosPlatform, otherPlatform, platformFor } from "../src/platform/index.js";
import { PART_IDS, PartUnavailableError, hasPart, inContainer,partLevel, requirePart, setupName, setupOf, setupParts } from "../src/platform/setup.js";
import { analystCommand, installAnalyst } from "../src/analyst/cli.js";
import { decideWatchdog, runWatchdog } from "../src/ops/watchdog.js";
import { JOBS, opsCommand } from "../src/ops/cli.js";
import { sample } from "../src/ops/governor.js";
import { installJob, jobState, uninstallJob } from "../src/ops/schedule.js";
import { installService, type ServiceHost } from "../src/service.js";
import { doctorCommand, setupCheck, setupText, type Probe, type ProbeResult } from "../src/setup-check.js";

const ok = (out = ""): ProbeResult => ({ code: 0, out, missing: false });
const GOOD: Record<string, ProbeResult> = {
  "git --version": ok("git version 2.40.0"),
  "/bin/claude --version": ok("2.1.0 (Claude Code)"),
  "/bin/claude --help": ok("Usage: claude\n\nCommands:\n  auth    Manage authentication\n"),
  "/bin/claude auth status": ok('{"loggedIn": true}'),
  "/bin/codex --version": ok("codex-cli 0.5.0"),
  "/bin/codex login status": ok("Logged in using ChatGPT"),
  "node --version": ok("v22.0.0"),
};
const probe: Probe = async (cmd, args) => GOOD[[cmd, ...args].join(" ")] ?? { code: null, out: "", missing: true };
const check = (platform: NodeJS.Platform) => setupCheck({ probe, claudeBin: "/bin/claude", codexBin: "/bin/codex", platform });

describe("inContainer", () => {
  it("is true exactly for SCF_CONTAINER=1", () => {
    expect(inContainer({ SCF_CONTAINER: "1" })).toBe(true);
    for (const env of [{}, { SCF_CONTAINER: "0" }, { SCF_CONTAINER: "true" }, { SCF_CONTAINER: "" }]) expect(inContainer(env)).toBe(false);
  });

  it("reads the process environment by default", () => {
    const before = process.env.SCF_CONTAINER;
    try {
      process.env.SCF_CONTAINER = "1";
      expect(inContainer()).toBe(true);
    } finally {
      if (before === undefined) delete process.env.SCF_CONTAINER;
      else process.env.SCF_CONTAINER = before;
    }
  });
});

describe("platform layer", () => {
  let dir: string;
  let prevHome: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "scf-platform-"));
    prevHome = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = join(dir, "home");
    mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  });

  function fakeHost(platform: NodeJS.Platform) {
    const calls: string[][] = [];
    const host: ServiceHost = {
      platform,
      agentsDir: join(dir, `agents-${platform}-${calls.length}-${Math.floor(Math.random() * 1e9)}`),
      domain: "gui/501",
      launchctl(args) {
        calls.push(args);
        if (args[0] === "print") throw Object.assign(new Error("Could not find service"), { status: 113 });
        return "";
      },
      writeFile: (path, data) => writeFileSync(path, data),
      removeFile: (path) => rmSync(path),
    };
    return { host, calls };
  }

  describe("setup table", () => {
    it("maps process platforms to setups", () => {
      expect(["darwin", "linux", "win32", "freebsd", "aix"].map((p) => setupOf(p as NodeJS.Platform))).toEqual(["macos", "linux", "windows", "other", "other"]);
      expect(setupName("macos")).toBe("macOS");
      expect(setupName("other")).toBe("this system");
    });

    it("knows the parts of each setup", () => {
      expect(setupParts("macos").map((p) => [p.part, p.level])).toEqual(PART_IDS.map((p) => [p, "full"]));
      const levels = Object.fromEntries(setupParts("linux").map((p) => [p.part, p.level]));
      expect(levels).toEqual({ secrets: "full", services: "full", schedules: "full", watchdog: "full", sandbox: "partial", notifications: "partial", load: "full", "setup-check": "full" });
      for (const id of ["macos", "linux", "windows", "other"] as const) {
        for (const p of setupParts(id)) {
          expect(p.how).not.toBe("");
          expect(p.how).not.toContain("\n");
        }
      }
    });

    it("answers hasPart, partLevel and requirePart for a platform", () => {
      expect(hasPart("darwin", "secrets")).toBe(true);
      expect(hasPart("linux", "secrets")).toBe(true);
      expect(partLevel("win32", "secrets")).toBe("full");
      expect(partLevel("freebsd", "secrets")).toBe("full");
      expect(partLevel("linux", "load")).toBe("full");
      expect(() => requirePart("darwin", "services")).not.toThrow();
      let error: unknown;
      try {
        requirePart("win32", "services", "x");
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(PartUnavailableError);
      expect(error).toMatchObject({ message: "x", part: "services", setup: "windows", code: "part-unavailable" });
      expect(() => requirePart("win32", "schedules")).toThrow(/Schedules is not available on Windows: run `scf <helper> run` from cron/);
    });
  });

  describe("missing parts", () => {
    it("install functions refuse on Windows with their old text and the new type", () => {
      const { host, calls } = fakeHost("win32");
      const job = JOBS.governor!;
      const attempts: [() => unknown, RegExp][] = [
        [() => installService({ cliPath: "/x", port: 1, repo: "/r" }, host), /scf serve/],
        [() => installJob(job, "/x", host), /cron/],
        [() => installAnalyst("/x", host), /cron/],
      ];
      for (const [fn, re] of attempts) {
        expect(fn).toThrow(PartUnavailableError);
        expect(fn).toThrow(re);
      }
      expect(calls).toEqual([]);
    });

    it("the schedule uninstall and state of the platform refuse on a Windows host; the helpers stay lenient", () => {
      const { host, calls } = fakeHost("win32");
      const p = macosPlatform(host);
      expect(() => p.schedules.uninstall("governor")).toThrow(PartUnavailableError);
      expect(() => p.schedules.state("governor")).toThrow(PartUnavailableError);
      expect(jobState("governor", host)).toBe("not installed");
      expect(uninstallJob("governor", host)).toBe("governor was not installed");
      expect(calls.filter((c) => c[0] === "print")).toEqual([]);
    });

    it("the ops and analyst commands say schedules are not available on Windows", async () => {
      const { host, calls } = fakeHost("win32");
      const lines: string[] = [];
      expect(await opsCommand("governor", ["uninstall"], "/x", (l) => lines.push(l), host)).toBe(0);
      expect(await opsCommand("flaky", ["status"], "/x", (l) => lines.push(l), host)).toBe(0);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(/schedules are not available on Windows/);
      expect(lines[1]).toMatch(/schedules are not available on Windows/);
      expect(lines.join("\n")).not.toContain("not installed");
      expect(calls).toEqual([]);
    });

    it("the analyst status and uninstall do not pretend on a Windows machine", async () => {
      const real = process.platform;
      Object.defineProperty(process, "platform", { value: "win32" });
      try {
        for (const sub of ["status", "uninstall"]) {
          const lines: string[] = [];
          await analystCommand([sub], { cliPath: "/x" }, (l) => lines.push(l));
          expect(lines[0], sub).toMatch(/schedules are not available on Windows/);
          expect(lines.join("\n"), sub).not.toContain("was not installed");
        }
      } finally {
        Object.defineProperty(process, "platform", { value: real });
      }
    });
  });

  describe("macosPlatform", () => {
    it("writes the same plist as installService and makes the same calls", () => {
      const a = fakeHost("darwin");
      const b = fakeHost("darwin");
      const o = { cliPath: "/x/cli.js", port: 4777, repo: "/r" };
      macosPlatform(a.host).services.install(o);
      installService(o, b.host);
      const file = "com.spaghetti-code-foundry.server.plist";
      expect(readFileSync(join(a.host.agentsDir, file), "utf8")).toBe(readFileSync(join(b.host.agentsDir, file), "utf8").replaceAll(b.host.agentsDir, a.host.agentsDir));
      expect(a.calls.map((c) => c[0])).toEqual(b.calls.map((c) => c[0]));
    });

    it("answers the schedule state like jobState and restarts the server with one kickstart", () => {
      const { host, calls } = fakeHost("darwin");
      const p = macosPlatform(host);
      expect(p.schedules.state("governor")).toBe(jobState("governor", host));
      calls.length = 0;
      p.watchdog.restartServer();
      expect(calls).toEqual([["kickstart", "-k", "gui/501/com.spaghetti-code-foundry.server"]]);
      expect(p.setup).toBe("macos");
      expect(p.parts()).toEqual(setupParts("macos"));
    });
  });

  describe("otherPlatform", () => {
    it("throws a typed error for each part Linux does not have", async () => {
      const p = otherPlatform("linux");
      const fails: [string, () => unknown][] = [
        ["services", () => p.services.install({ cliPath: "/x", port: 1, repo: "/r" })],
        ["services", () => p.services.status()],
        ["schedules", () => p.schedules.install(JOBS.governor!, "/x")],
        ["schedules", () => p.schedules.uninstall("governor")],
        ["schedules", () => p.schedules.state("governor")],
        ["watchdog", () => p.watchdog.restartServer()],
        ["watchdog", () => p.watchdog.serverPid()],
      ];
      for (const [part, fn] of fails) expect(fn, part).toThrow(expect.objectContaining({ part, setup: "linux" }));
      await expect(p.notifications.desktop({ title: "t", body: "b" } as never)).rejects.toThrow(PartUnavailableError);
      expect(p.sandbox.available()).toBe(false);
      expect(p.notifications.clickThrough()).toBe(false);
      expect(p.parts()).toEqual(setupParts("linux"));
    });

    it("picks a platform by process platform", () => {
      expect(platformFor("darwin", fakeHost("darwin").host).setup).toBe("macos");
      expect(platformFor("linux").setup).toBe("linux");
      expect(platformFor("win32").name).toBe("Windows");
    });
  });

  describe("machine load", () => {
    it("skips the macOS probes when asked", () => {
      for (const s of [sample({ macProbes: false }), otherPlatform("linux").load.sample()]) {
        expect(s.pressure).toBe(1);
        expect(s.swapMb).toBeUndefined();
        expect(s.throttled).toBeUndefined();
        expect(s.cores).toBeGreaterThan(0);
      }
    });
  });

  describe("watchdog", () => {
    const stalled = () => {
      const t0 = Date.parse("2026-11-26T12:00:00.000Z");
      const iso = (t: number) => new Date(t).toISOString();
      return {
        now: new Date(t0),
        hb: {
          version: 1 as const, at: iso(t0), pid: 4343, supervisorPid: 4242, startedAt: iso(t0 - 48 * 3600_000),
          pumpAt: iso(t0 - 2 * 3600_000), readySince: iso(t0 - 2 * 3600_000), watchAt: iso(t0 - 60_000), watchers: 1, watchEverySec: 300,
          ready: 1, pending: 1, active: 0, draining: false,
        },
      };
    };
    const state = (wokeAt: string) => ({ version: 1 as const, checkedAt: wokeAt, wokeAt, restarts: [], asked: [] });
    const settings = { pump_minutes: 30, watcher_minutes: 30 };

    it("decides none and names the setup when it cannot restart", () => {
      const { now, hb } = stalled();
      const st = state(new Date(now.getTime() - 40 * 3600_000).toISOString());
      const base = { hb, state: st, guard: { version: 1 as const, pid: 4343, count: 0, items: [], updating: false }, isServerAgent: true, now, settings };
      const cannot = decideWatchdog({ ...base, cannotRestart: "this setup (Linux) has no watchdog: use your service manager" });
      expect(cannot.action).toBe("none");
      expect(cannot.keys).toEqual([]);
      expect(cannot.why).toContain("Linux");
      expect(cannot.why).toContain("the queue has not moved");
      expect(decideWatchdog(base).action).toBe("restart");
    });

    it("runWatchdog with a Windows host says it cannot restart and calls nothing", () => {
      const { now, hb } = stalled();
      const data = join(dir, "data");
      mkdirSync(join(data, "watchdog"), { recursive: true });
      writeHeartbeat(data, hb);
      writeFileSync(join(data, "watchdog", "state.json"), JSON.stringify({ ...state(new Date(now.getTime() - 40 * 3600_000).toISOString()), checkedAt: new Date(now.getTime() - 5 * 60_000).toISOString() }));
      const { host, calls } = fakeHost("win32");
      const r = runWatchdog({ dir: join(data, "watchdog"), dataDir: data, host, settings, now: () => now, parentOf: () => 4242 });
      expect(r).toMatchObject({ action: "none", notices: [] });
      expect(r.line).toContain("Windows");
      expect(r.line).toContain("no watchdog");
      expect(calls).toEqual([]);
    });
  });

  describe("setup check", () => {
    it("lists the parts first on a Mac and still ends with the summary", async () => {
      const r = await check("darwin");
      expect(r.parts).toHaveLength(8);
      expect(r.parts?.every((p) => p.level === "full")).toBe(true);
      const text = setupText(r, { simple: true });
      expect(text.startsWith("This computer: macOS\n✔ Secret store: macOS Keychain")).toBe(true);
      expect(text.trimEnd().endsWith("Everything is ready.")).toBe(true);
    });

    it("shows what Linux cannot do, and the check stays ready", async () => {
      const r = await check("linux");
      const text = setupText(r, { simple: true });
      expect(text).toContain("✔ Secret store:");
      expect(text).toContain("✔ Machine load:");
      expect(r.ready).toBe(true);
      const out: string[] = [];
      const code = await doctorCommand({ json: true }, { out: (s) => out.push(s), err: () => {} }, () => Promise.resolve(r));
      expect(code).toBe(0);
      expect((JSON.parse(out.join("")) as { parts: unknown[] }).parts).toHaveLength(8);
    });

    it("prints no part block for a report without parts", async () => {
      const { parts: _parts, ...old } = await check("darwin");
      expect(setupText(old, { simple: true })).not.toContain("This computer:");
    });
  });
});

describe("the Linux platform (#1231)", () => {
  it("is the one platformFor answers for linux, with its parts in their own files", async () => {
    const { linuxPlatform, platformFor } = await import("../src/platform/index.js");
    expect(platformFor("linux").setup).toBe("linux");
    const p = linuxPlatform();
    expect(p.setup).toBe("linux");
    expect(p.parts().map((x) => x.part)).toEqual(["secrets", "services", "schedules", "watchdog", "sandbox", "notifications", "load", "setup-check"]);
  });
});
