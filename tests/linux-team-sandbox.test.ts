import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { ConfigSchema } from "../src/config.js";
import { heldCopyFile, holdRunFiles, isHeldRunDir, noteServerWrite, restoreHeldCopy, saveHeldCopy, sweepHeldRun } from "../src/engine/held-run.js";
import { takeRunDriver } from "../src/engine/run-driver.js";
import { recoverRunFile, recoverRunFiles } from "../src/engine/running.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { openStepSandbox, teamPorts, type SandboxPaths } from "../src/engine/os-sandbox.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { NET_DIR, seccompFilter, startNetBridge } from "../src/platform/linux-net.js";
import { bwrapArgs, linuxProfile, linuxSpawnWords, linuxTeamProbe, type LinuxFs } from "../src/platform/linux-sandbox.js";

// The parts of a team's sandbox on Linux that need no bubblewrap (the real escape tests are in linux-team-real.test.ts).
let tmp: string;
beforeEach(() => void (tmp = mkdtempSync(join(tmpdir(), "scf-team-"))));
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("the ports of a team's step", () => {
  const net = { proxyPort: 40000, localPorts: [11434] };
  it("are the proxy, the local model and the engine's services", () => {
    expect(teamPorts({ network: net, enginePorts: [41000] }).map((p) => p.port)).toEqual([11434, 40000, 41000]);
    expect(teamPorts({ network: net }).find((p) => p.port === 40000)?.hosts).toEqual(["127.0.0.1"]);
    expect(teamPorts({ enginePorts: [41000] })).toEqual([]);
  });
  it("are narrowed by an evaluation limit, but never the engine's own", () => {
    expect(teamPorts({ network: net, outbound: ["localhost:11434", "*:443"], enginePorts: [41000] }).map((p) => p.port)).toEqual([11434, 41000]);
    expect(teamPorts({ network: net, outbound: [] })).toEqual([]);
  });
  it("below 1024 stop the step, with the reason", async () => {
    const paths = { network: { localPorts: [80] } } as unknown as SandboxPaths;
    await expect(openStepSandbox(paths, "linux")).rejects.toThrow(/port 80/);
    expect((await openStepSandbox(paths, "darwin")).paths).toBe(paths);
  });
});

/** Runs a classic BPF seccomp program on one system call. */
function verdict(filter: Buffer, arch: number, nr: number, arg0 = 0, arg1 = 0): number {
  const data = Buffer.alloc(64);
  data.writeUInt32LE(nr >>> 0, 0);
  data.writeUInt32LE(arch >>> 0, 4);
  data.writeUInt32LE(arg0 >>> 0, 16);
  data.writeUInt32LE(arg1 >>> 0, 24);
  let acc = 0;
  for (let pc = 0; pc < filter.length / 8; pc++) {
    const code = filter.readUInt16LE(pc * 8);
    const [jt, jf, k] = [filter.readUInt8(pc * 8 + 2), filter.readUInt8(pc * 8 + 3), filter.readUInt32LE(pc * 8 + 4)];
    if (code === 0x20) acc = data.readUInt32LE(k);
    else if (code === 0x15) pc += acc === k ? jt : jf;
    else if (code === 0x35) pc += acc >= k ? jt : jf;
    else if (code === 0x06) return k;
    else throw new Error(`unknown instruction ${code}`);
  }
  throw new Error("the program ends without a verdict");
}

describe.each([
  ["x64", 0xc000003e, { socket: 41, ioctl: 16, keyctl: 250, uring: 425, read: 0 }],
  ["arm64", 0xc00000b7, { socket: 198, ioctl: 29, keyctl: 219, uring: 425, read: 63 }],
] as const)("the seccomp filter on %s", (arch, audit, nr) => {
  const f = seccompFilter(arch)!;
  const ALLOW = 0x7fff0000;
  const errno = (n: number) => 0x00050000 | n;
  it("refuses AF_VSOCK and lets other sockets be made", () => {
    expect(verdict(f, audit, nr.socket, 40)).toBe(errno(97));
    for (const family of [1, 2, 10, 16]) expect(verdict(f, audit, nr.socket, family)).toBe(ALLOW);
  });
  it("refuses io_uring, the keyring and typing into a terminal, and nothing else", () => {
    expect(verdict(f, audit, nr.uring)).toBe(errno(38));
    expect(verdict(f, audit, nr.keyctl)).toBe(errno(1));
    expect(verdict(f, audit, nr.ioctl, 0, 0x5412)).toBe(errno(1));
    expect(verdict(f, audit, nr.ioctl, 0, 0x541c)).toBe(errno(1));
    expect(verdict(f, audit, nr.ioctl, 0, 0x5401)).toBe(ALLOW);
    expect(verdict(f, audit, nr.read)).toBe(ALLOW);
  });
  it("gives a program of another calling convention no system call", () => expect(verdict(f, 0x40000003, 1)).toBe(errno(38)));
});

