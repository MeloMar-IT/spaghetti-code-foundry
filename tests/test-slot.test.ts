import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { Watched } from "./helpers/stray-procs.js";
import { stubbornArgs } from "./helpers/stray-tag.js";
import { waitForFile } from "./helpers/gate-wait.js";

const tool = resolve("tools/test-slot");
const env = (extra: Record<string, string> = {}) => ({ ...process.env, FACTORY_TEST_SLOT_POLL_MS: "50", ...extra });
const dir = () => mkdtempSync(join(tmpdir(), "slots-"));
/** The tool, run without blocking the worker: the cases of a file run at the same time, and spawnSync would stop that. */
function runTool(args: string[], o: { env: NodeJS.ProcessEnv; cwd?: string; encoding?: string }): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    const c = spawn(tool, args, { env: o.env, cwd: o.cwd });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (b) => (stdout += String(b)));
    c.stderr.on("data", (b) => (stderr += String(b)));
    c.on("error", fail);
    c.on("close", (status) => done({ status, stdout, stderr }));
  });
}
/** Starts `next` once the log has "<name>-start" (the first command is inside its slot), not after a fixed time. */
async function afterStart<T>(log: string, name: string, next: () => Promise<T>): Promise<T> {
  const end = Date.now() + 15_000;
  while (!existsSync(log) || !readFileSync(log, "utf8").includes(`${name}-start`)) {
    if (Date.now() > end) throw new Error(`${name}-start never reached ${log}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  return next();
}
/** Slot 1 is held by a live process (this one); with a cap of 1 a second test run has to wait. */
const held = () => {
  const d = dir();
  mkdirSync(join(d, "slot-1"));
  writeFileSync(join(d, "slot-1", "pid"), String(process.pid));
  return d;
};

describe.concurrent("tools/test-slot", () => {
  it("runs the command at low priority and marks it as inside a slot; FACTORY_TEST_NICE=0 keeps the normal priority", async () => {
    const d = dir();
    const probe = 'echo "nice=$(ps -o nice= -p $$ | tr -d " ") slot=$FACTORY_IN_TEST_SLOT"';
    const low = await runTool([d, "sh", "-c", probe], { env: env({ FACTORY_VAR_TEST_SLOTS: "1" }), encoding: "utf8" });
    expect(low.stdout).toMatch(/nice=\d+ slot=1/);
    expect(Number(/nice=(\d+)/.exec(low.stdout)![1])).toBeGreaterThanOrEqual(10); // also when the test run itself already has a low priority (20)
    const normal = await runTool([d, "sh", "-c", probe], { env: env({ FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_NICE: "0" }), encoding: "utf8" });
    // normal priority = the priority this test run itself has (it may already run at a low one)
    expect(normal.stdout).toMatch(new RegExp(`nice=${getPriority()} slot=1`));
  });

  it("holds every slot with FACTORY_TEST_SLOT_ALL, and frees them all", async () => {
    const d = dir();
    const r = await runTool([d, "sh", "-c", `ls "${d}"; echo "all=[$FACTORY_TEST_SLOT_ALL]"`], { env: env({ FACTORY_VAR_TEST_SLOTS: "3", FACTORY_TEST_SLOT_ALL: "1" }) });
    expect(r.stdout).toContain("slot-1\nslot-2\nslot-3\nall=[]");
    expect(readdirSync(d)).toEqual([]);
  });

  it("does not run with FACTORY_TEST_SLOT_ALL while another run holds a slot, also one above the count", async () => {
    const d = dir();
    mkdirSync(join(d, "slot-3"));
    writeFileSync(join(d, "slot-3", "pid"), String(process.pid));
    const r = await runTool([d, "sh", "-c", "echo ran"], { env: env({ FACTORY_VAR_TEST_SLOTS: "2", FACTORY_TEST_SLOT_ALL: "1", FACTORY_TEST_SLOT_STRICT: "1", FACTORY_TEST_SLOT_WAIT_SEC: "0" }) });
    expect(r.status).toBe(75);
    expect(r.stdout).not.toContain("ran");
    expect(readdirSync(d)).toEqual(["slot-3"]);
  });

  it("runs without a slot when the slots folder cannot be made", async () => {
    const blocker = join(dir(), "file");
    writeFileSync(blocker, "x");
    const r = await runTool([join(blocker, "slots"), "sh", "-c", "echo ran"], { env: env({ FACTORY_VAR_TEST_SLOTS: "1" }), encoding: "utf8" });
    expect(r.stdout).toContain("running without a slot");
    expect(r.stdout).toContain("ran");
    expect(r.status).toBe(0);
  });

  it("passes the output and the exit code of the command through, and frees its slot", async () => {
    const d = dir();
    const r = await runTool([d, "sh", "-c", "echo hello; exit 3"], { env: env({ FACTORY_VAR_TEST_SLOTS: "1" }), encoding: "utf8" });
    expect(r.stdout).toContain("hello");
    expect(r.status).toBe(3);
    expect(readdirSync(d)).toEqual([]);
  });

  it("lets only as many commands run at once as there are slots", async () => {
    const d = dir();
    const log = join(d, "..", `order-${Date.now()}.txt`);
    const one = (name: string) => new Promise<number>((done) => {
      const c = spawn(tool, [d, "sh", "-c", `echo ${name}-start >> "${log}"; sleep 0.6; echo ${name}-end >> "${log}"`], { env: env({ FACTORY_VAR_TEST_SLOTS: "1" }) });
      c.on("exit", (code) => done(code ?? 1));
    });
    const [a, b] = await Promise.all([one("a"), afterStart(log, "a", () => one("b"))]);
    expect([a, b]).toEqual([0, 0]);
    const lines = spawnSync("cat", [log], { encoding: "utf8" }).stdout.trim().split("\n");
    // Never two inside at the same time: each start is followed by its own end.
    expect(lines).toEqual(["a-start", "a-end", "b-start", "b-end"]);
  });

  it("takes over the slot of a holder that is gone, and runs anyway when the wait is over", async () => {
    const d = dir();
    mkdirSync(join(d, "slot-1"));
    writeFileSync(join(d, "slot-1", "pid"), "999999"); // no such process
    const gone = await runTool([d, "sh", "-c", "echo ran"], { env: env({ FACTORY_VAR_TEST_SLOTS: "1" }), encoding: "utf8" });
    expect(gone.stdout).toContain("ran");
    expect(gone.status).toBe(0);

    mkdirSync(join(d, "slot-1"));
    writeFileSync(join(d, "slot-1", "pid"), String(process.pid)); // held by a live process
    const waited = await runTool([d, "sh", "-c", "echo ran"], { env: env({ FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_SLOT_WAIT_SEC: "0" }), encoding: "utf8" });
    expect(waited.stdout).toContain("running anyway");
    expect(waited.stdout).toContain("ran");
    expect(existsSync(join(d, "slot-1"))).toBe(true); // the other holder keeps its slot
  });

  describe("an agent's own run (FACTORY_TEST_SLOT_AGENT)", () => {
    const go = (d: string, mode: string, extra: Record<string, string> = {}) =>
      runTool([d, "sh", "-c", 'echo "ran a=${FACTORY_TEST_SLOT_AGENT:-}"'], { env: env({ FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_SLOT_WAIT_SEC: "0", FACTORY_TEST_SLOT_AGENT: mode, ...extra }), encoding: "utf8" });
    const heldWorkspace = () => {
      const d = dir();
      mkdirSync(join(d, "workspaces", "team-a", "slot-1"), { recursive: true });
      writeFileSync(join(d, "workspaces", "team-a", "slot-1", "pid"), String(process.pid));
      return d;
    };
    const WS = { FACTORY_WORKSPACE: "team-a", FACTORY_WORKSPACE_TEST_SLOTS: "1" };

    it("full: does not run when no slot comes free in time; the holder keeps its slot", async () => {
      const d = held();
      const r = await go(d, "full");
      expect(r.status).toBe(75);
      expect(r.stdout).not.toContain("ran");
      expect(r.stderr).toContain("the full test run did not start");
      expect(readdirSync(d)).toEqual(["slot-1"]);
    });

    it("full: still runs when the slots folder cannot be made, or with a free slot, and does not pass the variable on", async () => {
      const blocker = join(dir(), "file");
      writeFileSync(blocker, "x");
      const r = await go(join(blocker, "slots"), "full");
      expect(r.stdout).toContain("running without a slot");
      expect(r.stdout).toContain("ran a=\n");
      expect(r.status).toBe(0);
      expect((await go(dir(), "full")).stdout).toBe("ran a=\n");
    });

    it("narrow: runs at once and takes no slot, also when the machine or the workspace slot is taken", async () => {
      const d = held();
      const r = await go(d, "narrow", { FACTORY_TEST_SLOT_WAIT_SEC: "30" });
      expect(r.stdout).toBe("ran a=\n");
      expect(r.status).toBe(0);
      expect(readdirSync(d)).toEqual(["slot-1"]);
      const w = heldWorkspace();
      expect((await go(w, "narrow", { ...WS, FACTORY_TEST_SLOT_WAIT_SEC: "30" })).stdout).toBe("ran a=\n");
      expect(readdirSync(w)).toEqual(["workspaces"]);
    });

    it("without a known mode nothing changes: it runs anyway; the workspace limit holds without a mode and in full mode", async () => {
      const r = await go(held(), "bogus");
      expect(r.stdout).toContain("running anyway");
      expect(r.stdout).toContain("ran");
      for (const mode of ["", "full"]) expect((await go(heldWorkspace(), mode, WS)).status).toBe(75);
    });
  });

  it("waits 6 h by default before a story's test run starts without a slot, and says so", async () => {
    const d = held();
    const run = spawn(process.execPath, [tool, d, "sh", "-c", "echo ran"], { env: env({ FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_SLOT_WAIT_SEC: "" }) });
    let out = "";
    run.stdout.on("data", (c) => (out += c));
    for (let i = 0; i < 200 && !out.includes("waiting for a free slot"); i++) await new Promise((r) => setTimeout(r, 25));
    run.kill();
    expect(out).toContain("(at most 360 min)");
    expect(out).not.toContain("ran");
  });

  it("with 0 slots there is no limit and no folder", async () => {
    const d = join(dir(), "none");
    const r = await runTool([d, "sh", "-c", "echo free"], { env: env({ FACTORY_VAR_TEST_SLOTS: "0" }), encoding: "utf8" });
    expect(r.stdout).toContain("free");
    expect(existsSync(d)).toBe(false);
  });

  it("ignores a cap file that was not written for 4 minutes: a governor that stopped cannot hold tests to one at a time", async () => {
    const d = held();
    writeFileSync(join(d, "cap"), "1");
    const capped = await runTool([d, "sh", "-c", "echo ran"], { env: env({ FACTORY_VAR_TEST_SLOTS: "2", FACTORY_TEST_SLOT_WAIT_SEC: "0" }), encoding: "utf8" });
    expect(capped.stdout).toContain("running anyway");
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(join(d, "cap"), old, old);
    const free = await runTool([d, "sh", "-c", "echo ran"], { env: env({ FACTORY_VAR_TEST_SLOTS: "2", FACTORY_TEST_SLOT_WAIT_SEC: "0" }), encoding: "utf8" });
    expect(free.stdout).toBe("ran\n");
    expect(readdirSync(d).sort()).toEqual(["cap", "slot-1"]); // it took slot 2 and gave it back
  });

  describe("wait records (FACTORY_TEST_SLOT_WAIT_DIR)", () => {
    /** Waits (events, no fixed time) until `ready()` holds. */
    const until = async (ready: () => boolean) => {
      for (let i = 0; i < 600 && !ready(); i++) await new Promise((r) => setTimeout(r, 25));
      expect(ready()).toBe(true);
    };
    const start = (slots: string, waits: string) => {
      const child = spawn(tool, [slots, "sh", "-c", "echo ran"], { env: env({ FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_SLOT_WAIT_DIR: waits }) });
      let out = "";
      child.stdout.on("data", (b: Buffer) => { out += b.toString(); });
      const exited = new Promise<number | null>((r) => child.on("exit", (c) => r(c)));
      return { child, exited, out: () => out };
    };

    it("a wait leaves one .done file whose last touch is not before the start", async () => {
      const slots = held();
      const waits = dir();
      const began = Date.now();
      const run = start(slots, waits);
      await until(() => readdirSync(waits).some((f) => f.endsWith(".wait")));
      expect(readdirSync(waits)[0]).toMatch(/^\d+-\d+\.wait$/);
      rmSync(join(slots, "slot-1"), { recursive: true });
      expect(await run.exited).toBe(0);
      const files = readdirSync(waits);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^\d+-\d+\.done$/);
      expect(statSync(join(waits, files[0]!)).mtimeMs).toBeGreaterThanOrEqual(began);
      expect(run.out()).toContain("ran");
    });

    it("no wait leaves no file", async () => {
      const waits = dir();
      const r = await runTool([dir(), "sh", "-c", "echo ran"], { env: env({ FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_SLOT_WAIT_DIR: waits }), encoding: "utf8" });
      expect(r.stdout).toBe("ran\n");
      expect(readdirSync(waits)).toEqual([]);
    });

    it("a wait folder that cannot be written still runs the command, with the same output lines", async () => {
      const slots = held();
      const run = start(slots, join(dir(), "missing", "deeper"));
      await until(() => run.out().includes("waiting for a free slot"));
      rmSync(join(slots, "slot-1"), { recursive: true });
      expect(await run.exited).toBe(0);
      expect(run.out()).toMatch(/got a slot after \d+ s\nran\n/);
    });

    it("a killed wait leaves a .wait file that was touched while it waited", async () => {
      const slots = held();
      const waits = dir();
      const run = start(slots, waits);
      await until(() => readdirSync(waits).some((f) => f.endsWith(".wait")));
      const file = join(waits, readdirSync(waits)[0]!);
      const first = statSync(file).mtimeMs;
      await until(() => statSync(file).mtimeMs > first);
      run.child.kill("SIGKILL");
      await run.exited;
      expect(readdirSync(waits)).toEqual([file.slice(waits.length + 1)]);
      expect(statSync(file).mtimeMs).toBeGreaterThan(first);
    });
  });
});

describe.concurrent("tools/test-slot: taking over a stale slot (#1029)", () => {
  const OLD_START = "Mon Jan  1 00:00:00 2001";
  const strict = (extra: Record<string, string> = {}) => env({ FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_SLOT_WAIT_SEC: "0", FACTORY_TEST_SLOT_STRICT: "1", ...extra });
  const go = (d: string, extra: Record<string, string> = {}, args = ["echo", "ran"]) => runTool([d, ...args], { env: strict(extra), encoding: "utf8" });
  /** A slots folder whose slot-1 has these files. */
  const slotWith = (files: Record<string, string>) => {
    const d = dir();
    mkdirSync(join(d, "slot-1"));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(d, "slot-1", name), text);
    return d;
  };
  const age = (path: string) => {
    const old = new Date(Date.now() - 31_000);
    utimesSync(path, old, old);
  };
  const oneLine = (text: string) => text.trim().replace(/\s+/g, " ");
  const lstart = (pid: number) =>
    oneLine(spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC0" }, encoding: "utf8" }).stdout);
  const expectTaken = (d: string, r: { stdout: string; status: number | null }) => {
    expect(r.stdout).toBe("ran\n");
    expect(r.status).toBe(0);
    expect(readdirSync(d)).toEqual([]);
  };

  it.each(["", "0", "-5", "1.5", "abc", "\n"])("takes over a slot whose pid is %j", async (pid) => {
    const d = slotWith({ pid });
    expectTaken(d, await go(d));
  });

  it("leaves a new folder without a pid alone, and takes it over after 30 s", async () => {
    const d = slotWith({});
    expect((await go(d)).status).toBe(75);
    expect(existsSync(join(d, "slot-1"))).toBe(true);
    age(join(d, "slot-1"));
    expectTaken(d, await go(d));
  });

  it("keeps an old slot whose pid cannot be read", async () => {
    const d = slotWith({});
    mkdirSync(join(d, "slot-1", "pid")); // reading it fails (also as root), but not with "no such file"
    age(join(d, "slot-1"));
    expect((await go(d)).status).toBe(75);
    expect(readdirSync(join(d, "slot-1"))).toEqual(["pid"]);
  });

  it("takes over the slot of a reused pid; the real start time, no start and an empty start keep it", async () => {
    const reused = slotWith({ pid: String(process.pid), start: OLD_START });
    expectTaken(reused, await go(reused));
    const kept: Record<string, string>[] = [{ start: `${lstart(process.pid)}\n` }, {}, { start: "" }];
    for (const files of kept) {
      const d = slotWith({ pid: String(process.pid), ...files });
      expect((await go(d)).status).toBe(75);
      expect(readFileSync(join(d, "slot-1", "pid"), "utf8")).toBe(String(process.pid));
    }
  });

  it("records pid and start time, in UTC whatever the TZ, and leaves no temporary file", async () => {
    const d = dir();
    const probe = 'ls "$0/slot-1"; cat "$0/slot-1/start"; LC_ALL=C TZ=UTC0 ps -o lstart= -p "$(cat "$0/slot-1/pid")"';
    const lines = (await go(d, { TZ: "Pacific/Auckland" }, ["sh", "-c", probe, d])).stdout.trim().split("\n").map(oneLine);
    expect(lines).toHaveLength(4);
    expect(lines.slice(0, 2)).toEqual(["pid", "start"]);
    expect(lines[2]).toBe(lines[3]);
  });

  it("a holder and a waiter with different time zones agree: the slot stays taken", async () => {
    const d = dir();
    // the command of the holder starts the waiter, so the waiter runs while the slot is held
    const r = await go(d, { TZ: "Pacific/Auckland", W: tool }, ["sh", "-c", 'TZ=America/New_York "$W" "$0" echo inside; echo "code=$?"', d]);
    expect(r.stdout).toBe("code=75\n");
  });

  it("without ps a live holder keeps its slot, and a new slot has no start file", async () => {
    const none = { FACTORY_TEST_SLOT_PS: "/nonexistent" };
    expect((await go(slotWith({ pid: String(process.pid), start: OLD_START }), none)).status).toBe(75);
    const d = dir();
    expect((await go(d, none, ["ls", join(d, "slot-1")])).stdout).toBe("pid\n");
    expect(readdirSync(d)).toEqual([]);
  });

  it("the same holds for a workspace slot", async () => {
    const d = dir();
    const slot = join(d, "workspaces", "team-a", "slot-1");
    mkdirSync(slot, { recursive: true });
    writeFileSync(join(slot, "pid"), "");
    const r = await go(d, { FACTORY_WORKSPACE: "team-a", FACTORY_WORKSPACE_TEST_SLOTS: "1" });
    expect(r.stdout).toBe("ran\n");
    expect(readdirSync(join(d, "workspaces", "team-a"))).toEqual([]);
  });

  it("does not take over while another process holds the lock; a lock that was left behind is superseded", async () => {
    const d = slotWith({ pid: "" });
    mkdirSync(join(d, "slot-1.lock.1"));
    expect((await go(d)).status).toBe(75);
    expect(readdirSync(d).sort()).toEqual(["slot-1", "slot-1.lock.1"]);
    age(join(d, "slot-1.lock.1"));
    expectTaken(d, await go(d)); // the stale lock is superseded by the next one, which is removed again when done
  });

  it("a stale takeover does not remove a newer lock that another process made", async () => {
    const d = slotWith({ pid: "" });
    mkdirSync(join(d, "slot-1.lock.1"));
    age(join(d, "slot-1.lock.1"));
    mkdirSync(join(d, "slot-1.lock.2")); // the replacement, made by another waiter: fresh, so it is not touched
    const r = await go(d, { FACTORY_TEST_SLOT_WAIT_SEC: "0" });
    expect(r.status).toBe(75);
    expect(readdirSync(d).sort()).toEqual(["slot-1", "slot-1.lock.1", "slot-1.lock.2"]); // the newer lock is untouched
  });

  it("does not remove a slot that names another holder by now", async () => {
    const d = dir();
    expect((await go(d, {}, ["sh", "-c", 'echo 999999 > "$0/slot-1/pid"', d])).status).toBe(0);
    expect(readFileSync(join(d, "slot-1", "pid"), "utf8")).toBe("999999\n");
  });

  // macOS only for now: on Linux this race does not always come out the way the test sets it up (#1242).
  it.skipIf(process.platform === "linux")("two waiters that saw the same stale holder: only one command is in the slot", { timeout: 30_000 }, async ({ onTestFinished }) => {
    const d = slotWith({ pid: String(process.pid), start: OLD_START });
    const w = dir();
    // A ps that, asked about the old holder, answers only when both waiters have asked. One gets its answer at once; the
    // other one when the first command is already in the slot, so what it saw is out of date by then. Only the first
    // question of each waiter is held back.
    const ps = join(w, "ps");
    writeFileSync(ps, `#!/bin/sh
for last; do :; done
if [ "$last" = "${process.pid}" ] && mkdir "${w}/asked.$PPID" 2>/dev/null; then
  i=0; while [ "$(ls "${w}" | grep -c '^asked')" -lt 2 ] && [ $i -lt 1200 ]; do sleep 0.02; i=$((i+1)); done
  if ! mkdir "${w}/first.lock" 2>/dev/null; then
    ${waitForFile(w, "inside")}
    : > "${w}/late"
  fi
fi
exec ps "$@"
`);
    chmodSync(ps, 0o755);
    const script = `mkdir "${w}/inside" || : > "${w}/overlap"; ${waitForFile(w, "go")}; rmdir "${w}/inside"`;
    const outs = ["", ""];
    const runs = outs.map((_, i) => {
      const c = spawn(tool, [d, "sh", "-c", script], { env: env({ FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_SLOT_PS: ps }) });
      c.stdout.on("data", (b: Buffer) => { outs[i] += b.toString(); });
      return { c, exited: new Promise<number | null>((r) => c.on("exit", (code) => r(code))) };
    });
    onTestFinished(() => {
      writeFileSync(join(w, "go"), "");
      for (const r of runs) r.c.kill("SIGTERM");
    });
    // the late waiter has its out-of-date answer, and one of the two says it waits (or, wrongly, both are inside)
    const settled = () => existsSync(join(w, "overlap")) || (existsSync(join(w, "late")) && outs.some((o) => o.includes("waiting for a free slot")));
    for (let i = 0; i < 800 && !settled(); i++) await new Promise((r) => setTimeout(r, 25));
    expect(settled()).toBe(true);
    expect(existsSync(join(w, "overlap"))).toBe(false);
    writeFileSync(join(w, "go"), "");
    expect(await Promise.all(runs.map((r) => r.exited))).toEqual([0, 0]);
    expect(existsSync(join(w, "overlap"))).toBe(false);
    expect(readdirSync(d)).toEqual([]);
  });
});

describe.concurrent("tools/test-slot time limit", () => {
  const procTree = resolve("dist/steps/proc-tree.js");
  beforeAll(() => {
    if (!existsSync(procTree)) throw new Error("dist/steps/proc-tree.js is missing — run `npm run build` first");
  });

  const limitEnv = (extra: Record<string, string> = {}) => env({ FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_NICE: "0", ...extra });
  const run = (d: string, args: string[], extra: Record<string, string> = {}) =>
    new Promise<{ code: number; stdout: string; ms: number }>((done) => {
      const t0 = Date.now();
      let stdout = "";
      const c = spawn(tool, [d, ...args], { env: limitEnv(extra) });
      c.stdout.on("data", (b) => (stdout += String(b)));
      c.on("exit", (code) => done({ code: code ?? -1, stdout, ms: Date.now() - t0 }));
    });
  const dead = (pid: number) => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  const pidOf = async (file: string) => {
    for (let i = 0; i < 400; i++) {
      try {
        const n = Number(readFileSync(file, "utf8").trim());
        if (n > 0) return n;
      } catch { /* not there yet */ }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`no pid in ${file}`);
  };
  const kill = (pid: number | undefined) => {
    try { if (pid) process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  };
  // A parent that starts $CHILD in its own process group, writes its pid and stays alive until $GO exists.
  const parent = 'const {spawn}=require("child_process"),fs=require("fs");spawn("/bin/sh",["-c",process.env.CHILD],{detached:true,stdio:"ignore"}).unref();fs.writeFileSync(process.env.PIDF,process.pid+"\\n");const t=setInterval(()=>{if(process.env.GO&&fs.existsSync(process.env.GO)){clearInterval(t);process.exit(0)}},50)';
  const stopLine = /^test-slot: stopped after \d+ s — the time limit is 1 s$/m;
  const tmp = () => mkdtempSync(join(tmpdir(), "tl-"));

  it("stops a detached grandchild at the limit, prints the stop line, exits 124 and frees the slot", async () => {
    const d = dir();
    const w = tmp();
    let gc: number | undefined;
    let p: number | undefined;
    try {
      const r = await run(d, ["node", "-e", parent], { FACTORY_TEST_SLOT_LIMIT_SEC: "1", CHILD: `echo $$ > ${w}/gc; exec sleep 60`, PIDF: join(w, "p") });
      gc = await pidOf(join(w, "gc"));
      p = await pidOf(join(w, "p"));
      expect(r.code).toBe(124);
      expect(r.stdout.trim().split("\n").pop()).toMatch(stopLine);
      expect(dead(p)).toBe(true);
      expect(dead(gc)).toBe(true);
      expect(readdirSync(d)).toEqual([]);
    } finally {
      kill(gc);
      kill(p);
    }
  });

  it("stops a child that was orphaned right away", async () => {
    const d = dir();
    const w = tmp();
    let o: number | undefined;
    try {
      const r = await run(d, ["sh", "-c", `(sleep 60 & echo $! > ${w}/o); sleep 60`], { FACTORY_TEST_SLOT_LIMIT_SEC: "1", FACTORY_TEST_SLOT_TRACK_MS: "100" });
      o = await pidOf(join(w, "o"));
      expect(r.code).toBe(124);
      expect(dead(o)).toBe(true);
    } finally {
      kill(o);
    }
  });

  it("stops a detached grandchild when the command ends, and the track file does not keep it", { timeout: 30_000 }, async () => {
    const d = dir();
    const w = tmp();
    const track = join(w, "track");
    // A ps that says when two of its tables held the grandchild. The tracker reads one table at a time, so when the
    // second one is read, it has noted the grandchild from the first.
    const markPs = join(w, "ps");
    writeFileSync(markPs, `#!/bin/sh\nt=$(ps "$@") || exit 1\ng=$(cat ${w}/gc 2>/dev/null)\nif [ -n "$g" ] && printf '%s\\n' "$t" | grep -q "^ *$g "; then\n  if [ -f ${w}/once ]; then : > ${w}/twice; else : > ${w}/once; fi\nfi\nprintf '%s\\n' "$t"\n`);
    chmodSync(markPs, 0o755);
    let gc: number | undefined;
    try {
      // the command stays up until the tracker has noted the grandchild
      const first = run(d, ["node", "-e", parent], { FACTORY_TEST_SLOT_TRACK_FILE: track, FACTORY_TEST_SLOT_TRACK_MS: "100", FACTORY_TEST_SLOT_PS: markPs, CHILD: `echo $$ > ${w}/gc; exec sleep 60`, PIDF: join(w, "p"), GO: join(w, "go") });
      gc = await pidOf(join(w, "gc"));
      await pidOf(join(w, "p"));
      for (let i = 0; i < 800 && !existsSync(join(w, "twice")); i++) await new Promise((r) => setTimeout(r, 25));
      expect(existsSync(join(w, "twice"))).toBe(true);
      writeFileSync(join(w, "go"), "");
      const r = await first;
      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(/^test-slot: stopped a process the tests left behind: sleep 60 \(running \d+ s\)$/m);
      expect(dead(gc)).toBe(true);
      expect(readFileSync(track, "utf8")).toBe("");
    } finally {
      kill(gc);
    }
  });

  it("stops what an earlier call remembered in the track file, at the limit too", async () => {
    const w = tmp();
    const track = join(w, "track");
    const old = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    try {
      const start = spawnSync("ps", ["-o", "lstart=", "-p", String(old.pid)], { env: { ...process.env, LC_ALL: "C" }, encoding: "utf8" }).stdout.trim().replace(/\s+/g, " ");
      writeFileSync(track, `${old.pid} 1 ${start}\n`);
      const r = await run(dir(), ["sleep", "30"], { FACTORY_TEST_SLOT_LIMIT_SEC: "1", FACTORY_TEST_SLOT_TRACK_FILE: track });
      expect(r.code).toBe(124);
      expect(r.stdout.trim().split("\n").pop()).toMatch(stopLine);
      await new Promise<void>((done) => (old.exitCode !== null || old.signalCode !== null ? done() : old.on("exit", () => done())));
      expect(readFileSync(track, "utf8")).not.toMatch(new RegExp(`^${old.pid} `, "m"));
    } finally {
      kill(old.pid);
    }
  });

  it("keeps stopping until a detached child that ignores TERM is confirmed and killed, when ps is slow and the group dies at once", { timeout: 30_000 }, async ({ onTestFinished }) => {
    const d = dir();
    const w = tmp();
    // a ps that answers after 0.2 s: slower than the group takes to die, and well inside every read the tool makes. The
    // shortest is the one after SIGKILL: the signal goes out at 5 s and the stop ends at 6 s. 0.5 s left too little of
    // that second for the real ps (and the shell) on a busy machine.
    const slowPs = join(w, "ps");
    writeFileSync(slowPs, '#!/bin/sh\nsleep 0.2\nexec ps "$@"\n');
    chmodSync(slowPs, 0o755);
    // a cleanup per test (these tests run at the same time): the whole groups, whatever the result
    const procs = new Watched();
    onTestFinished(() => procs.kill());
    procs.file(join(w, "gc"));
    procs.file(join(w, "p"));
    // the parent dies on TERM at once; the child keeps running in its own group and ignores TERM. The limit leaves the
    // child time to start, and the tool time for several looks (one every 2 s), on a busy machine: a child that no look
    // has seen while the parent lived can never be found. With 3 s there was one look, with about 1 s for the slow ps.
    const r = await run(d, ["node", "-e", parent], { FACTORY_TEST_SLOT_LIMIT_SEC: "12",FACTORY_TEST_SLOT_PS: slowPs, CHILD: `trap "" TERM; echo $$ > ${w}/gc; exec sleep 60`, PIDF: join(w, "p") });
    const gc = await pidOf(join(w, "gc"));
    const p = await pidOf(join(w, "p"));
    expect(r.code).toBe(124);
    expect(dead(p)).toBe(true);
    expect(dead(gc)).toBe(true);
  });

  it("still stops the process group when ps does not work", async () => {
    const d = dir();
    const w = tmp();
    let bg: number | undefined;
    try {
      const r = await run(d, ["sh", "-c", `sleep 60 & echo $! > ${w}/bg; wait`], { FACTORY_TEST_SLOT_LIMIT_SEC: "1", FACTORY_TEST_SLOT_PS: "/nonexistent" });
      bg = await pidOf(join(w, "bg"));
      expect(r.code).toBe(124);
      expect(r.stdout).toMatch(stopLine);
      expect(dead(bg)).toBe(true);
    } finally {
      kill(bg);
    }
  });

  it("kills a command that traps TERM after 5 s", async ({ onTestFinished }) => {
    const d = dir();
    const w = tmp();
    const procs = new Watched();
    onTestFinished(() => procs.kill());
    procs.file(join(w, "p"));
    const r = await run(d, ["sh", ...stubbornArgs(join(w, "p"))], { FACTORY_TEST_SLOT_LIMIT_SEC: "1" });
    const p = await pidOf(join(w, "p"));
    expect(r.code).toBe(124);
    expect(r.ms).toBeGreaterThan(5500);
    expect(r.ms).toBeLessThan(9500);
    expect(dead(p)).toBe(true);
  });

  it("does not count the slot wait against the limit", async () => {
    const d = dir();
    const w = tmp();
    mkdirSync(join(d, "slot-1"));
    writeFileSync(join(d, "slot-1", "pid"), String(process.pid));
    const started = join(w, "s");
    const done = run(d, ["sleep", "0.3"], { FACTORY_TEST_SLOT_LIMIT_SEC: "1", FACTORY_TEST_SLOT_STARTED_FILE: started });
    await new Promise((r) => setTimeout(r, 1500));
    const freedAt = Date.now();
    rmSync(join(d, "slot-1"), { recursive: true });
    const r = await done;
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("stopped after");
    expect(Number(readFileSync(started, "utf8"))).toBeGreaterThanOrEqual(Math.floor(freedAt / 1000));
  });

  it("writes the started file when there is no wait and no limit", async () => {
    const started = join(tmp(), "s");
    const before = Math.floor(Date.now() / 1000);
    const r = await run(dir(), ["echo", "ran"], { FACTORY_TEST_SLOT_STARTED_FILE: started });
    expect(r.code).toBe(0);
    const n = Number(readFileSync(started, "utf8"));
    expect(n).toBeGreaterThanOrEqual(before);
    expect(n).toBeLessThanOrEqual(Math.ceil(Date.now() / 1000));
  });

  it("reads the cap again while it waits: when the cap goes, a waiting test run takes the second slot", async () => {
    const d = held();
    writeFileSync(join(d, "cap"), "1");
    let out = "";
    const c = spawn(tool, [d, "sh", "-c", "echo ran"], { env: env({ FACTORY_VAR_TEST_SLOTS: "2" }) });
    c.stdout.on("data", (b) => (out += String(b)));
    const done = new Promise<number>((r) => c.on("exit", (code) => r(code ?? 1)));
    for (let i = 0; i < 200 && !out.includes("waiting for a free slot"); i++) await new Promise((r) => setTimeout(r, 25));
    expect(out).toContain("1 test run(s) are already working");
    rmSync(join(d, "cap"));
    expect(await done).toBe(0);
    expect(out).toContain("got a slot after");
    expect(out).toContain("ran");
    expect(existsSync(join(d, "slot-1"))).toBe(true); // the other holder keeps its slot
  });
});

