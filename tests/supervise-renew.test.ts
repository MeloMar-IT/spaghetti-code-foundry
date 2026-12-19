// The supervisor starts its own new code (#1027): the hash, the request of the server, when it is allowed, and the handover.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { selfRestart, startGuard } from "../src/self-update-state.js";
import {
  RENEW_CODE, restartForNewSupervisor, supervise, SUPERVISOR_FILES, supervisorCode, supervisorFromEnv, supervisorView,
  type SelfRestart, type StartGuard, type SupervisorInfo,
} from "../src/supervise.js";
import { takeOverFromEnv } from "../src/supervisor-start.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/renew-supervisor.mjs", import.meta.url));
const A = "a".repeat(12);
const B = "b".repeat(12);
const SHA = (c: string) => c.repeat(40);

const roots: string[] = [];
const started: ChildProcess[] = [];
afterEach(() => {
  for (const c of started.splice(0)) {
    if (!c.pid || process.platform === "win32") c.kill("SIGKILL");
    else {
      try {
        process.kill(-c.pid, "SIGKILL"); // the whole group: nothing of a failed test stays
      } catch {
        // all gone
      }
    }
  }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const temp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "scf-renew-")));
  roots.push(d);
  return d;
};

describe("supervisorCode", () => {
  const dist = (over: Record<string, string> = {}) => {
    const d = temp();
    for (const [name, text] of Object.entries({ ...Object.fromEntries(SUPERVISOR_FILES.map((f) => [f, f])), "cli.js": "cli", ...over })) {
      mkdirSync(dirname(join(d, name)), { recursive: true });
      writeFileSync(join(d, name), text);
    }
    return d;
  };

  it("changes with the contents of the supervisor's files only", () => {
    const base = supervisorCode(dist());
    expect(base).toMatch(/^[0-9a-f]{12}$/);
    expect(supervisorCode(dist())).toBe(base);
    expect(supervisorCode(dist({ "cli.js": "changed" }))).toBe(base);
    expect(SUPERVISOR_FILES).toContain("supervisor-start.js");
    for (const f of SUPERVISOR_FILES) expect(supervisorCode(dist({ [f]: "changed" })), f).not.toBe(base);
    const empty = dist({ "supervise.js": "" });
    const emptyCode = supervisorCode(empty);
    rmSync(join(empty, "supervise.js"));
    expect(supervisorCode(empty)).not.toBe(emptyCode);
  });

  it("covers every file the supervisor imports, and cli.ts only calls the startup module", () => {
    const seen = new Set<string>();
    const follow = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(resolve("src", file), "utf8");
      for (const m of text.matchAll(/^(?:import|export)\s+(?!type\s)(?:[^;"']*?\sfrom\s+)?["'](\.[^"']+)["']|\bimport\(\s*["'](\.[^"']+)["']\s*\)(?!\.[A-Z])/gm)) {
        const target = posix.join(posix.dirname(file), (m[1] ?? m[2])!).replace(/\.js$/, ".ts");
        if (target !== "flow/load.ts") follow(target);
      }
    };
    follow("supervisor-start.ts");
    follow("supervise.ts");
    expect(seen).toContain("steps/proc-tree.ts");
    expect([...seen].map((f) => f.replace(/\.ts$/, ".js")).filter((f) => !SUPERVISOR_FILES.includes(f))).toEqual([]);
    const cli = readFileSync("src/cli.ts", "utf8");
    expect(cli).toContain("return startSupervisor(fileURLToPath(import.meta.url), process.argv.slice(2));");
    expect(cli).not.toMatch(/startGuard|\bsupervise\(/);
  });
});

describe("what the server knows about its supervisor", () => {
  it("reads the environment and drops odd values", () => {
    expect(supervisorFromEnv({})).toBeUndefined();
    expect(supervisorFromEnv({ FACTORY_SUPERVISOR_CODE: A })).toBeUndefined();
    expect(supervisorFromEnv({ FACTORY_SUPERVISED: "1" })).toEqual({ renew: false });
    expect(supervisorFromEnv({ FACTORY_SUPERVISED: "1", FACTORY_SUPERVISOR_COMMIT: SHA("1"), FACTORY_SUPERVISOR_CODE: A, FACTORY_SUPERVISOR_RENEW: "1" })).toEqual({ commit: SHA("1"), code: A, renew: true });
    expect(supervisorFromEnv({ FACTORY_SUPERVISED: "1", FACTORY_SUPERVISOR_COMMIT: "main", FACTORY_SUPERVISOR_CODE: `${A}\nx`, FACTORY_SUPERVISOR_RENEW: "yes" })).toEqual({ renew: false });
  });

  it("shows it for health", () => {
    expect(supervisorView(undefined, A)).toBeUndefined();
    expect(supervisorView({ commit: SHA("1"), code: A, renew: true }, A)).toEqual({ commit: SHA("1"), code: A, current: true, canRestartItself: true });
    expect(supervisorView({ code: A, renew: true }, B)).toEqual({ code: A, current: false, canRestartItself: true });
    expect(supervisorView({ renew: false }, B)).toEqual({ current: false, canRestartItself: false });
  });

  const ask = (supervisor: SupervisorInfo | undefined, idle: () => boolean = () => true) => {
    const calls: string[] = [];
    let exited: () => void = () => {};
    const done = new Promise<void>((r) => (exited = r));
    const result = restartForNewSupervisor({
      supervisor, installed: B, idle, everyMs: 5,
      drain: () => calls.push("drain"), beforeExit: () => calls.push("beforeExit"), log: () => calls.push("log"),
      exit: (code) => {
        calls.push(`exit ${code}`);
        exited();
      },
    });
    return { result, calls, done };
  };

  it("asks for one restart: drains, waits until nothing runs, then exits once", async () => {
    let checks = 0;
    const a = ask({ code: A, renew: true }, () => ++checks > 2);
    expect(a.result).toBe("waiting");
    expect(a.calls).toEqual(["log", "drain"]); // no check at once
    await a.done;
    await new Promise((r) => setImmediate(r));
    expect(a.calls).toEqual(["log", "drain", "log", "beforeExit", "exit 75"]);
    expect(checks).toBe(3);
  });

  it("asks for nothing when there is nothing to gain", () => {
    expect(ask(undefined)).toMatchObject({ result: "none", calls: [] });
    expect(ask({ code: B, renew: true })).toMatchObject({ result: "none", calls: [] });
    expect(ask({ renew: false })).toMatchObject({ result: "unknown", calls: ["log"] });
    expect(ask({ code: A, renew: false })).toMatchObject({ result: "cannot", calls: ["log"] });
  });
});

describe("selfRestart().mayRenew", () => {
  const failed = { commit: SHA("2"), stage: "start", at: "2026-01-01T00:00:00Z" };
  it("needs a readable record with no pending install and no failed go-back", () => {
    const file = join(temp(), "self-update.json");
    const may = () => selfRestart({ dir: dirname(file), file }).mayRenew();
    expect(may()).toBe(true); // no file
    for (const [record, want] of [
      [{}, true],
      [{ failed }, true],
      [{ failed: { ...failed, backOk: true } }, true],
      [{ failed: { ...failed, backOk: false } }, false],
      [{ pending: { from: SHA("1"), to: SHA("2"), phase: "installed" } }, false],
    ] as const) {
      writeFileSync(file, JSON.stringify(record));
      expect(may(), JSON.stringify(record)).toBe(want);
    }
    writeFileSync(file, "nonsense");
    expect(may()).toBe(false);
  });
});

describe("takeOverFromEnv", () => {
  it("needs the parent's pid and removes the marker under both names", () => {
    for (const relay of ["1x", String(process.pid)]) {
      const env = { FACTORY_SUPERVISOR_RELAY: relay, SCF_SUPERVISOR_RELAY: relay };
      expect(takeOverFromEnv(env)).toBeUndefined();
      expect(env).toEqual({});
    }
  });
});

// In this process, as a handed-over supervisor: a handover is then the exit code RENEW_CODE, and no new supervisor is spawned.
describe("supervise(): when it may start its new code", () => {
  /** A server that runs `steps` one per start: each is JavaScript that ends the process (or lets it end with 0). */
  const setup = (...steps: string[]) => {
    const d = temp();
    const file = join(d, "self-update.json");
    const script = join(d, "server.mjs");
    writeFileSync(script, `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const starts = ${JSON.stringify(join(d, "starts"))}, record = ${JSON.stringify(file)};
appendFileSync(starts, "x");
const n = readFileSync(starts, "utf8").length;
const steps = ${JSON.stringify(steps)};
await new (Object.getPrototypeOf(async () => {}).constructor)("record", "writeFileSync", steps[n - 1] ?? "")(record, writeFileSync);
`);
    const logs: string[] = [];
    let reads = 0;
    const self = (over: Partial<SelfRestart> = {}): SelfRestart => ({
      ...selfRestart({ dir: d, file }), code: () => (reads++ === 0 ? A : B), takeOver: async () => true, ...over,
    });
    const run = (s: SelfRestart, guard?: StartGuard) => supervise(script, [], (m) => logs.push(m), guard, s);
    const count = () => readFileSync(join(d, "starts"), "utf8").length;
    const guard = () => startGuard(() => {}, { dir: d, file, steps: [], pollMs: 20 });
    return { d, file, script, logs, self, run, count, guard };
  };
  const pending = { from: SHA("1"), to: SHA("2"), phase: "installed" as const };
  const writes = (v: unknown) => `writeFileSync(record, ${JSON.stringify(typeof v === "string" ? v : JSON.stringify(v))});`;

  it("does when the server asks for a restart, the code changed and the record is fine", async () => {
    const s = setup("process.exit(75)");
    expect(await s.run(s.self())).toBe(RENEW_CODE);
    expect(s.count()).toBe(1);
  });

  it("does not with the same code, or on another exit code", async () => {
    const same = setup("process.exit(75)");
    expect(await same.run(same.self({ code: () => A }))).toBe(0);
    expect(same.count()).toBe(2);
    const zero = setup("");
    expect(await zero.run(zero.self())).toBe(0);
    expect(zero.count()).toBe(1);
  });

  it("does not while an install is pending, with a broken record, or when a check throws", async () => {
    const waiting = setup(`${writes({ pending })} process.exit(75)`, `${writes({})} await new Promise((r) => setTimeout(r, 300));`);
    expect(await waiting.run(waiting.self(), waiting.guard())).toBe(0);
    expect(waiting.count()).toBe(2);

    const broken = setup(`${writes("nonsense")} process.exit(75)`);
    expect(await broken.run(broken.self(), broken.guard())).toBe(0);
    expect(broken.count()).toBe(2);

    const throws = () => {
      throw new Error("no");
    };
    const may = setup("process.exit(75)");
    expect(await may.run(may.self({ mayRenew: throws }))).toBe(0);
    expect(may.count()).toBe(2);

    const both = setup(`${writes("nonsense")} process.exit(75)`);
    expect(await both.run(both.self(), { pending: throws, rollBack: async () => true })).toBe(0);
    expect(both.count()).toBe(2);

    const clean = setup("process.exit(75)");
    expect(await clean.run(clean.self(), { pending: throws, rollBack: async () => true })).toBe(0);
    expect(clean.count()).toBe(2);
  });

  it("does not after a go-back failed, also on a later restart", async () => {
    // the real record: the checkout is at neither commit of the install, so going back fails and writes backOk false
    const real = setup("process.exit(1)", "process.exit(75)", "process.exit(75)");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: real.d, stdio: "ignore" });
    git("init", "-b", "main");
    git("commit", "--allow-empty", "-m", "other");
    writeFileSync(real.file, JSON.stringify({ pending }));
    expect(await real.run(real.self(), real.guard())).toBe(0);
    expect(real.count()).toBe(4);
    expect(JSON.parse(readFileSync(real.file, "utf8")).failed.backOk).toBe(false);

    // only in memory: nothing but the answer of rollBack says that it failed
    const memory = setup("process.exit(1)", "process.exit(75)", "process.exit(75)");
    let p: typeof pending | undefined = pending;
    const guard: StartGuard = { pending: () => p, rollBack: async () => ((p = undefined), false), pollMs: 20_000 };
    expect(await memory.run(memory.self({ mayRenew: () => true }), guard)).toBe(0);
    expect(memory.count()).toBe(4);
  });

  it("does not on the exit it has just rolled back", async () => {
    const s = setup("process.exit(75)", "");
    let p: typeof pending | undefined = pending;
    const guard: StartGuard = { pending: () => p, rollBack: async () => ((p = undefined), true), pollMs: 20_000 };
    expect(await s.run(s.self({ mayRenew: () => true }), guard)).toBe(0);
    expect(s.count()).toBe(2);
  });

  it("does not while it is stopping", async () => {
    const s = setup("");
    const up = join(s.d, "up");
    writeFileSync(s.script, `import { writeFileSync } from "node:fs"; process.on("SIGTERM", () => process.exit(75)); setInterval(() => {}, 1000); writeFileSync(${JSON.stringify(up)}, "");`);
    const done = s.run(s.self());
    while (!existsSync(up)) await new Promise((r) => setTimeout(r, 20));
    process.emit("SIGTERM");
    // on Windows the signal ends the child without its handler
    expect(await done).toBe(process.platform === "win32" ? 130 : 75);
  });

  it("starts no server when the original supervisor does not say go", async () => {
    const s = setup("");
    expect(await s.run(s.self({ takeOver: async () => false }))).toBe(1);
    expect(existsSync(join(s.d, "starts"))).toBe(false);
  });
});