describe("a processor without a filter", () => {
  it("is refused, by the probe and by the bridge", async () => {
    expect(seccompFilter("ia32")).toBeUndefined();
    expect(linuxTeamProbe("/usr/bin/bwrap", "ia32")).toContain("ia32");
    await expect(startNetBridge([], "ia32")).rejects.toThrow(/x64 or arm64/);
  });
  it("says why the trial failed", () => {
    const run = (() => ({ status: 1, stderr: "bwrap: loopback: Failed\nmore" })) as unknown as typeof spawnSync;
    expect(linuxTeamProbe("/usr/bin/bwrap", "x64", run)).toContain("bwrap: loopback: Failed");
    expect(linuxTeamProbe("/usr/bin/bwrap", "x64", (() => ({ status: 0 })) as unknown as typeof spawnSync)).toBeUndefined();
  });
});

describe("the bubblewrap arguments of a team's step", () => {
  const fs: LinuxFs = { exists: (p) => ["/usr", "/etc"].includes(p), isDir: () => false, link: (p) => (p === "/etc/resolv.conf" ? "../run/systemd/resolve/stub-resolv.conf" : undefined), list: () => [] };
  const same = (p: string) => p;
  const paths: SandboxPaths = {
    home: "/home/u",
    data: "/home/u/.scf",
    runs: "/home/u/.scf/workspaces/a/runs",
    runDir: "/home/u/.scf/workspaces/a/runs/r1",
    tools: "/srv/scf/tools",
    hooks: "/home/u/.scf/hooks",
    learnings: "/home/u/.scf/workspaces/a/learnings/x.md",
    lockDir: "/home/u/.scf/locks",
    slots: { root: "/home/u/.scf/test-slots", workspace: "a", link: "/home/u/.scf/workspaces/a/test-slots" },
    network: { proxyPort: 40000, localPorts: [], bridge: { dir: "/tmp/scf-net-x", ports: [40000], filter: "/tmp/scf-net-x/seccomp.bpf" } },
  };
  const args = bwrapArgs(paths, same, fs).join(" ");

  it("gives it a network of its own, the filter and the sockets, read-only", () => {
    expect(args).toContain("--unshare-net --seccomp 9");
    expect(args).toContain(`--ro-bind /tmp/scf-net-x ${NET_DIR}`);
    // no resolver folder: it holds sockets that would look names up for the step
    expect(args).not.toContain("/run/systemd");
  });
  it("opens the slot folders and its own workspace's, not the governor's files or another workspace", () => {
    const root = "/home/u/.scf/test-slots";
    expect(args).toContain(`--ro-bind ${root} ${root} --tmpfs ${root}/workspaces`);
    for (const p of [`${root}/workspaces/a`, `${root}/shared`, `${root}/large/shared`]) expect(args).toContain(`--bind ${p} ${p}`);
    expect(args).not.toContain(`--bind ${root} ${root}`);
    expect(args).toContain(`--remount-ro ${root}/workspaces`);
    expect(args).toContain(`--symlink ${root} /home/u/.scf/workspaces/a/test-slots`);
  });
  it("starts the forwarder inside and the filter outside", () => {
    const words = linuxSpawnWords(linuxProfile(paths, same, fs, "/usr/bin/bwrap"), "/bin/sh", ["-c", "x"])!;
    expect(words[0]).toBe("/bin/sh");
    expect(words.indexOf("/tmp/scf-net-x/seccomp.bpf")).toBeLessThan(words.indexOf("/usr/bin/bwrap"));
    expect(words.slice(words.lastIndexOf("--") - 2)).toEqual(["/srv/scf/tools/net-forward.mjs", `40000=${NET_DIR}/40000.sock`, "--", "/bin/sh", "-c", "x"].slice(-6));
  });
});