// Next to the time limit group on purpose: vitest runs neighbouring concurrent suites together, so the 5 s cases here
// wait inside the 12 s case of that group instead of after it.
// macOS only for now: on Linux these race the process table and sometimes miss a process (#1242).
describe.concurrent.skipIf(process.platform === "linux")("tools/test-slot: what the tests leave behind (#994)", () => {
  /** Without the outer run's own variables: only what a case sets counts. */
  const leftEnv = (extra: Record<string, string>) => {
    const e: Record<string, string | undefined> = env({ FACTORY_VAR_TEST_SLOTS: "0", FACTORY_TEST_NICE: "0", FACTORY_TEST_SLOT_TRACK_MS: "100" });
    for (const k of ["FACTORY_TEST_SLOT_TRACK_FILE", "FACTORY_TEST_SLOT_WAIT_DIR", "FACTORY_TEST_SLOT_LIMIT_SEC", "FACTORY_TEST_SLOT_PS"]) delete e[k];
    return { ...e, ...extra } as NodeJS.ProcessEnv;
  };
  const setup = () => {
    const w = mkdtempSync(join(tmpdir(), "left-"));
    const reports = join(w, "reports");
    mkdirSync(reports);
    return { w, reports, tracked: { FACTORY_TEST_SLOT_TRACK_FILE: join(w, "track"), FACTORY_TEST_SLOT_WAIT_DIR: reports } };
  };
  const run = (args: string[], extra: Record<string, string>) =>
    new Promise<{ code: number; stdout: string; ms: number }>((done) => {
      const t0 = Date.now();
      let stdout = "";
      const c = spawn(tool, [dir(), ...args], { env: leftEnv(extra), stdio: ["ignore", "pipe", "ignore"] });
      c.stdout!.on("data", (b) => (stdout += String(b)));
      c.on("close", (code) => done({ code: code ?? -1, stdout, ms: Date.now() - t0 }));
    });
  const pid = (file: string) => Number(readFileSync(file, "utf8").trim());
  const isAlive = (p: number) => {
    try {
      process.kill(p, 0);
      return true;
    } catch {
      return false;
    }
  };
  const kill = (file: string) => {
    try { process.kill(pid(file), "SIGKILL"); } catch { /* gone */ }
  };
  const report = (reports: string) => readdirSync(reports).filter((n) => n.endsWith(".leftovers")).map((n) => JSON.parse(readFileSync(join(reports, n), "utf8")));
  /** Leaves `sleep 60` in the background; its pid goes to <w>/bg. Its output goes nowhere, so it does not hold the pipe. */
  const leave = (w: string, code = 0) => ["sh", "-c", `echo before; sleep 60 >/dev/null 2>&1 & echo $! > ${w}/bg; sleep 0.3; exit ${code}`];

  it("stops a background process, names it in one line, keeps the exit code and writes the report", async ({ onTestFinished }) => {
    const s = setup();
    onTestFinished(() => kill(join(s.w, "bg")));
    const r = await run(leave(s.w, 3), s.tracked);
    expect(r.code).toBe(3);
    expect(r.stdout).toMatch(/^before\ntest-slot: stopped a process the tests left behind: sleep 60 \(running \d+ s\)\n$/);
    expect(isAlive(pid(join(s.w, "bg")))).toBe(false);
    expect(report(s.reports)).toEqual([{ version: 1, stopped: [{ program: "sleep", ageSec: expect.any(Number) }], kept: 0 }]);
  });

  it("finds a process that detached and lost its parent at once, at the default polling interval", async ({ onTestFinished }) => {
    const s = setup();
    onTestFinished(() => kill(join(s.w, "gc")));
    // node, not a program of the system: macOS shows the environment (and so the mark) of such a process only
    const orphan = `const c=require("child_process").spawn(process.execPath,["-e","setTimeout(()=>{},60000)"],{detached:true,stdio:"ignore"});c.unref();require("fs").writeFileSync(${JSON.stringify(join(s.w, "gc"))},String(c.pid));`;
    const r = await run([process.execPath, "-e", orphan], { ...s.tracked, FACTORY_TEST_SLOT_TRACK_MS: "2000" });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("stopped a process the tests left behind: ");
    expect(isAlive(pid(join(s.w, "gc")))).toBe(false);
  });

  it("kills a leftover that ignores SIGTERM after about 5 s", async ({ onTestFinished }) => {
    const s = setup();
    const procs = new Watched();
    onTestFinished(() => procs.kill());
    const file = join(s.w, "stubborn");
    procs.file(file);
    const [, script, tag] = stubbornArgs(file);
    const r = await run(["sh", "-c", `sh -c "$0" "$1" >/dev/null 2>&1 & while [ ! -s ${file} ]; do sleep 0.05; done; exit 2`, script!, tag!], s.tracked);
    expect(r.code).toBe(2);
    expect(r.ms).toBeGreaterThan(5000);
    expect(r.ms).toBeLessThan(10_000);
    expect(isAlive(pid(file))).toBe(false);
  });

  it("never touches a process that is not from the tests", async () => {
    const s = setup();
    const own = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
    try {
      const r = await run(["true"], s.tracked);
      expect(r.stdout).not.toContain("stopped a process");
      expect(isAlive(own.pid!)).toBe(true);
      expect(report(s.reports)[0]).toMatchObject({ stopped: [], kept: 0 });
    } finally {
      own.kill("SIGKILL");
    }
  });

  it("stops nothing without a track file", async ({ onTestFinished }) => {
    const s = setup();
    onTestFinished(() => kill(join(s.w, "bg")));
    const r = await run(leave(s.w), { FACTORY_TEST_SLOT_WAIT_DIR: s.reports });
    expect(r.stdout).toBe("before\n");
    expect(isAlive(pid(join(s.w, "bg")))).toBe(true);
    expect(report(s.reports)).toEqual([]);
  });

  it("does not give the command the track file, and marks it", async () => {
    const s = setup();
    const probe = 'console.log(process.env.FACTORY_TEST_SLOT_TRACK_FILE ?? "none", Object.keys(process.env).filter((k) => k.startsWith("FACTORY_TEST_SLOT_TAG_")).length)';
    const r = await run([process.execPath, "-e", probe], s.tracked);
    expect(r.stdout).toBe("none 1\n");
  });

  it("says that the check could not run when ps fails, and keeps the exit code", async ({ onTestFinished }) => {
    const s = setup();
    onTestFinished(() => kill(join(s.w, "bg")));
    const r = await run(leave(s.w, 4), { ...s.tracked, FACTORY_TEST_SLOT_PS: "/nonexistent" });
    expect(r.code).toBe(4);
    expect(r.stdout).toContain("test-slot: cannot look for processes the tests left behind (ps did not answer) — none stopped\n");
    expect(report(s.reports)).toEqual([{ version: 1, stopped: [], kept: 0, unchecked: true }]);
  });

  /** A ps that works for the detail table; after it, only the first `allowed` plain reads work. */
  const failingPs = (w: string, allowed: number) => {
    const file = join(w, "ps");
    const script = [
      "#!/bin/sh",
      `case "$*" in *pgid=*) touch ${w}/seen; exec ps "$@";; *-wwE*) exec ps "$@";; esac`,
      `if [ -e ${w}/seen ]; then echo x >> ${w}/n; [ "$(wc -l < ${w}/n)" -le ${allowed} ] || exit 1; fi`,
      'exec ps "$@"',
    ];
    writeFileSync(file, `${script.join("\n")}\n`);
    chmodSync(file, 0o755);
    return file;
  };

  it("signals nothing and says so when the table is gone before SIGTERM", async ({ onTestFinished }) => {
    const s = setup();
    onTestFinished(() => kill(join(s.w, "bg")));
    const r = await run(leave(s.w, 5), { ...s.tracked, FACTORY_TEST_SLOT_PS: failingPs(s.w, 0) });
    expect(r.code).toBe(5);
    expect(r.stdout).toMatch(/could not finish \(ps did not answer\) — 1 not confirmed stopped/);
    expect(r.stdout).not.toContain("stopped a process");
    expect(isAlive(pid(join(s.w, "bg")))).toBe(true);
    expect(report(s.reports)).toEqual([{ version: 1, stopped: [], kept: 0, unchecked: true }]);
  });

  it("does not kill and says so when the table is gone before SIGKILL", async ({ onTestFinished }) => {
    const s = setup();
    const procs = new Watched();
    onTestFinished(() => procs.kill());
    const file = join(s.w, "stubborn");
    procs.file(file);
    const [, script, tag] = stubbornArgs(file);
    const r = await run(["sh", "-c", `sh -c "$0" "$1" >/dev/null 2>&1 & while [ ! -s ${file} ]; do sleep 0.05; done; exit 6`, script!, tag!], { ...s.tracked, FACTORY_TEST_SLOT_PS: failingPs(s.w, 1) });
    expect(r.code).toBe(6);
    expect(r.stdout).toMatch(/could not finish \(ps did not answer\) — \d+ not confirmed stopped/);
    expect(isAlive(pid(file))).toBe(true);
    expect(report(s.reports)[0]).toMatchObject({ unchecked: true });
  });

  it("gives a process that shows up while the first stop runs the same 5 s before SIGKILL", { timeout: 30_000 }, async ({ onTestFinished }) => {
    const s = setup();
    const procs = new Watched();
    onTestFinished(() => procs.kill());
    procs.file(join(s.w, "apid"));
    procs.file(join(s.w, "bpid"));
    const b = join(s.w, "b.sh");
    const a = join(s.w, "a.sh");
    // a ignores TERM only until it is told to end: then it starts b (which ignores TERM too) and ends. b is found only after a is stopped.
    writeFileSync(b, `trap "" TERM\necho $$ > ${s.w}/bpid\nwhile :; do sleep 0.1; done\n`);
    writeFileSync(a, `trap 'sh ${b} >/dev/null 2>&1 & exit 0' TERM\necho $$ > ${s.w}/apid\nwhile :; do sleep 0.1; done\n`);
    const r = await run(["sh", "-c", `sh ${a} >/dev/null 2>&1 & sleep 0.5`], s.tracked);
    expect(r.code).toBe(0);
    expect(r.ms).toBeGreaterThan(4500);
    expect(isAlive(pid(join(s.w, "bpid")))).toBe(false);
  });

  it("at the time limit prints and records what it stopped, before the stop line, and exits 124", async ({ onTestFinished }) => {
    const s = setup();
    onTestFinished(() => kill(join(s.w, "bg")));
    const r = await run(["sh", "-c", `sleep 60 >/dev/null 2>&1 & echo $! > ${s.w}/bg; wait`], { ...s.tracked, FACTORY_TEST_SLOT_LIMIT_SEC: "1" });
    expect(r.code).toBe(124);
    const lines = r.stdout.trim().split("\n");
    expect(lines.at(-1)).toMatch(/^test-slot: stopped after \d+ s — the time limit is 1 s$/);
    expect(lines.slice(0, -1)).toContainEqual(expect.stringMatching(/stopped a process the tests left behind: sleep 60/));
    expect(report(s.reports)[0]).toMatchObject({ atLimit: true, stopped: [{ program: "sleep" }] });
  });
});


