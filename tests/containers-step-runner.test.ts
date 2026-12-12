// The step runner and the relay of a run container (#1451), in this process with temporary folders: no Docker, no server.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { RELAY_FAILED, relayStep, startStepRunner, validateRequest } from "../tools/containers/step-runner.mjs";

const root = realpathSync(mkdtempSync(join(tmpdir(), "scf-runner-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
let dirs: { requests: string; results: string; work: string };
let runner: { stop(): Promise<void> } | undefined;
const children: { kill(): void }[] = [];

beforeEach(() => {
  const base = join(root, `t${n++}`);
  dirs = { requests: join(base, "requests"), results: join(base, "results"), work: join(base, "work") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
});
afterEach(async () => {
  await runner?.stop();
  runner = undefined;
  for (const c of children.splice(0)) c.kill();
});

const until = async (fn: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const startRunner = (over: Record<string, unknown> = {}) => {
  runner = startStepRunner({ requestsDir: dirs.requests, resultsDir: dirs.results, pollMs: 10, killGraceMs: 200, heartbeatMs: 50, ...over });
};

/** A valid request for `/bin/sh -c script`, written the way the server does (temp file, then rename). */
function submit(script: string, over: Record<string, unknown> = {}): string {
  const id = randomBytes(16).toString("hex");
  const body = { v: 1, id, cmd: "/bin/sh", args: ["-c", script], cwd: dirs.work, env: { PATH: "/usr/bin:/bin" }, stdin: "", ...over };
  writeFileSync(join(dirs.requests, `${id}.tmp`), JSON.stringify(body));
  renameSync(join(dirs.requests, `${id}.tmp`), join(dirs.requests, `${id}.json`));
  return id;
}

/** Runs the relay of a step and collects what it writes. */
async function relay(id: string, over: Record<string, unknown> = {}) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  stdout.on("data", (b: Buffer) => out.push(b));
  stderr.on("data", (b: Buffer) => err.push(b));
  const code = (await relayStep({ requestsDir: dirs.requests, resultsDir: dirs.results, id, stdout, stderr, pollMs: 10, staleMs: 10_000, takeMs: 10_000, cancelWaitMs: 5000, ...over })) as number;
  return { code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), bytes: Buffer.concat(out).length };
}

const stepDir = (id: string) => join(dirs.results, id);
const goodExit = (over: Record<string, unknown> = {}) => JSON.stringify({ v: 1, code: 0, signal: null, stdoutBytes: 0, stderrBytes: 0, ...over });
/** A result folder that a (fake) runner made by hand. */
function fakeStep(id: string, files: Record<string, string>) {
  mkdirSync(stepDir(id));
  for (const [k, v] of Object.entries(files)) writeFileSync(join(stepDir(id), k), v);
}

describe("the runner and the relay", () => {
  it("relays the output and the exit code, and writes the files the protocol names", async () => {
    startRunner();
    const id = submit("echo out; echo err >&2; exit 3");
    const r = await relay(id);
    expect(r.code).toBe(3);
    expect(r.stdout).toBe("out\n");
    expect(r.stderr).toBe("err\n");
    expect(JSON.parse(readFileSync(join(dirs.results, "ready"), "utf8"))).toEqual({ protocol: 1 });
    expect(JSON.parse(readFileSync(join(stepDir(id), "exit.json"), "utf8"))).toMatchObject({ v: 1, code: 3, signal: null, stdoutBytes: 4, stderrBytes: 4 });
    expect(existsSync(join(stepDir(id), "started"))).toBe(true);
  });

  it("gives the step its input, its environment and its folder, and nothing of the runner's own environment", async () => {
    startRunner();
    process.env.SCF_RUNNER_TEST_ONLY = "leak";
    try {
      const id = submit('cat; echo "$ONLY"; echo "${SCF_RUNNER_TEST_ONLY:-none}"; pwd', { stdin: "in\n", env: { PATH: "/usr/bin:/bin", ONLY: "mine" } });
      const r = await relay(id);
      expect(r.stdout).toBe(`in\nmine\nnone\n${dirs.work}\n`);
    } finally {
      delete process.env.SCF_RUNNER_TEST_ONLY;
    }
  });

  it("removes the request file as soon as the step has started", async () => {
    startRunner();
    const id = submit("sleep 30");
    const controller = new AbortController();
    const done = relay(id, { signal: controller.signal });
    await until(() => existsSync(join(stepDir(id), "started")) && !existsSync(join(dirs.requests, `${id}.json`)));
    controller.abort();
    expect((await done).code).toBe(128 + 15);
  });

  it("relays big output completely", async () => {
    startRunner();
    const id = submit("head -c 5000000 /dev/zero | tr '\\0' x");
    const r = await relay(id);
    expect(r.code).toBe(0);
    expect(r.bytes).toBe(5_000_000);
  });

  it("runs two steps at the same time", async () => {
    startRunner();
    const a = submit("sleep 0.2; echo a");
    const b = submit("echo b");
    const [ra, rb] = await Promise.all([relay(a), relay(b)]);
    expect([ra.stdout, rb.stdout]).toEqual(["a\n", "b\n"]);
  });

  it("fails a program that cannot start (125), not as a success", async () => {
    startRunner();
    const id = submit("", { cmd: "/nonexistent/program", args: [] });
    const r = await relay(id);
    expect(r.code).toBe(RELAY_FAILED);
    expect(r.stderr).toMatch(/failed to start/);
  });
});

describe("cancel", () => {
  it("stops a running step and reports its exit", async () => {
    startRunner();
    const id = submit("echo up; sleep 30");
    const controller = new AbortController();
    const done = relay(id, { signal: controller.signal });
    await until(() => existsSync(join(stepDir(id), "started")));
    controller.abort();
    const r = await done;
    expect(r.code).toBe(143);
    expect(existsSync(join(dirs.requests, `${id}.cancel`))).toBe(true);
  });

  it("kills a step that ignores SIGTERM after the grace time", async () => {
    startRunner({ killGraceMs: 150 });
    // the marker is written after the trap is set: a signal before it would end the shell itself
    const ready = join(dirs.work, "trapped");
    const id = submit(`trap '' TERM; touch ${ready}; while true; do sleep 0.05; done`);
    const controller = new AbortController();
    const done = relay(id, { signal: controller.signal });
    await until(() => existsSync(ready));
    controller.abort();
    expect((await done).code).toBe(128 + 9);
  });

  it("is not started when the cancel file is there first", async () => {
    startRunner();
    const marker = join(dirs.work, "ran");
    const controller = new AbortController();
    controller.abort();
    const id = submit(`touch ${marker}`);
    const r = await relay(id, { signal: controller.signal });
    expect(r.code).toBe(RELAY_FAILED);
    expect(existsSync(marker)).toBe(false);
  });

  it("kills what a finished step left running", async () => {
    startRunner();
    const pidFile = join(dirs.work, "pid");
    const id = submit(`sleep 30 & echo $! > ${pidFile}`);
    const r = await relay(id);
    expect(r.code).toBe(0);
    const pid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  });

  it("gives up after cancelWaitMs when the runner never reports an exit (125)", async () => {
    // no runner: a fake step that started and never ends
    const id = randomBytes(16).toString("hex");
    fakeStep(id, { started: "{}" });
    writeFileSync(join(dirs.results, "heartbeat"), "1");
    const controller = new AbortController();
    controller.abort();
    const r = await relay(id, { signal: controller.signal, cancelWaitMs: 100 });
    expect(r.code).toBe(RELAY_FAILED);
    expect(r.stderr).toMatch(/did not end/);
  });
});

describe("a request is checked", () => {
  const bad: [string, Record<string, unknown>][] = [
    ["another version", { v: 2 }],
    ["an id that does not match", { id: "a".repeat(32) }],
    ["an empty command", { cmd: "" }],
    ["a relative folder", { cwd: "work" }],
    ["arguments that are not a list", { args: "x" }],
    ["an argument that is not text", { args: [1] }],
    ["an environment value that is not text", { env: { A: 1 } }],
    ["an environment name that is not a name", { env: { "A B": "1" } }],
    ["an input that is not text", { stdin: 5 }],
    ["a NUL in the command", { cmd: "a\u0000b" }],
  ];
  it.each(bad)("refuses %s: the step does not run and the relay gives 125", async (_what, over) => {
    startRunner();
    const marker = join(dirs.work, "ran");
    const id = submit(`touch ${marker}`, over);
    const r = await relay(id);
    expect(r.code).toBe(RELAY_FAILED);
    expect(r.stderr).toMatch(/invalid request/);
    expect(existsSync(marker)).toBe(false);
  });

  it("validateRequest takes a good request and refuses text that is not JSON", () => {
    const id = "b".repeat(32);
    const good = JSON.stringify({ v: 1, id, cmd: "x", args: [], cwd: "/w", env: {}, stdin: "" });
    expect(validateRequest(good, id)).toMatchObject({ ok: true });
    expect(validateRequest("nope", id)).toMatchObject({ ok: false });
    expect(validateRequest(good, "c".repeat(32))).toMatchObject({ ok: false });
  });
});

describe("what the container wrote is not trusted", () => {
  const bad: [string, string][] = [
    ["a result that is not JSON", "not json"],
    ["a result of more than 4 KiB", goodExit({ error: undefined, pad: "x".repeat(5000) })],
    ["a result with a code that is not a number", goodExit({ code: "0" })],
    ["a result with neither a code nor a signal", goodExit({ code: null })],
    ["a result with another version", goodExit({ v: 2 })],
    ["a result with a signal name that is not one", goodExit({ code: null, signal: "kill -9" })],
  ];
  it.each(bad)("fails the step (125) for %s", async (_what, text) => {
    const id = randomBytes(16).toString("hex");
    fakeStep(id, { started: "{}", stdout: "", stderr: "", "exit.json": text });
    const r = await relay(id);
    expect(r.code).toBe(RELAY_FAILED);
    expect(r.stderr).toMatch(/not valid|too long/);
  });

  it("fails a step whose output is shorter than its result says (not a success)", async () => {
    const id = randomBytes(16).toString("hex");
    fakeStep(id, { started: "{}", stdout: "abc", stderr: "", "exit.json": goodExit({ stdoutBytes: 10 }) });
    const r = await relay(id);
    expect(r.code).toBe(RELAY_FAILED);
    expect(r.stderr).toMatch(/not complete/);
  });

  it("does not read a stdout that is a link, and does not copy what it points to", async () => {
    const secret = join(root, `secret${n}`);
    writeFileSync(secret, "do-not-copy");
    const id = randomBytes(16).toString("hex");
    mkdirSync(stepDir(id));
    writeFileSync(join(stepDir(id), "started"), "{}");
    writeFileSync(join(stepDir(id), "stderr"), "");
    symlinkSync(secret, join(stepDir(id), "stdout"));
    writeFileSync(join(stepDir(id), "exit.json"), goodExit({ stdoutBytes: 11 }));
    const r = await relay(id);
    expect(r.code).toBe(RELAY_FAILED);
    expect(r.stdout).toBe("");
    expect(r.stderr).not.toContain("do-not-copy");
  });

  it("does not read a result folder that is a link", async () => {
    const real = join(root, `real${n}`);
    mkdirSync(real);
    writeFileSync(join(real, "started"), "{}");
    writeFileSync(join(real, "stdout"), "do-not-copy");
    writeFileSync(join(real, "stderr"), "");
    writeFileSync(join(real, "exit.json"), goodExit({ stdoutBytes: 11 }));
    const id = randomBytes(16).toString("hex");
    symlinkSync(real, stepDir(id));
    const r = await relay(id);
    expect(r.code).toBe(RELAY_FAILED);
    expect(r.stdout).toBe("");
  });

  it("fails a step whose result folder is replaced by a link while it is relayed", async () => {
    startRunner();
    const real = join(root, `other${n}`);
    mkdirSync(real);
    writeFileSync(join(real, "stdout"), "do-not-copy");
    const id = submit("echo first; sleep 30");
    const controller = new AbortController();
    const stdout = new PassThrough();
    const seen = new Promise<void>((resolve) => stdout.once("data", () => resolve()));
    const done = relayStep({ requestsDir: dirs.requests, resultsDir: dirs.results, id, stdout, stderr: new PassThrough(), pollMs: 10, signal: controller.signal, cancelWaitMs: 3000 });
    await seen;
    renameSync(stepDir(id), `${stepDir(id)}.moved`);
    symlinkSync(real, stepDir(id));
    expect(await done).toBe(RELAY_FAILED);
    controller.abort();
    // the relay wrote the cancel file, so the runner stops the step (its result goes through the link, which the relay never reads)
    await until(() => existsSync(join(real, "exit.json")));
    expect(readFileSync(join(real, "stdout"), "utf8")).toBe("do-not-copy");
  });

  it("fails when a parent folder is swapped for a link between the check and the open (125, nothing copied)", async () => {
    const evil = join(root, `evil${n}`);
    mkdirSync(evil);
    writeFileSync(join(evil, "stdout"), "do-not-copy");
    writeFileSync(join(evil, "stderr"), "");
    writeFileSync(join(evil, "exit.json"), goodExit({ stdoutBytes: 11 }));
    const id = randomBytes(16).toString("hex");
    fakeStep(id, { started: "{}", stdout: "ok", stderr: "", "exit.json": goodExit({ stdoutBytes: 2 }) });
    let swapped = false;
    const r = await relay(id, {
      beforeOpen: (p: string) => {
        if (swapped || !p.endsWith("/stdout")) return;
        swapped = true;
        renameSync(stepDir(id), `${stepDir(id)}.moved`);
        symlinkSync(evil, stepDir(id));
      },
    });
    expect(swapped).toBe(true);
    expect(r.code).toBe(RELAY_FAILED);
    expect(r.stdout).not.toContain("do-not-copy");
    expect(r.stderr).toMatch(/outside its result folder/);
  });

  it("does not open a pipe (it would block): the step fails", async () => {
    const id = randomBytes(16).toString("hex");
    mkdirSync(stepDir(id));
    writeFileSync(join(stepDir(id), "started"), "{}");
    execFileSync("mkfifo", [join(stepDir(id), "stdout")]);
    writeFileSync(join(stepDir(id), "stderr"), "");
    writeFileSync(join(stepDir(id), "exit.json"), goodExit());
    const r = await relay(id);
    expect(r.code).toBe(RELAY_FAILED);
    expect(r.stderr).toMatch(/not a plain file/);
  });

  it("does not follow a result folder that is a link to a folder at the top (results itself)", async () => {
    const id = randomBytes(16).toString("hex");
    const resultsLink = join(root, `rl${n}`);
    symlinkSync(dirs.results, resultsLink);
    mkdirSync(stepDir(id));
    writeFileSync(join(stepDir(id), "exit.json"), goodExit());
    writeFileSync(join(stepDir(id), "started"), "{}");
    const r = await relayStep({ requestsDir: dirs.requests, resultsDir: resultsLink, id, stdout: new PassThrough(), stderr: new PassThrough(), pollMs: 10 });
    expect(r).toBe(RELAY_FAILED);
  });
});

describe("a step that is not taken or not alive", () => {
  it("is not started in time: 125, the request removed, the cancel file written", async () => {
    const id = submit("echo never");
    const r = await relay(id, { takeMs: 60, cancelWaitMs: 100 });
    expect(r.code).toBe(RELAY_FAILED);
    expect(r.stderr).toMatch(/did not take the step/);
    expect(existsSync(join(dirs.requests, `${id}.json`))).toBe(false);
    expect(existsSync(join(dirs.requests, `${id}.cancel`))).toBe(true);
  });

  it("a timeout followed by a retry leaves no step behind", async () => {
    const first = submit("touch " + join(dirs.work, "first"));
    expect((await relay(first, { takeMs: 40, cancelWaitMs: 40 })).code).toBe(RELAY_FAILED);
    startRunner();
    const second = submit("echo second");
    expect((await relay(second)).stdout).toBe("second\n");
    expect(existsSync(stepDir(first))).toBe(false);
    expect(existsSync(join(dirs.work, "first"))).toBe(false);
  });

  it("a heartbeat that stands still fails the step (125)", async () => {
    const id = randomBytes(16).toString("hex");
    fakeStep(id, { started: "{}" });
    writeFileSync(join(dirs.results, "heartbeat"), "1");
    const r = await relay(id, { staleMs: 80, cancelWaitMs: 60 });
    expect(r.code).toBe(RELAY_FAILED);
    expect(r.stderr).toMatch(/does not answer/);
  });
});

describe("output that cannot be written", () => {
  it("is never a successful step (125, with the error named)", async () => {
    let writes = 0;
    startRunner({
      openOutput: () =>
        new Writable({
          write(_chunk, _enc, cb) {
            writes++;
            cb(Object.assign(new Error("no space left"), { code: "ENOSPC" }));
          },
        }),
    });
    const id = submit("echo hello; sleep 0.1; echo more");
    const r = await relay(id);
    expect(writes).toBeGreaterThan(0);
    expect(r.code).toBe(RELAY_FAILED);
    expect(JSON.parse(readFileSync(join(stepDir(id), "exit.json"), "utf8")).error).toBe("output write failed");
  });
});

describe("the command line (real processes)", () => {
  it("serves and relays through the files, as the container and the server do", async () => {
    const script = join(import.meta.dirname, "..", "tools", "containers", "step-runner.mjs");
    const serve = spawn(process.execPath, [script, "serve", "30", dirs.requests, dirs.results], { stdio: "ignore" });
    children.push(serve);
    await until(() => existsSync(join(dirs.results, "ready")));
    const id = submit("echo from the runner; exit 4");
    const relayChild = spawn(process.execPath, [script, "relay", dirs.requests, dirs.results, id], { stdio: ["ignore", "pipe", "pipe"] });
    children.push(relayChild);
    let out = "";
    relayChild.stdout.on("data", (b: Buffer) => (out += b.toString()));
    const code = await new Promise<number | null>((resolve) => relayChild.on("close", (c) => resolve(c)));
    expect(code).toBe(4);
    expect(out).toBe("from the runner\n");
    const ended = new Promise<number | null>((resolve) => serve.on("close", (c) => resolve(c)));
    serve.kill("SIGTERM");
    expect(await ended).toBe(0);
  });

  it("prints a usage line and exits 2 for a wrong command", async () => {
    const script = join(import.meta.dirname, "..", "tools", "containers", "step-runner.mjs");
    const child = spawn(process.execPath, [script, "nonsense"], { stdio: "ignore" });
    children.push(child);
    expect(await new Promise<number | null>((resolve) => child.on("close", (c) => resolve(c)))).toBe(2);
  });
});