describe("the server's files of a held run", () => {
  const dirs = () => {
    const data = join(tmp, "data");
    const run = join(data, "runs", "r1");
    mkdirSync(run, { recursive: true });
    return { data, run, locks: join(data, "locks") };
  };

  it("saveRun writes run.json in place while a step is held, and renames again after it", () => {
    const { data, run, locks } = dirs();
    const summary = { runDir: run, runId: "r1", n: 1 } as unknown as RunSummary;
    saveRun(summary);
    const ino = () => statSync(join(run, "run.json")).ino;
    const before = ino();
    const release = holdRunFiles(run, locks, data);
    expect(isHeldRunDir(run)).toBe(true);
    saveRun({ ...summary, note: "a much longer text than before" } as unknown as RunSummary);
    saveRun(summary);
    expect(ino()).toBe(before);
    expect(JSON.parse(readFileSync(join(run, "run.json"), "utf8"))).toMatchObject({ runId: "r1" });
    expect(existsSync(heldCopyFile(run, data))).toBe(false);
    release();
    expect(isHeldRunDir(run)).toBe(false);
  });

  it("removes what the step made of the server's files, keeps what the server made and what was there", () => {
    const { data, run, locks } = dirs();
    writeFileSync(join(run, "context.json"), "server");
    const release = holdRunFiles(run, locks, data);
    expect(existsSync(join(run, "step-pids"))).toBe(true);
    writeFileSync(join(run, "skill-lock.json"), "planted");
    mkdirSync(join(run, "delivery", "deep"), { recursive: true });
    symlinkSync("/etc", join(run, "reference"));
    noteServerWrite(join(run, "evidence.incomplete"));
    writeFileSync(join(run, "evidence.incomplete"), "");
    writeFileSync(join(run, "tests.log"), "the step's own");
    expect(release().sort()).toEqual(["delivery", "reference", "skill-lock.json"]);
    for (const f of ["context.json", "evidence.incomplete", "tests.log"]) expect(existsSync(join(run, f)), f).toBe(true);
    expect(existsSync("/etc")).toBe(true);
    expect(release()).toEqual([]);
  });

  it("removes them before the run goes on, when the server was killed during the step", () => {
    const { data, run, locks } = dirs();
    // a child process holds the run and ends without releasing it
    const code = `const h=await import(process.argv[1]);h.holdRunFiles(process.argv[2],process.argv[3],process.argv[4]);process.exit(0)`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code, resolve("dist/engine/held-run.js"), run, locks, data], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    writeFileSync(join(run, "skill-lock.json"), "planted");
    writeFileSync(join(run, "evidence.incomplete"), "");
    expect(sweepHeldRun(run, data)).toEqual(["skill-lock.json"]);
    expect(existsSync(join(run, "evidence.incomplete"))).toBe(true);
    expect(sweepHeldRun(run, data)).toEqual([]);
  });
});