describe.concurrent("workers from the governor", () => {
  const probe = 'echo "w=$SCF_TEST_WORKERS g=$GRADLE_OPTS j=$JDK_JAVA_OPTIONS"';
  const BUSY = "test-slot: the machine is busy — the tests use at most 3 workers\n";
  const OPT = "-Dorg.gradle.workers.max";
  /** A slots folder with a `workers` file (of the given age in minutes), a work folder and a home folder; the user's own settings are cleared. */
  function setup(content: string | null = "3", ageMin = 0) {
    const d = dir();
    const cwd = mkdtempSync(join(tmpdir(), "work-"));
    const home = mkdtempSync(join(tmpdir(), "home-"));
    if (content !== null) {
      writeFileSync(join(d, "workers"), content);
      if (ageMin) utimesSync(join(d, "workers"), new Date(Date.now() - ageMin * 60_000), new Date(Date.now() - ageMin * 60_000));
    }
    const go = (extra: Record<string, string> = {}, args: string[] = ["sh", "-c", probe], at = cwd) => {
      const e: Record<string, string | undefined> = { ...env({ FACTORY_VAR_TEST_SLOTS: "0", HOME: home, GRADLE_USER_HOME: join(home, ".gradle"), ...extra }) };
      for (const k of ["SCF_TEST_WORKERS", "GRADLE_OPTS", "JAVA_OPTS", "JDK_JAVA_OPTIONS"]) if (!(k in extra)) delete e[k];
      return runTool([d, ...args], { env: e as NodeJS.ProcessEnv, cwd: at, encoding: "utf8" });
    };
    return { d, cwd, home, go };
  }
  const props = (folder: string, text: string) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "gradle.properties"), text);
  };

  it("sets SCF_TEST_WORKERS and the Gradle setting, after what was already in GRADLE_OPTS", async () => {
    const s = setup();
    expect((await s.go()).stdout).toBe(`${BUSY}w=3 g=${OPT}=3 j=${OPT}=3\n`);
    expect((await s.go({ GRADLE_OPTS: "-Xmx2g" })).stdout).toBe(`${BUSY}w=3 g=-Xmx2g ${OPT}=3 j=${OPT}=3\n`);
  });

  it("keeps a lower value of the user and says nothing", async () => {
    const s = setup();
    expect((await s.go({ SCF_TEST_WORKERS: "2", GRADLE_OPTS: `${OPT}=1` })).stdout).toBe(`w=2 g=${OPT}=1 j=\n`);
    props(s.cwd, "org.gradle.workers.max=2\n");
    expect((await s.go({ SCF_TEST_WORKERS: "3" })).stdout).toBe("w=3 g= j=\n");
    const t = setup();
    props(join(t.home, ".gradle"), "org.gradle.workers.max = 1\n");
    expect((await t.go({ SCF_TEST_WORKERS: "1" })).stdout).toBe("w=1 g= j=\n");
  });

  it("keeps a lower value in JDK_JAVA_OPTIONS, which the JVM reads too", async () => {
    const s = setup();
    expect((await s.go({ SCF_TEST_WORKERS: "1", JDK_JAVA_OPTIONS: `${OPT}=1` })).stdout).toBe(`w=1 g= j=${OPT}=1\n`);
  });

  it("lowers a higher value of the user", async () => {
    const s = setup();
    expect((await s.go({ SCF_TEST_WORKERS: "8", GRADLE_OPTS: `${OPT}=8` })).stdout).toBe(`${BUSY}w=3 g=${OPT}=8 ${OPT}=3 j=${OPT}=3\n`);
    props(s.cwd, "org.gradle.workers.max=8\n");
    expect((await s.go({ SCF_TEST_WORKERS: "1" })).stdout).toContain(`g=${OPT}=3`);
  });

  it("settles conflicting sources by their order: the later -D wins, GRADLE_OPTS comes after JAVA_OPTS", async () => {
    const s = setup();
    // JAVA_OPTS says 1, but GRADLE_OPTS comes later and says 8: the limit is put after both
    expect((await s.go({ SCF_TEST_WORKERS: "1", JAVA_OPTS: `${OPT}=1`, GRADLE_OPTS: `${OPT}=8` })).stdout).toContain(`g=${OPT}=8 ${OPT}=3`);
    // repeated -D in one variable: the last one counts
    expect((await s.go({ SCF_TEST_WORKERS: "1", GRADLE_OPTS: `${OPT}=8 ${OPT}=2` })).stdout).toBe(`w=1 g=${OPT}=8 ${OPT}=2 j=\n`);
    expect((await s.go({ SCF_TEST_WORKERS: "1", GRADLE_OPTS: `${OPT}=2 ${OPT}=8` })).stdout).toContain(`${OPT}=8 ${OPT}=3`);
    // a lower value on the command line (what a wrapper script made of GRADLE_OPTS) is kept
    expect((await s.go({ SCF_TEST_WORKERS: "1" }, ["sh", "-c", probe, "x", `${OPT}=2`])).stdout).toBe("w=1 g= j=\n");
  });

  it("reads gradle.properties in Java properties syntax: a white space separator, the last duplicate, a continued line", async () => {
    const s = setup();
    props(s.cwd, "org.gradle.workers.max 1\n");
    expect((await s.go({ SCF_TEST_WORKERS: "1" })).stdout).toBe("w=1 g= j=\n");
    props(s.cwd, "org.gradle.workers.max=8\n  org.gradle.workers.max:2\n");
    expect((await s.go({ SCF_TEST_WORKERS: "1" })).stdout).toBe("w=1 g= j=\n");
    props(s.cwd, "org.gradle.workers.max=2\norg.gradle.workers.max=8\n");
    expect((await s.go({ SCF_TEST_WORKERS: "1" })).stdout).toContain(`g=${OPT}=3`);
    props(s.cwd, "# org.gradle.workers.max=8\norg.gradle.workers.maxx=8\norg.gradle.workers.max=\\\n  2\n");
    expect((await s.go({ SCF_TEST_WORKERS: "1" })).stdout).toBe("w=1 g= j=\n");
  });

  it("finds the gradle.properties of the build root when run from a subproject", async () => {
    const s = setup();
    writeFileSync(join(s.cwd, "settings.gradle"), "");
    props(s.cwd, "org.gradle.workers.max=2\n");
    const sub = join(s.cwd, "app", "src");
    mkdirSync(sub, { recursive: true });
    expect((await s.go({ SCF_TEST_WORKERS: "1" }, ["sh", "-c", probe], sub)).stdout).toBe("w=1 g= j=\n");
  });

  it("changes nothing for a file that is old, bad or missing", async () => {
    for (const s of [setup("3", 5), setup("0"), setup("abc"), setup("2.5"), setup(null)]) {
      expect((await s.go()).stdout).toBe("w= g= j=\n");
    }
  });
});

