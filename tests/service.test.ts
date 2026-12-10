import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  installService, launchctlError, launchdSaysAbsent, LaunchctlTimeoutError, macHost, replaceFile, serviceStatus, servicePlist,
  uninstallService, waitGone, type ServiceHost,
} from "../src/service.js";

const OLD = "old plist";
const PREV = "previous plist";
const OLD_LABEL = "com.claude-factory.server";
const NEW_LABEL = "com.spaghetti-code-foundry.server";
const noPause = () => {};
const refused = (text: string, status: number) => Object.assign(new Error(text), { status });
const absent = () => refused("Could not find service", 113);

interface FakeOpts {
  /** Fails `bootstrap` of a plist whose path contains this, `bootstrapFails` times (default: always). */
  failBootstrap?: string;
  bootstrapFails?: number;
  failWrite?: string;
  failRemove?: string;
  print?: string;
  platform?: NodeJS.Platform;
  /** `bootout` of a label that contains this part fails with this error. */
  failBootout?: { label: string; error: unknown };
  printError?: unknown;
}

function fakeHost(o: FakeOpts = {}) {
  const agentsDir = mkdtempSync(join(tmpdir(), "factory-agents-"));
  const calls: string[][] = [];
  const removed: string[] = [];
  const written: string[] = [];
  let bootstrapFailures = 0;
  const host: ServiceHost = {
    platform: o.platform ?? "darwin",
    agentsDir,
    domain: "gui/501",
    launchctl(args) {
      calls.push(args);
      if (args[0] === "bootstrap" && o.failBootstrap && args[2]!.includes(o.failBootstrap) && bootstrapFailures++ < (o.bootstrapFails ?? Infinity)) throw refused("bootstrap failed", 5);
      if (args[0] === "bootout" && o.failBootout && args[1]!.includes(o.failBootout.label)) throw o.failBootout.error;
      if (args[0] === "print") {
        if (o.printError) throw o.printError;
        if (o.print === undefined) throw absent();
        return o.print;
      }
      return "";
    },
    writeFile(path, data) {
      written.push(path);
      if (o.failWrite && path.includes(o.failWrite)) throw new Error("write failed");
      writeFileSync(path, data);
    },
    removeFile(path) {
      removed.push(path);
      if (o.failRemove && path.includes(o.failRemove)) throw new Error("remove failed");
      rmSync(path);
    },
  };
  const oldPath = join(agentsDir, `${OLD_LABEL}.plist`);
  const newPath = join(agentsDir, `${NEW_LABEL}.plist`);
  return { host, calls, removed, written, oldPath, newPath, agentsDir };
}

const backupDir = () => join(process.env.FACTORY_HOME!, "service-backup");
const copies = () => (existsSync(backupDir()) ? readdirSync(backupDir()).filter((f) => f.endsWith(".plist")) : []);
const opts = { cliPath: "/x/dist/cli.js", port: 4777, repo: "/r" };
const seed = (h: { oldPath: string; newPath: string }, which: { old?: boolean; prev?: boolean }) => {
  if (which.old) writeFileSync(h.oldPath, OLD);
  if (which.prev) writeFileSync(h.newPath, PREV);
};
const install = (h: { host: ServiceHost }) => installService(opts, h.host, noPause);
const errorOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};

afterEach(() => {
  rmSync(backupDir(), { recursive: true, force: true });
});