describe("the recovery copy of a held run.json (#1657)", () => {
  const OLD = JSON.stringify({ runId: "r1", repo: "/nowhere", workspace: "default", vars: {}, n: 1 });
  const NEW = JSON.stringify({ runId: "r1", repo: "/nowhere", workspace: "default", vars: {}, n: 2 });
  const dirs = () => {
    const data = join(tmp, "data");
    const run = join(data, "runs", "r1");
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, "run.json"), OLD);
    return { data, run, locks: join(data, "locks"), file: join(run, "run.json") };
  };
  /** The copy a killed server left: written by hand, as the header line and the text. */
  const leaveCopy = (data: string, run: string, o: { runDir?: string; text?: string; base?: string } = {}) => {
    mkdirSync(join(data, "sandbox-guard"), { recursive: true });
    const header = { v: 1, runDir: o.runDir ?? resolve(run), base: o.base ?? createHash("sha256").update(OLD).digest("hex") };
    writeFileSync(heldCopyFile(run, data), `${JSON.stringify(header)}\n${o.text ?? NEW}`);
  };
  const read = (file: string) => readFileSync(file, "utf8");

  it("is put back when the step ends, after a save that stopped halfway", () => {
    const { data, run, locks, file } = dirs();
    const release = holdRunFiles(run, locks, data);
    saveHeldCopy(run, NEW);
    writeFileSync(file, NEW.slice(0, 20));
    expect(restoreHeldCopy(run, data)).toBe(false); // held: the file is mounted into the step
    release();
    expect(read(file)).toBe(NEW);
    expect(existsSync(heldCopyFile(run, data))).toBe(false);
  });

  it.each([
    ["damaged", NEW.slice(0, 20)],
    ["emptied", ""],
    ["not yet written", OLD],
  ])("is put back after the server was killed, when run.json is %s", (_what, now) => {
    const { data, run, file } = dirs();
    writeFileSync(file, now);
    leaveCopy(data, run);
    expect(recoverRunFiles(data)).toEqual([resolve(run)]);
    expect(read(file)).toBe(NEW);
    expect(existsSync(heldCopyFile(run, data))).toBe(false);
  });

  it("never replaces a newer run.json, such as one an older version saved later", () => {
    const { data, run, file } = dirs();
    const newer = JSON.stringify({ runId: "r1", n: 3 });
    writeFileSync(file, newer);
    leaveCopy(data, run);
    expect(recoverRunFiles(data)).toEqual([]);
    expect(read(file)).toBe(newer);
    expect(existsSync(heldCopyFile(run, data))).toBe(false);
  });

  it.each([
    ["for another folder", { runDir: "/elsewhere/r1" }],
    ["whose text is not whole", { text: NEW.slice(0, 20) }],
  ])("is removed and not used when it is %s", (_what, copy) => {
    const { data, run, file } = dirs();
    writeFileSync(file, "{");
    leaveCopy(data, run, copy);
    expect(restoreHeldCopy(run, data)).toBe(false);
    expect(read(file)).toBe("{");
    expect(existsSync(heldCopyFile(run, data))).toBe(false);
  });

  it("does not make a run.json that is gone", () => {
    const { data, run, file } = dirs();
    rmSync(file);
    leaveCopy(data, run);
    expect(restoreHeldCopy(run, data)).toBe(false);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(heldCopyFile(run, data))).toBe(false);
  });

  it("waits while a live process drives the run", () => {
    const { data, run, file } = dirs();
    writeFileSync(file, "{");
    leaveCopy(data, run);
    const driver = takeRunDriver(run);
    expect(recoverRunFile(run, data)).toBe(false);
    expect(existsSync(heldCopyFile(run, data))).toBe(true);
    driver.release();
    expect(recoverRunFile(run, data)).toBe(true);
    expect(read(file)).toBe(NEW);
  });

  it("is written before run.json is touched: when it cannot be, the save fails and the old file stays", () => {
    const { data, run, locks, file } = dirs();
    const ino = statSync(file).ino;
    const release = holdRunFiles(run, locks, data);
    mkdirSync(join(heldCopyFile(run, data), "in-the-way"), { recursive: true });
    expect(() => saveRun({ runDir: run, runId: "r1", n: 2 } as unknown as RunSummary)).toThrow();
    expect(read(file)).toBe(OLD);
    expect(statSync(file).ino).toBe(ino);
    release();
  });

  // one real process: only it shows that `scf resume` puts the copy back before it first reads the run
  it("is put back by `scf resume` before the run is read", () => {
    const { data, run, file } = dirs();
    const text = JSON.stringify({ ...(JSON.parse(NEW) as object), runDir: run });
    writeFileSync(file, text.slice(0, 20));
    leaveCopy(data, run, { text });
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FACTORY_|SCF_)/.test(k)));
    const r = spawnSync(process.execPath, [resolve("dist/cli.js"), "resume", "r1", "--runs-dir", join(data, "runs")], {
      encoding: "utf8", timeout: 15_000, cwd: tmp, env: { ...env, HOME: tmp, FACTORY_HOME: data },
    });
    expect(r.stderr).toContain("created by an older version");
    expect(read(file)).toBe(text);
  });

  it("is put back when a resume is queued, before the scheduler reads the run", () => {
    const { data, run, file } = dirs();
    writeFileSync(file, NEW.slice(0, 20));
    leaveCopy(data, run);
    vi.stubEnv("FACTORY_HOME", data);
    const scheduler = new Scheduler({ runsDir: join(data, "runs"), config: () => ConfigSchema.parse({}) });
    try {
      scheduler.drain(); // nothing starts
      scheduler.submit({ kind: "resume", runId: "r1" });
      expect(read(file)).toBe(NEW);
    } finally {
      scheduler.close();
      vi.unstubAllEnvs();
    }
  });
});

describe("test slots across sandboxes", () => {
  const tool = resolve("tools/test-slot");
  const slot = (dir: string, extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, [tool, dir, "ls", join(dir, "shared")], { encoding: "utf8", env: { ...process.env, FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_SLOT_WAIT_SEC: "0", FACTORY_TEST_SLOT_STRICT: "1", FACTORY_TEST_SLOT_POLL_MS: "20", FACTORY_WORKSPACE: "", FACTORY_TEST_SLOT_AGENT: "", ...extra } });

  it("keeps the slot folders in <dir>/shared when there is one", () => {
    mkdirSync(join(tmp, "shared"));
    const r = slot(tmp);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("slot-1");
    expect(existsSync(join(tmp, "slot-1"))).toBe(false);
  });

  // a holder in another PID namespace cannot be asked whether its process lives: it touches its slot while it does
  it.skipIf(process.platform !== "linux")("leaves the slot of a holder in another namespace while it is fresh, and takes it when it is not", () => {
    const held = join(tmp, "shared", "slot-1");
    mkdirSync(held, { recursive: true });
    writeFileSync(join(held, "pid"), "999999");
    writeFileSync(join(held, "ns"), `${readlinkSync("/proc/self/ns/pid")}0\n`);
    expect(slot(tmp).status).toBe(75);
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(join(held, "ns"), old, old);
    expect(slot(tmp).status).toBe(0);
  });
});