describe.concurrent("tools/test-slot: workspace slots (#819)", () => {
  const ws = (id: string, n: string, extra: Record<string, string> = {}) => env({ FACTORY_WORKSPACE: id, FACTORY_WORKSPACE_TEST_SLOTS: n, ...extra });
  /** Runs `name` (start, 0.5 s, end) through test-slot; resolves with the exit code. */
  const timed = (d: string, log: string, name: string, e: NodeJS.ProcessEnv) =>
    new Promise<number>((done) => {
      const c = spawn(tool, [d, "sh", "-c", `echo ${name}-start >> "${log}"; sleep 0.5; echo ${name}-end >> "${log}"`], { env: e });
      c.on("exit", (code) => done(code ?? 1));
    });
  const lines = (log: string) => readFileSync(log, "utf8").trim().split("\n");
  const logFile = () => join(dir(), "order.txt");

  it("two commands of one workspace with a limit of 1 run one after the other, although the machine has room", async () => {
    const d = dir();
    const log = logFile();
    const e = ws("team-a", "1", { FACTORY_VAR_TEST_SLOTS: "2" });
    const codes = await Promise.all([timed(d, log, "a", e), afterStart(log, "a", () => timed(d, log, "b", e))]);
    expect(codes).toEqual([0, 0]);
    expect(lines(log)).toEqual(["a-start", "a-end", "b-start", "b-end"]);
    expect(readdirSync(join(d, "workspaces", "team-a"))).toEqual([]);
  });

  it("commands of two workspaces run at the same time", async () => {
    const d = dir();
    const log = logFile();
    const codes = await Promise.all([
      timed(d, log, "a", ws("team-a", "1", { FACTORY_VAR_TEST_SLOTS: "2" })),
      timed(d, log, "b", ws("team-b", "1", { FACTORY_VAR_TEST_SLOTS: "2" })),
    ]);
    expect(codes).toEqual([0, 0]);
    expect(lines(log).slice(0, 2).sort()).toEqual(["a-start", "b-start"]);
  });

  it("the machine total still applies: one machine slot runs two workspaces one after the other", async () => {
    const d = dir();
    const log = logFile();
    const codes = await Promise.all([
      timed(d, log, "a", ws("team-a", "2", { FACTORY_VAR_TEST_SLOTS: "1" })),
      afterStart(log, "a", () => timed(d, log, "b", ws("team-b", "2", { FACTORY_VAR_TEST_SLOTS: "1" }))),
    ]);
    expect(codes).toEqual([0, 0]);
    expect(lines(log)).toEqual(["a-start", "a-end", "b-start", "b-end"]);
    expect(readdirSync(d).filter((n) => n.startsWith("slot-"))).toEqual([]);
  });

  it("an id that is not a workspace id is ignored: no folder is made and the command runs", async () => {
    const d = dir();
    const r = await runTool([d, "sh", "-c", "echo ran"], { env: ws("../x", "1", { FACTORY_VAR_TEST_SLOTS: "1" }), encoding: "utf8" });
    expect(r.stdout).toBe("ran\n");
    expect(existsSync(join(d, "workspaces"))).toBe(false);
    expect(existsSync(join(d, "..", "x"))).toBe(false);
    const none = await runTool([d, "sh", "-c", "echo ran"], { env: ws("team-a", "", { FACTORY_VAR_TEST_SLOTS: "1" }), encoding: "utf8" });
    expect(none.stdout).toBe("ran\n");
    expect(existsSync(join(d, "workspaces"))).toBe(false);
  });

  it("a workspace slot is held when the machine has no slots (FACTORY_VAR_TEST_SLOTS=0), and it is freed at the end", async () => {
    const d = dir();
    const r = await runTool([d, "sh", "-c", `ls "${d}/workspaces/team-a"`], { env: ws("team-a", "1", { FACTORY_VAR_TEST_SLOTS: "0" }), encoding: "utf8" });
    expect(r.stdout).toContain("slot-1");
    expect(readdirSync(d)).toEqual(["workspaces"]);
    expect(readdirSync(join(d, "workspaces", "team-a"))).toEqual([]);
  });

  it("never runs without the workspace slot: a slot held by a live process ends the wait with exit code 75, with or without STRICT", async () => {
    const d = dir();
    mkdirSync(join(d, "workspaces", "team-a", "slot-1"), { recursive: true });
    writeFileSync(join(d, "workspaces", "team-a", "slot-1", "pid"), String(process.pid));
    for (const extra of [{}, { FACTORY_TEST_SLOT_STRICT: "1" }]) {
      for (const machine of ["2", "0"]) {
        const r = await runTool([d, "sh", "-c", "echo ran"], { env: ws("team-a", "1", { FACTORY_VAR_TEST_SLOTS: machine, FACTORY_TEST_SLOT_WAIT_SEC: "0", ...extra }), encoding: "utf8" });
        expect(r.status).toBe(75);
        expect(r.stdout).not.toContain("ran");
      }
    }
    expect(existsSync(join(d, "workspaces", "team-a", "slot-1"))).toBe(true); // the holder keeps it
    expect(readdirSync(d).filter((n) => n.startsWith("slot-"))).toEqual([]); // no machine slot is left behind
  });

  it("a workspace slot that is free but a machine slot held by a live process: exit 75 and the workspace slot is released", async () => {
    const d = dir();
    mkdirSync(join(d, "slot-1"));
    writeFileSync(join(d, "slot-1", "pid"), String(process.pid)); // the machine's only slot is held
    for (const extra of [{}, { FACTORY_TEST_SLOT_STRICT: "1" }]) {
      const r = await runTool([d, "sh", "-c", "echo ran"], { env: ws("team-a", "1", { FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_SLOT_WAIT_SEC: "0", ...extra }), encoding: "utf8" });
      expect(r.status).toBe(75);
      expect(r.stdout).not.toContain("ran");
      expect(readdirSync(join(d, "workspaces", "team-a"))).toEqual([]); // the workspace slot went back
    }
    expect(existsSync(join(d, "slot-1"))).toBe(true); // the machine holder keeps its slot
  });

  it("takes over the workspace slot of a holder that is gone", async () => {
    const d = dir();
    mkdirSync(join(d, "workspaces", "team-a", "slot-1"), { recursive: true });
    writeFileSync(join(d, "workspaces", "team-a", "slot-1", "pid"), "999999");
    const r = await runTool([d, "sh", "-c", "echo ran"], { env: ws("team-a", "1", { FACTORY_VAR_TEST_SLOTS: "1" }), encoding: "utf8" });
    expect(r.stdout).toBe("ran\n");
  });

  it("does not run when the workspace folder cannot be made", async () => {
    const blocker = join(dir(), "file");
    writeFileSync(blocker, "x");
    const r = await runTool([join(blocker, "slots"), "sh", "-c", "echo ran"], { env: ws("team-a", "1", { FACTORY_VAR_TEST_SLOTS: "1" }), encoding: "utf8" });
    expect(r.status).toBe(75);
    expect(r.stdout).not.toContain("ran");
  });
});