describe("launchd service", () => {
  it("runs scf serve with the current PATH and logs to a file", () => {
    const xml = servicePlist({ cliPath: "/x/dist/cli.js", port: 4777, repo: "/Users/me/code & stuff", logFile: "/tmp/f.log" });
    expect(xml).toContain("<string>/x/dist/cli.js</string>\n    <string>serve</string>");
    expect(xml).toContain("<string>/Users/me/code &amp; stuff</string>");
    expect(xml).toContain("<key>KeepAlive</key><true/>");
    expect(xml).toContain("<key>PATH</key>");
    expect(xml).toContain("<string>com.spaghetti-code-foundry.server</string>");
    expect(xml).not.toContain("SCF_HOME");
  });

  it("passes the data folder under both names when given", () => {
    const xml = servicePlist({ cliPath: "/x", port: 1, repo: "/r", logFile: "/l", home: "/h" });
    expect(xml).toContain("<key>SCF_HOME</key><string>/h</string>");
    expect(xml).toContain("<key>FACTORY_HOME</key><string>/h</string>");
  });

  it("install replaces the old agent", () => {
    const h = fakeHost();
    seed(h, { old: true });
    const out = install(h);
    expect(existsSync(h.oldPath)).toBe(false);
    const xml = readFileSync(h.newPath, "utf8");
    expect(xml).toContain("<key>SCF_HOME</key>");
    expect(xml).toContain("<key>FACTORY_HOME</key>");
    expect(h.calls).toContainEqual(["bootout", `gui/501/${OLD_LABEL}`]);
    expect(h.calls.at(-1)).toEqual(["bootstrap", "gui/501", h.newPath]);
    expect(out).toContain("removed the old service");
  });

  it("reinstall with only the new agent writes a fresh plist and never deletes the current one", () => {
    const h = fakeHost();
    seed(h, { prev: true });
    const out = install(h);
    expect(readFileSync(h.newPath, "utf8")).not.toContain(PREV);
    expect(h.calls).toContainEqual(["bootout", `gui/501/${NEW_LABEL}`]);
    expect(h.removed).not.toContain(h.newPath);
    expect(out).not.toContain("removed the old service");
  });

  it("saves a copy first and leaves no copy after a successful install", () => {
    const h = fakeHost();
    seed(h, { old: true, prev: true });
    let seen: string[] | undefined;
    const orig = h.host.launchctl;
    h.host.launchctl = (args) => {
      if (args[0] === "bootout" && !seen) seen = [`${OLD_LABEL}.plist`, `${NEW_LABEL}.plist`].filter((f) => existsSync(join(backupDir(), f)));
      return orig(args);
    };
    install(h);
    expect(seen).toEqual([`${OLD_LABEL}.plist`, `${NEW_LABEL}.plist`]);
    expect(copies()).toEqual([]);
  });

  it("stops and changes nothing when the copy cannot be written", () => {
    const h = fakeHost();
    seed(h, { old: true, prev: true });
    writeFileSync(backupDir(), "a file where the folder should be");
    expect(errorOf(() => install(h))).toMatch(/nothing was changed/);
    expect(h.calls).toEqual([]);
    expect(readFileSync(h.oldPath, "utf8")).toBe(OLD);
    expect(readFileSync(h.newPath, "utf8")).toBe(PREV);
    rmSync(backupDir());
  });

  it("retries bootstrap and waits for the old job like a job install", () => {
    const pauses: number[] = [];
    let n = 0;
    const h = fakeHost({ print: "" });
    const orig = h.host.launchctl;
    h.host.launchctl = (args) => {
      if (args[0] === "print" && ++n > 2) {
        h.calls.push(args);
        throw absent();
      }
      if (args[0] === "bootstrap" && h.calls.filter((c) => c[0] === "bootstrap").length === 0) {
        h.calls.push(args);
        throw refused("Input/output error", 5);
      }
      return orig(args);
    };
    installService(opts, h.host, (ms) => pauses.push(ms));
    // old label unload, new label unload; then print x3 (two answers, then gone), bootstrap x2
    expect(h.calls.map((c) => c[0])).toEqual(["bootout", "bootout", "print", "print", "print", "bootstrap", "bootstrap"]);
    expect(pauses).toEqual([200, 200, 1000]);
  });

  it.each([
    ["bootstrap fails", { failBootstrap: "spaghetti" }],
    ["write fails", { failWrite: "spaghetti" }],
  ])("puts the old agent back when %s", (_n, f) => {
    const h = fakeHost(f);
    seed(h, { old: true });
    expect(errorOf(() => install(h))).toMatch(/could not install.*put back/);
    expect(existsSync(h.newPath)).toBe(false);
    expect(readFileSync(h.oldPath, "utf8")).toBe(OLD);
    expect(h.calls.at(-1)).toEqual(["bootstrap", "gui/501", h.oldPath]);
    expect(copies()).toEqual([]);
  });

  it("puts the new agent back when a reinstall fails, and a retry alone would have succeeded", () => {
    const h = fakeHost({ failBootstrap: "spaghetti", bootstrapFails: 3 });
    seed(h, { prev: true });
    expect(errorOf(() => install(h))).toMatch(/put back/);
    expect(readFileSync(h.newPath, "utf8")).toBe(PREV);
    expect(h.calls.at(-1)).toEqual(["bootstrap", "gui/501", h.newPath]);
    const retry = fakeHost({ failBootstrap: "spaghetti", bootstrapFails: 1 });
    seed(retry, { prev: true });
    expect(install(retry)).toContain("installed");
  });

  it("restores both plists when both existed", () => {
    const h = fakeHost({ failBootstrap: "spaghetti", bootstrapFails: 3 });
    seed(h, { old: true, prev: true });
    expect(errorOf(() => install(h))).toMatch(/put back/);
    expect(readFileSync(h.oldPath, "utf8")).toBe(OLD);
    expect(readFileSync(h.newPath, "utf8")).toBe(PREV);
    const boots = h.calls.filter((c) => c[0] === "bootstrap").map((c) => c[2]);
    expect(boots).toContain(h.oldPath);
    expect(boots.slice(3)).toContain(h.newPath);
  });

  it("puts the old agent back when removing it fails during the swap", () => {
    const h = fakeHost({ failRemove: "claude-factory" });
    seed(h, { old: true });
    expect(errorOf(() => install(h))).toMatch(/could not install.*put back/);
    expect(readFileSync(h.oldPath, "utf8")).toBe(OLD);
    expect(h.calls.at(-1)).toEqual(["bootstrap", "gui/501", h.oldPath]);
    expect(existsSync(h.newPath)).toBe(false);
  });

  it("still restores when cleaning up the new plist fails too", () => {
    const h = fakeHost({ failBootstrap: "spaghetti", failRemove: "spaghetti" });
    seed(h, { old: true });
    expect(errorOf(() => install(h))).toMatch(/could not remove.*put back/);
    expect(readFileSync(h.oldPath, "utf8")).toBe(OLD);
    expect(h.calls.at(-1)).toEqual(["bootstrap", "gui/501", h.oldPath]);
  });

  it("says so, and keeps the copies, when putting the old agent back fails", () => {
    const h = fakeHost({ failBootstrap: "server.plist" });
    seed(h, { old: true });
    const err = errorOf(() => install(h));
    expect(err).toMatch(/putting the previous service back failed/);
    expect(err).toMatch(/a copy of the previous service is in .*service-backup/);
    expect(copies()).toEqual([`${OLD_LABEL}.plist`]);
  });

  it("a failed fresh install leaves nothing behind", () => {
    const h = fakeHost({ failBootstrap: "spaghetti" });
    const err = errorOf(() => install(h));
    expect(err).toMatch(/could not install/);
    expect(err).not.toMatch(/put back/);
    expect(existsSync(h.newPath)).toBe(false);
    expect(copies()).toEqual([]);
  });

  it("leaves the plist byte for byte when the unload of the new label is not confirmed", () => {
    const h = fakeHost({ print: "", failBootout: { label: "spaghetti", error: refused("Boot-out failed: 5: Input/output error", 5) } });
    seed(h, { old: true, prev: true });
    expect(errorOf(() => install(h))).toMatch(/Boot-out failed/);
    expect(readFileSync(h.newPath, "utf8")).toBe(PREV);
    expect(h.written).not.toContain(h.newPath);
    expect(h.removed).not.toContain(h.newPath);
    expect(h.calls.some((c) => c[0] === "bootstrap" && c[2] === h.newPath)).toBe(false);
    expect(readFileSync(h.oldPath, "utf8")).toBe(OLD); // the old one was put back
  });

  it("does not delete the previous plist when writing the new one fails", () => {
    const h = fakeHost({ failWrite: "spaghetti" });
    seed(h, { prev: true });
    expect(errorOf(() => install(h))).toMatch(/write failed/);
    expect(h.removed).not.toContain(h.newPath);
    expect(readFileSync(h.newPath, "utf8")).toBe(PREV);
  });

  it("keeps the copy of an interrupted install when the new label cannot be unloaded", () => {
    const h = fakeHost({ failBootout: { label: "spaghetti", error: new LaunchctlTimeoutError("bootout", 60000) } });
    mkdirSync(backupDir(), { recursive: true });
    writeFileSync(join(backupDir(), `${NEW_LABEL}.plist`), "good");
    writeFileSync(h.newPath, "half");
    const err = errorOf(() => install(h));
    expect(err).toMatch(/did not answer/);
    expect(err).toMatch(/a copy of the previous service is in .*service-backup/);
    expect(readFileSync(join(backupDir(), `${NEW_LABEL}.plist`), "utf8")).toBe("good");
    expect(readFileSync(h.newPath, "utf8")).toBe("half");
    expect(h.calls.some((c) => c[0] === "bootstrap")).toBe(false);
  });

  it("puts back a copy left over from an interrupted install, not the current file", () => {
    const h = fakeHost({ failBootstrap: "spaghetti", bootstrapFails: 3 });
    seed(h, { prev: true });
    mkdirSync(backupDir(), { recursive: true });
    writeFileSync(join(backupDir(), `${NEW_LABEL}.plist`), "good");
    writeFileSync(h.newPath, "half");
    expect(errorOf(() => install(h))).toMatch(/put back/);
    expect(readFileSync(h.newPath, "utf8")).toBe("good");
  });

  it("says so when the copies cannot be removed after a successful install", () => {
    const h = fakeHost();
    seed(h, { prev: true });
    const orig = h.host.launchctl;
    h.host.launchctl = (args) => {
      // after the copy exists, replace it with a non-empty folder that rmSync (not recursive) cannot delete
      if (args[0] === "bootout") {
        const copy = join(backupDir(), `${NEW_LABEL}.plist`);
        rmSync(copy);
        mkdirSync(join(copy, "x"), { recursive: true });
      }
      return orig(args);
    };
    expect(install(h)).toMatch(/could not remove the copies in .*service-backup/);
    rmSync(join(backupDir(), `${NEW_LABEL}.plist`), { recursive: true, force: true });
  });

  it("uninstall removes both agents and any copy", () => {
    const h = fakeHost();
    seed(h, { old: true, prev: true });
    mkdirSync(backupDir(), { recursive: true });
    writeFileSync(join(backupDir(), `${NEW_LABEL}.plist`), "x");
    expect(uninstallService(h.host, noPause)).toBe("service removed");
    expect(existsSync(h.oldPath) || existsSync(h.newPath)).toBe(false);
    expect(copies()).toEqual([]);
    expect(h.calls).toContainEqual(["bootout", `gui/501/${OLD_LABEL}`]);
    expect(h.calls).toContainEqual(["bootout", `gui/501/${NEW_LABEL}`]);
  });

  it("uninstall removes the second agent even if the first fails", () => {
    const h = fakeHost({ failRemove: "claude-factory" });
    seed(h, { old: true, prev: true });
    expect(() => uninstallService(h.host, noPause)).toThrow(/could not remove/);
    expect(existsSync(h.newPath)).toBe(false);
  });

  it("uninstall keeps the plist when bootout fails and the job is still there", () => {
    const h = fakeHost({ print: "", failBootout: { label: "spaghetti", error: refused("Boot-out failed: 5", 5) } });
    seed(h, { old: true, prev: true });
    expect(() => uninstallService(h.host, noPause)).toThrow(/could not remove/);
    expect(existsSync(h.newPath)).toBe(true);
    expect(existsSync(h.oldPath)).toBe(false);
  });

  it("uninstall keeps the plist when bootout times out", () => {
    const h = fakeHost({ failBootout: { label: "spaghetti", error: new LaunchctlTimeoutError("bootout", 60000) } });
    seed(h, { prev: true });
    expect(() => uninstallService(h.host, noPause)).toThrow(/did not answer/);
    expect(existsSync(h.newPath)).toBe(true);
  });

  it("uninstall ignores a failed bootout when launchd then says the job is gone", () => {
    const h = fakeHost({ failBootout: { label: "spaghetti", error: refused("Boot-out failed: 5", 5) } });
    seed(h, { prev: true });
    expect(uninstallService(h.host, noPause)).toBe("service removed");
    expect(existsSync(h.newPath)).toBe(false);
  });

  it("status covers the four cases", () => {
    const none = fakeHost();
    expect(serviceStatus(none.host)).toBe("not installed");
    const old = fakeHost();
    seed(old, { old: true });
    expect(serviceStatus(old.host)).toMatch(/scf service install/);
    const up = fakeHost({ print: "state = running\npid = 42" });
    seed(up, { prev: true });
    expect(serviceStatus(up.host)).toBe("installed · running (pid 42)");
    const down = fakeHost();
    seed(down, { prev: true });
    expect(serviceStatus(down.host)).toBe("installed but not loaded");
  });

  it("status says launchd could not be asked on a timeout", () => {
    const h = fakeHost({ printError: new LaunchctlTimeoutError("print", 60000) });
    seed(h, { prev: true });
    expect(serviceStatus(h.host)).toMatch(/^installed · launchd could not be asked \(launchctl print did not answer/);
  });

  it("status asks to reinstall when the service still logs outside the data folder", () => {
    const dataDir = process.env.FACTORY_HOME!;
    const h = fakeHost({ print: "state = running\npid = 42" });
    writeFileSync(h.newPath, servicePlist({ ...opts, logFile: "/Users/me/.claude-factory/service.log" }));
    const out = serviceStatus(h.host);
    expect(out).toContain("installed · running (pid 42)");
    expect(out).toContain("/Users/me/.claude-factory/service.log");
    expect(out).toContain("scf service install");
    writeFileSync(h.newPath, servicePlist({ ...opts, logFile: join(dataDir, "service.log") }));
    expect(serviceStatus(h.host)).toBe("installed · running (pid 42)");
  });

  it("only supports macOS", () => {
    const h = fakeHost({ platform: "linux" });
    mkdirSync(h.agentsDir, { recursive: true });
    expect(() => install(h)).toThrow(/scf serve/);
    expect(() => uninstallService(h.host)).toThrow(/scf serve/);
    expect(() => serviceStatus(h.host)).toThrow(/scf serve/);
  });
});

describe("launchctl errors", () => {
  it("maps a timeout to LaunchctlTimeoutError and leaves other errors alone", () => {
    const e = launchctlError(Object.assign(new Error("spawnSync launchctl ETIMEDOUT"), { code: "ETIMEDOUT" }), ["bootout", "x"]);
    expect(e).toBeInstanceOf(LaunchctlTimeoutError);
    expect((e as Error).message).toMatch(/launchctl bootout did not answer within 60 s/);
    const other = refused("gone", 113);
    expect(launchctlError(other, ["print"])).toBe(other);
  });

  it("says absent only when launchd said so", () => {
    expect(launchdSaysAbsent(refused("x", 113))).toBe(true);
    expect(launchdSaysAbsent(refused("x", 3))).toBe(true);
    expect(launchdSaysAbsent(refused("Boot-out failed: 5: Input/output error", 5))).toBe(false);
    expect(launchdSaysAbsent(new LaunchctlTimeoutError("print", 60000))).toBe(false);
    expect(launchdSaysAbsent(Object.assign(new Error("spawn launchctl ENOENT"), { code: "ENOENT" }))).toBe(false);
    expect(launchdSaysAbsent(refused("Could not find specified service", 1))).toBe(true);
    expect(launchdSaysAbsent(Object.assign(new Error("failed"), { status: 1, stderr: "No such process" }))).toBe(true);
    expect(launchdSaysAbsent("text")).toBe(false);
  });

  it("waitGone stops at the time budget, not only at 25 probes, and throws a timeout", () => {
    const h = fakeHost({ print: "" });
    let t = 0;
    expect(waitGone(h.host, NEW_LABEL, noPause, () => (t += 4000))).toBe(false);
    // the clock is read once at the start and once after each probe: 3 probes
    expect(h.calls.filter((c) => c[0] === "print")).toHaveLength(3);
    const slow = fakeHost({ printError: new LaunchctlTimeoutError("print", 60000) });
    expect(() => waitGone(slow.host, NEW_LABEL, noPause)).toThrow(LaunchctlTimeoutError);
  });
});

describe("the production adapter", () => {
  const savedPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = savedPath;
  });

  it("cuts a launchctl that does not answer", () => {
    const bin = mkdtempSync(join(tmpdir(), "factory-fake-bin-"));
    const script = join(bin, "launchctl");
    writeFileSync(script, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(script, 0o755);
    process.env.PATH = `${bin}:${savedPath}`;
    const started = Date.now();
    expect(() => macHost(100).launchctl(["print", "x"])).toThrow(LaunchctlTimeoutError);
    expect(Date.now() - started).toBeLessThan(20_000);
    rmSync(bin, { recursive: true, force: true });
  });

  it("replaces a file in one step and leaves no temporary file", () => {
    const dir = mkdtempSync(join(tmpdir(), "factory-atomic-"));
    const path = join(dir, "a.plist");
    writeFileSync(path, "old");
    writeFileSync(`${path}.tmp`, "someone else's temporary file");
    macHost().writeFile(path, "new");
    expect(readFileSync(path, "utf8")).toBe("new");
    expect(readFileSync(`${path}.tmp`, "utf8")).toBe("someone else's temporary file");
    expect(readdirSync(dir).sort((a, b) => (a < b ? -1 : 1))).toEqual(["a.plist", "a.plist.tmp"]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the original and removes the temporary file when the rename fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "factory-atomic-"));
    const target = join(dir, "target");
    mkdirSync(target);
    writeFileSync(join(target, "keep"), "kept");
    expect(() => replaceFile(target, "data")).toThrow();
    expect(readFileSync(join(target, "keep"), "utf8")).toBe("kept");
    expect(readdirSync(dir)).toEqual(["target"]);
    rmSync(dir, { recursive: true, force: true });
  });
});