interface Event {
  who: "supervisor" | "server" | "up" | "drain" | "beforeExit" | "asked";
  pid: number;
  ppid: number;
  [k: string]: unknown;
}

describe("supervise(): the handover with real processes", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const start = (kind: "full" | "crash" | "silent" | "stop") => {
    const d = temp();
    const repo = join(d, "repo");
    mkdirSync(repo);
    writeFileSync(join(d, "scenario.json"), JSON.stringify({ kind }));
    writeFileSync(join(d, "marker"), A);
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
    git(repo, "init", "-q", "-b", "main");
    execFileSync("git", ["commit", "--allow-empty", "-q", "-m", "v1"], { cwd: repo, env });
    const v1 = git(repo, "rev-parse", "HEAD");
    const child = spawn(process.execPath, [FIXTURE, d], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    started.push(child);
    let out = "";
    let err = "";
    child.stdout!.on("data", (b) => (out += b));
    child.stderr!.on("data", (b) => (err += b));
    const exit = new Promise<number | null>((r) => child.once("close", (code) => r(code)));
    const events = (): Event[] =>
      existsSync(join(d, "events.jsonl")) ? readFileSync(join(d, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Event) : [];
    const of = (who: Event["who"]) => events().filter((e) => e.who === who);
    return { repo, v1, child, exit, of, out: () => out, err: () => err };
  };

  it("hands over after the confirmed update, and again, always below the original process", async () => {
    const t = start("full");
    expect(await t.exit, t.err()).toBe(7);
    const [a, b, c, ...more] = t.of("supervisor");
    expect(more).toEqual([]);
    expect(a).toMatchObject({ pid: t.child.pid, marker: A });
    expect(b).toMatchObject({ ppid: t.child.pid, marker: B });
    expect(c).toMatchObject({ ppid: t.child.pid, marker: "c".repeat(12) });
    const servers = t.of("server");
    // no handover while the install was pending: the original ran the first two servers
    expect(servers.map((s) => s.ppid)).toEqual([a!.pid, a!.pid, b!.pid, c!.pid]);
    expect(servers.map((s) => s.code)).toEqual([A, A, B, "c".repeat(12)]);
    expect(servers.map((s) => s.relay)).toEqual([null, null, null, null]);
    expect(t.of("asked")).toMatchObject([{ confirmed: true, result: "waiting" }, { result: "none" }]);
    expect(t.of("drain")).toHaveLength(1);
    expect(t.of("beforeExit")).toMatchObject([{ checks: 2 }]);

    const v2 = git(t.repo, "rev-parse", "HEAD");
    const [s1, s2] = [t.v1.slice(0, 7), v2.slice(0, 7)];
    const lines = t.out().split("\n").filter((l) => l.startsWith("supervisor: version"));
    expect(lines[0]).toBe(`supervisor: version ${s1} (code ${A}); server version ${s1}`);
    expect(lines[1]).toBe(`supervisor: version ${s1} (code ${A}); server version ${s2}; it starts its new code at the next restart`);
    expect(lines).toContain(`supervisor: version ${s2} (code ${B}); server version ${s2}`);
  });

  for (const kind of ["crash", "silent"] as const) {
    it(`keeps the old supervisor when the new one ${kind === "crash" ? "ends before it is ready" : "says nothing in time"}`, async () => {
      const t = start(kind);
      expect(await t.exit, t.err()).toBe(0);
      expect(t.of("supervisor")).toHaveLength(2); // no second try
      const servers = t.of("server");
      expect(servers.map((s) => s.ppid)).toEqual([t.child.pid, t.child.pid, t.child.pid]);
      expect(servers.map((s) => s.renew)).toEqual(["1", "0", "0"]);
      expect(t.out().match(/could not start its new code; it keeps the running one/g)).toHaveLength(1);
    });
  }

  it.skipIf(process.platform === "win32")("stops the new supervisor and its server on SIGTERM to the original", async () => {
    const t = start("stop");
    while (!t.of("up").length && t.child.exitCode === null) await new Promise((r) => setTimeout(r, 50));
    const [, b] = t.of("supervisor");
    const server = t.of("up")[0]!;
    expect(server.ppid).toBe(b!.pid);
    t.child.kill("SIGTERM");
    await t.exit;
    for (const pid of [b!.pid, server.pid]) expect(() => process.kill(pid, 0)).toThrow();
  });
});