describe("tools/test-slot: the large lane's slots (#1054)", () => {
  const until = async (ready: () => boolean) => {
    for (let i = 0; i < 600 && !ready(); i++) await new Promise((r) => setTimeout(r, 25));
    expect(ready()).toBe(true);
  };
  // What the large lane does: the large folder, one slot, strict, no workspace.
  const largeEnv = (extra: Record<string, string> = {}) => env({ FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_SLOT_STRICT: "1", FACTORY_WORKSPACE: "", ...extra });
  const exits = (child: ReturnType<typeof spawn>) => new Promise<number | null>((r) => child.on("exit", (c) => r(c)));

  it("lets a second large run wait while one holds the slot, then runs it", async () => {
    const d = dir();
    const large = join(d, "large");
    const waits = dir();
    const started = join(d, "second-started");
    const first = spawn(tool, [large, "sh", "-c", `touch "${join(d, "first-started")}"; ${waitForFile(d, "release")}`], { env: largeEnv() });
    await until(() => existsSync(join(d, "first-started")));
    const second = spawn(tool, [large, "sh", "-c", `touch "${started}"`], { env: largeEnv({ FACTORY_TEST_SLOT_WAIT_DIR: waits }) });
    const done = exits(second);
    await until(() => readdirSync(waits).some((f) => f.endsWith(".wait")));
    expect(existsSync(started)).toBe(false); // it waits while the first holds the only slot
    writeFileSync(join(d, "release"), "");
    expect(await exits(first)).toBe(0);
    expect(await done).toBe(0);
    expect(existsSync(started)).toBe(true);
    expect(readdirSync(large)).toEqual([]);
  });

  it("does not run the command when the slot is still held at the wait deadline (strict)", () => {
    const d = dir();
    mkdirSync(join(d, "large", "slot-1"), { recursive: true });
    writeFileSync(join(d, "large", "slot-1", "pid"), String(process.pid));
    const ran = join(d, "ran");
    const r = spawnSync(tool, [join(d, "large"), "sh", "-c", `touch "${ran}"`], { env: largeEnv({ FACTORY_TEST_SLOT_WAIT_SEC: "0" }), encoding: "utf8" });
    expect(r.status).toBe(75);
    expect(r.stderr).toMatch(/^test-slot: no free slot after 0 s and FACTORY_TEST_SLOT_STRICT is set — not running/m);
    expect(existsSync(ran)).toBe(false);
  });

  it("does not run the command when the large folder cannot be used (strict)", () => {
    const blocker = join(dir(), "file");
    writeFileSync(blocker, "x");
    const r = spawnSync(tool, [join(blocker, "large"), "sh", "-c", "echo ran"], { env: largeEnv(), encoding: "utf8" });
    expect(r.status).toBe(75);
    expect(r.stdout).not.toContain("ran");
    expect(r.stderr).toMatch(/^test-slot: the slots folder cannot be used \(\w+\) and FACTORY_TEST_SLOT_STRICT is set — not running/m);
  });
});
