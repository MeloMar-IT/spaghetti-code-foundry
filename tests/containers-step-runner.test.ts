// The step runner and the relay of a run container (#1451), in this process with temporary folders: no Docker, no server.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { DOCKER_DATA_IN_CONTAINER } from "../src/containers/args.js";
import { RUN_TOOLS as SERVER_RUN_TOOLS } from "../src/containers/requests.js";
import { CONTAINER_PATH, RUN_DOCKER_SOCKET } from "../src/containers/run-steps.js";
import { DOCKER_DATA, DOCKER_SOCKET, startRunDocker } from "../tools/containers/run-docker.mjs";
import { RELAY_FAILED, RUN_TOOLS, TOOL_DIRS, cancelStep, checkTools, makeMasker, parseOffset, readCredentials, relayStep, runStep, startStepRunner, validateRequest, writeCredentials } from "../tools/containers/step-runner.mjs";

const root = realpathSync(mkdtempSync(join(tmpdir(), "scf-runner-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
let dirs: { requests: string; results: string; work: string };
let runner: { stop(): Promise<void> } | undefined;
/** The options of `runStep` for the steps that `relay()` runs: set by `startRunner`. */
let stepOpts: Record<string, unknown> | undefined;
/** The exit code each step process gave (the code Docker would report). */
const stepCodes = new Map<string, number>();
/** Every step that `launch` started: teardown aborts and awaits them, so a failed test leaves no step process behind. */
const launched: { controller: AbortController; done: Promise<unknown> }[] = [];
const children: { kill(): void }[] = [];

beforeEach(() => {
  stepOpts = undefined;
  stepCodes.clear();
  launched.length = 0;
  const base = join(root, `t${n++}`);
  dirs = { requests: join(base, "requests"), results: join(base, "results"), work: join(base, "work") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
});
afterEach(async () => {
  for (const l of launched.splice(0)) l.controller.abort();
  await Promise.allSettled(launched.map((l) => l.done));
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

/** The container's runner (ready and heartbeat); `relay()` then runs each step with `runStep`, like `docker exec … step <id>`. */
const startRunner = (over: Record<string, unknown> = {}) => {
  runner = startStepRunner({ requestsDir: dirs.requests, resultsDir: dirs.results, heartbeatMs: 50 });
  stepOpts = { requestsDir: dirs.requests, resultsDir: dirs.results, pollMs: 10, killGraceMs: 200, secretsDir: "", ...over };
};

/** The marker the server writes when Docker says the step is over (temp file, then rename). */
function writeEnd(id: string, why?: string) {
  writeFileSync(join(dirs.requests, `${id}.end.tmp`), JSON.stringify(why ? { why } : {}));
  renameSync(join(dirs.requests, `${id}.end.tmp`), join(dirs.requests, `${id}.end`));
}

/** Runs the step like `docker exec … step <id>` and writes the end marker when it is over, like the server does. */
function launch(id: string, why?: string): Promise<number> {
  const controller = new AbortController();
  const done = (runStep({ ...stepOpts, id, signal: controller.signal }) as Promise<number>).then((code) => {
    stepCodes.set(id, code);
    writeEnd(id, why);
    return code;
  });
  launched.push({ controller, done });
  return done;
}

/** A valid request for `/bin/sh -c script`, written the way the server does (temp file, then rename). */
function submit(script: string, over: Record<string, unknown> = {}): string {
  const id = randomBytes(16).toString("hex");
  const body = { v: 3, id, cmd: "/bin/sh", args: ["-c", script], cwd: dirs.work, env: { PATH: "/usr/bin:/bin" }, stdin: "", ...over };
  writeFileSync(join(dirs.requests, `${id}.tmp`), JSON.stringify(body));
  renameSync(join(dirs.requests, `${id}.tmp`), join(dirs.requests, `${id}.json`));
  return id;
}

/** Runs the relay of a step (and, after `startRunner`, the step itself) and collects what it writes. `stepCode` is what the step process exited with. */
async function relay(id: string, over: Record<string, unknown> = {}) {
  const step = stepOpts ? launch(id) : undefined;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  stdout.on("data", (b: Buffer) => out.push(b));
  stderr.on("data", (b: Buffer) => err.push(b));
  const code = (await relayStep({ requestsDir: dirs.requests, resultsDir: dirs.results, id, stdout, stderr, pollMs: 10, staleMs: 10_000, takeMs: 10_000, cancelWaitMs: 5000, ...over })) as number;
  const stepCode = step ? await step : undefined;
  return { code, stepCode, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), bytes: Buffer.concat(out).length };
}

const stepDir = (id: string) => join(dirs.results, id);
const goodExit = (over: Record<string, unknown> = {}) => JSON.stringify({ v: 3, code: 0, signal: null, stdoutBytes: 0, stderrBytes: 0, ...over });
/** A result folder that a (fake) runner made by hand, and (unless `ended` is false) the end marker: the step is over. */
function fakeStep(id: string, files: Record<string, string>, ended = true) {
  mkdirSync(stepDir(id));
  for (const [k, v] of Object.entries(files)) writeFileSync(join(stepDir(id), k), v);
  if (ended) writeEnd(id);
}

describe("the runner and the relay", () => {
  it("relays the output; the step process exits with the step's code and the relay gives 0, and the files are the ones the protocol names", async () => {
    startRunner();
    const id = submit("echo out; echo err >&2; exit 3");
    const r = await relay(id);
    expect(r.stepCode).toBe(3);
    expect(r.code).toBe(0); // the relay never decides the exit code
    expect(r.stdout).toBe("out\n");
    expect(r.stderr).toBe("err\n");
    expect(JSON.parse(readFileSync(join(dirs.results, "ready"), "utf8"))).toEqual({ protocol: 3 });
    expect(JSON.parse(readFileSync(join(stepDir(id), "exit.json"), "utf8"))).toMatchObject({ v: 3, code: 3, signal: null, stdoutBytes: 4, stderrBytes: 4 });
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
    expect((await done).stepCode).toBe(128 + 15);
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
    expect(r.stepCode).toBe(143);
    expect(r.code).toBe(0);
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
    expect((await done).stepCode).toBe(128 + 9);
  });

  it("is not started when the cancel file is there first", async () => {
    startRunner();
    const marker = join(dirs.work, "ran");
    const id = submit(`touch ${marker}`);
    writeFileSync(join(dirs.requests, `${id}.cancel`), "");
    const r = await relay(id);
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
    fakeStep(id, { started: "{}" }, false);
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
    ["another version", { v: 1 }],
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
    const good = JSON.stringify({ v: 3, id, cmd: "x", args: [], cwd: "/w", env: {}, stdin: "" });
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
    ["a result with another version", goodExit({ v: 1 })],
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
    void launch(id);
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

describe("the exit code is not the relay's and not the container's (#1466)", () => {
  it("gives 0 although the result file of the container says the code is 7", async () => {
    const id = randomBytes(16).toString("hex");
    fakeStep(id, { started: "{}", stdout: "", stderr: "", "exit.json": goodExit({ code: 7 }) });
    const r = await relay(id);
    expect(r.code).toBe(0);
  });

  it("says out of memory and gives 0 for the reason oom (the code is Docker's); an unknown reason says nothing", async () => {
    const oom = randomBytes(16).toString("hex");
    fakeStep(oom, { started: "{}", stdout: "", stderr: "", "exit.json": goodExit() }, false);
    writeEnd(oom, "oom");
    const r = await relay(oom);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("the run container ran out of memory");
    const other = randomBytes(16).toString("hex");
    fakeStep(other, { started: "{}", stdout: "", stderr: "", "exit.json": goodExit() }, false);
    writeEnd(other, "do-what-i-say");
    const o = await relay(other);
    expect(o.code).toBe(0);
    expect(o.stderr).toBe("");
  });

  it.each([
    ["gone", /the run container stopped/],
    ["lost", /service did not answer/],
    ["refused", /restart `scf containers`/],
  ])("fails the step (125) with a fixed text for the reason %s", async (why, text) => {
    const id = randomBytes(16).toString("hex");
    fakeStep(id, { started: "{}", stdout: "", stderr: "" }, false);
    writeEnd(id, why);
    const r = await relay(id);
    expect(r.code).toBe(RELAY_FAILED);
    expect(r.stderr).toMatch(text);
  });

  it("fails (125) when the step never ran and the marker says so", async () => {
    const id = randomBytes(16).toString("hex");
    writeEnd(id);
    const r = await relay(id);
    expect(r.code).toBe(RELAY_FAILED);
    expect(r.stderr).toMatch(/did not run/);
  });

  it.each([
    ["not JSON", "nope"],
    ["not an object", "[1]"],
    ["too long", JSON.stringify({ why: "x".repeat(300) })],
  ])("fails (125) for an end marker that is %s", async (_what, text) => {
    const id = randomBytes(16).toString("hex");
    fakeStep(id, { started: "{}", stdout: "", stderr: "" }, false);
    writeFileSync(join(dirs.requests, `${id}.end`), text);
    const r = await relay(id);
    expect(r.code).toBe(RELAY_FAILED);
    expect(r.stderr).toMatch(/end marker/);
  });

  it("does not read an end marker that is a link", async () => {
    const id = randomBytes(16).toString("hex");
    fakeStep(id, { started: "{}", stdout: "", stderr: "" }, false);
    writeFileSync(join(root, `end${n}`), "{}");
    symlinkSync(join(root, `end${n}`), join(dirs.requests, `${id}.end`));
    expect((await relay(id)).code).toBe(RELAY_FAILED);
  });

  it("cancelStep ends a running step (143), and does nothing for a step that has not started", async () => {
    startRunner();
    const id = submit("echo up; sleep 30");
    const step = launch(id);
    await until(() => existsSync(join(stepDir(id), "started")));
    expect(await cancelStep(dirs.results, id, 2000)).toBe(0);
    expect(await step).toBe(143);
    expect(await cancelStep(dirs.results, randomBytes(16).toString("hex"), 100)).toBe(0);
    expect(await cancelStep(dirs.results, "not-an-id", 100)).toBe(2);
  });

  it("runStep gives 125 for a request that is not there, and does not make the folder", async () => {
    const id = randomBytes(16).toString("hex");
    expect(await runStep({ requestsDir: dirs.requests, resultsDir: dirs.results, id, secretsDir: "" })).toBe(RELAY_FAILED);
    expect(existsSync(stepDir(id))).toBe(false);
  });

  it("runStep gives 125 when the folder of its id exists already (it is not ours to trust)", async () => {
    const id = submit("echo hi");
    mkdirSync(stepDir(id));
    expect(await runStep({ requestsDir: dirs.requests, resultsDir: dirs.results, id, secretsDir: "" })).toBe(RELAY_FAILED);
    expect(readdirSync(stepDir(id))).toEqual([]);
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
    fakeStep(id, { started: "{}" }, false);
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
  const script = join(import.meta.dirname, "..", "tools", "containers", "step-runner.mjs");
  const closed = (child: ReturnType<typeof spawn>) => new Promise<number | null>((resolve) => child.on("close", (c) => resolve(c)));

  it("serves, runs a step with `step` and relays through the files, as the container and the server do", async () => {
    const serve = spawn(process.execPath, [script, "serve", "30", dirs.requests, dirs.results], { stdio: "ignore" });
    children.push(serve);
    await until(() => existsSync(join(dirs.results, "ready")));
    const id = submit("echo from the runner; exit 4");
    const stepChild = spawn(process.execPath, [script, "step", id, dirs.requests, dirs.results], { stdio: "ignore" });
    children.push(stepChild);
    const relayChild = spawn(process.execPath, [script, "relay", dirs.requests, dirs.results, id], { stdio: ["ignore", "pipe", "pipe"] });
    children.push(relayChild);
    let out = "";
    relayChild.stdout.on("data", (b: Buffer) => (out += b.toString()));
    // Docker's exit code of `docker exec … step <id>` is the step's; then the server writes the marker
    expect(await closed(stepChild)).toBe(4);
    writeEnd(id);
    expect(await closed(relayChild)).toBe(0);
    expect(out).toBe("from the runner\n");
    const ended = closed(serve);
    serve.kill("SIGTERM");
    expect(await ended).toBe(0);
  });

  it("stops a step with `cancel`: the step process exits 143", async () => {
    const id = submit("echo up; sleep 30");
    const stepChild = spawn(process.execPath, [script, "step", id, dirs.requests, dirs.results], { stdio: "ignore" });
    children.push(stepChild);
    await until(() => existsSync(join(stepDir(id), "started")));
    const cancelChild = spawn(process.execPath, [script, "cancel", id, dirs.results], { stdio: "ignore" });
    children.push(cancelChild);
    const stepEnded = closed(stepChild); // listened to before the cancel: the close event is not repeated
    expect(await closed(cancelChild)).toBe(0);
    expect(await stepEnded).toBe(143);
  });

  it("prints a usage line and exits 2 for a wrong command", async () => {
    const script = join(import.meta.dirname, "..", "tools", "containers", "step-runner.mjs");
    const child = spawn(process.execPath, [script, "nonsense"], { stdio: "ignore" });
    children.push(child);
    expect(await new Promise<number | null>((resolve) => child.on("close", (c) => resolve(c)))).toBe(2);
  });

  it("writes the credentials from stdin in `credentials` mode, and prints no value when they are refused", async () => {
    const script = join(import.meta.dirname, "..", "tools", "containers", "step-runner.mjs");
    const secrets = join(dirs.work, "secrets");
    mkdirSync(secrets);
    const run = async (input: string) => {
      const child = spawn(process.execPath, [script, "credentials", secrets], { stdio: ["pipe", "pipe", "pipe"] });
      children.push(child);
      let text = "";
      child.stdout.on("data", (b: Buffer) => (text += b.toString()));
      child.stderr.on("data", (b: Buffer) => (text += b.toString()));
      child.stdin.end(input);
      const code = await new Promise<number | null>((resolve) => child.on("close", (c) => resolve(c)));
      return { code, text };
    };
    const refused = await run(JSON.stringify([{ id: "claude", value: `${CRED_A} with spaces` }]));
    expect(refused.code).toBe(2);
    expect(refused.text).not.toContain(CRED_A);
    expect(existsSync(join(secrets, "credentials.json"))).toBe(false);
    const ok = await run(JSON.stringify([{ id: "claude", value: CRED_A }]));
    expect(ok).toEqual({ code: 0, text: "" });
    expect(readCredentials(secrets)).toEqual({ claude: CRED_A });
  });
});

describe("a relay that starts where an earlier one stopped (#1467)", () => {
  const script = join(import.meta.dirname, "..", "tools", "containers", "step-runner.mjs");

  it("copies only the bytes after the offsets, and still checks the totals against what the step counted", async () => {
    startRunner();
    const id = submit("echo one; echo two; echo err1 >&2; echo err2 >&2");
    const r = await relay(id, { from: { stdout: "one\n".length, stderr: "err1\n".length } });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("two\n");
    expect(r.stderr).toBe("err2\n");
  });

  it("is the same as a relay from 0 when the offsets are 0", async () => {
    startRunner();
    const r = await relay(submit("echo one"), { from: { stdout: 0, stderr: 0 } });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("one\n");
  });

  it("fails the copy (125, not complete) when an offset is beyond what the step wrote", async () => {
    startRunner();
    const r = await relay(submit("echo one"), { from: { stdout: 100, stderr: 0 } });
    expect(r.code).toBe(RELAY_FAILED);
    expect(r.stderr).toMatch(/not complete/);
    expect(r.stdout).toBe("");
  });

  it("parses an offset as digits only", () => {
    expect([parseOffset("0"), parseOffset("12")]).toEqual([0, 12]);
    for (const bad of [undefined, "", "-1", "1.5", "1e3", "abc", " 1", "99999999999999999999"]) expect(parseOffset(bad), String(bad)).toBeUndefined();
  });

  it("refuses a relay command line with an offset that is not a number, or with only one", async () => {
    const id = "a".repeat(32);
    for (const extra of [["abc", "0"], ["0", "-1"], ["5"]]) {
      const child = spawn(process.execPath, [script, "relay", dirs.requests, dirs.results, id, ...extra], { stdio: ["ignore", "pipe", "pipe"] });
      children.push(child);
      let text = "";
      child.stderr.on("data", (b: Buffer) => (text += b.toString()));
      expect(await new Promise<number | null>((resolve) => child.on("close", (c) => resolve(c))), extra.join(" ")).toBe(2);
      expect(text).toContain("usage");
    }
  });
});

// clearly fake values
const CRED_A ="fake-credential-value-aaaa";
const CRED_B = "fake-credential-value-bbbb";

describe("the run's credentials (#1452)", () => {
  const list = (...c: [string, string][]) => JSON.stringify(c.map(([id, value]) => ({ id, value })));
  const secretsDir = () => {
    const d = join(dirs.work, "secrets");
    mkdirSync(d, { recursive: true });
    return d;
  };

  it("writes a file of mode 0600 that holds the values by id, and reads it back", () => {
    const dir = secretsDir();
    expect(writeCredentials(list(["claude", CRED_A], ["github", CRED_B]), dir)).toEqual(["claude", "github"]);
    expect(statSync(join(dir, "credentials.json")).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["credentials.json"]);
    expect(readCredentials(dir)).toEqual({ claude: CRED_A, github: CRED_B });
    expect(readCredentials(join(dir, "missing"))).toEqual({});
  });

  const refused: [string, string][] = [
    ["text that is not JSON", `not json ${CRED_A}`],
    ["an object", JSON.stringify({ claude: CRED_A })],
    ["an empty list", "[]"],
    ["a bad id", list(["Claude", CRED_A])],
    ["a value with a space", list(["claude", `${CRED_A} x`])],
    ["a value that is too long", list(["claude", "x".repeat(4097)])],
    ["a duplicate id", list(["claude", CRED_A], ["claude", CRED_B])],
    ["an extra field", JSON.stringify([{ id: "claude", value: CRED_A, more: 1 }])],
  ];
  it.each(refused)("writes no file for %s, and the error holds no value", (_what, text) => {
    const dir = secretsDir();
    let message = "";
    try {
      writeCredentials(text, dir);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toMatch(/fake-credential|xxxx/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("does not read a file that is a link or not valid", () => {
    const dir = secretsDir();
    writeFileSync(join(dir, "real"), JSON.stringify({ claude: CRED_A }));
    symlinkSync(join(dir, "real"), join(dir, "credentials.json"));
    expect(readCredentials(dir)).toBeUndefined();
    rmSync(join(dir, "credentials.json"));
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ claude: "short" }));
    expect(readCredentials(dir)).toBeUndefined();
  });

  it("gives a step the value of its reference, and the request file never needed it", async () => {
    const dir = secretsDir();
    writeCredentials(list(["claude", CRED_A]), dir);
    const seen: Record<string, string | undefined>[] = [];
    startRunner({ secretsDir: dir, hostEnv: (e: Record<string, string>) => (seen.push(e), { ...e, PATH: process.env.PATH }) });
    const id = submit('printf "%s" "$TOKEN_X" > out.txt', { credentials: { TOKEN_X: "claude" } });
    expect((await relay(id)).code).toBe(0);
    expect(seen[0]?.TOKEN_X).toBe(CRED_A);
    expect(readFileSync(join(dirs.work, "out.txt"), "utf8")).toBe(CRED_A);
  });

  it("fails a step that names a credential the container does not have (125, a fixed message)", async () => {
    const dir = secretsDir();
    writeCredentials(list(["claude", CRED_A]), dir);
    startRunner({ secretsDir: dir });
    const marker = join(dirs.work, "ran");
    const id = submit(`touch ${marker}`, { credentials: { TOKEN_X: "github" } });
    const r = await relay(id);
    expect(r.code).toBe(RELAY_FAILED);
    expect(r.stderr).toContain("the run container has no credential this step needs");
    expect(existsSync(marker)).toBe(false);
    expect(JSON.parse(readFileSync(join(stepDir(id), "exit.json"), "utf8")).error).toBe("the run container has no credential this step needs");
  });

  it("refuses a request with a bad reference", () => {
    const id = "b".repeat(32);
    const base = { v: 3, id, cmd: "x", args: [], cwd: "/w", env: {}, stdin: "" };
    const check = (credentials: unknown) => validateRequest(JSON.stringify({ ...base, credentials }), id).ok;
    expect([check({ TOKEN_X: "claude" }), check({ "bad name": "claude" }), check({ TOKEN_X: "Claude" }), check({ TOKEN_X: 5 }), check([]), check(null)]).toEqual([true, false, false, false, false, false]);
    expect(check(Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`V${i}`, "claude"])))).toBe(false);
    expect(validateRequest(JSON.stringify(base), id)).toMatchObject({ ok: true, request: { credentials: {} } });
  });

  it("hides a credential in stdout and stderr files, and counts what it wrote (the split across chunks is tested on makeMasker)", async () => {
    const dir = secretsDir();
    writeCredentials(list(["claude", CRED_A]), dir);
    startRunner({ secretsDir: dir });
    // the value is printed whole and in two writes: whatever the chunks the pipe delivers, the files hold no value
    const half = Math.floor(CRED_A.length / 2);
    const script = [
      `printf "before ${CRED_A} after\\n"`,
      `printf "${CRED_A.slice(0, half)}"; printf "${CRED_A.slice(half)} end\\n"`,
      `printf "err ${CRED_A}\\n" >&2`,
      `printf "${CRED_A.slice(0, half)}" >&2; printf "${CRED_A.slice(half)}" >&2`,
    ].join("; ");
    const id = submit(script);
    const r = await relay(id);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("before *** after\n*** end\n");
    expect(r.stderr).toBe("err ***\n***");
    for (const f of ["stdout", "stderr"]) expect(readFileSync(join(stepDir(id), f), "utf8")).not.toContain(CRED_A);
    expect(JSON.parse(readFileSync(join(stepDir(id), "exit.json"), "utf8"))).toMatchObject({ stdoutBytes: Buffer.byteLength(r.stdout), stderrBytes: Buffer.byteLength(r.stderr) });
  });

  it("masks a value split at every point between two chunks, and at three points (no process, no timing)", () => {
    for (let at = 1; at < CRED_A.length; at++) {
      const m = makeMasker([CRED_A]);
      const out = Buffer.concat([m.push(Buffer.from(`x${CRED_A.slice(0, at)}`)), m.push(Buffer.from(`${CRED_A.slice(at)}y`)), m.end()]).toString("utf8");
      expect(out, `split at ${at}`).toBe("x***y");
    }
    const m = makeMasker([CRED_A]);
    const a = CRED_A.slice(0, 4);
    const b = CRED_A.slice(4, 9);
    const c = CRED_A.slice(9);
    expect(Buffer.concat([m.push(Buffer.from(a)), m.push(Buffer.from(b)), m.push(Buffer.from(c)), m.end()]).toString("utf8")).toBe("***");
  });

  it("masks a value at the very end of the output, and passes other bytes through unchanged", () => {
    const m = makeMasker([CRED_A, CRED_B]);
    const parts = [m.push(Buffer.from("a ")), m.push(Buffer.from(CRED_A.slice(0, 5))), m.push(Buffer.from(`${CRED_A.slice(5)}${CRED_B.slice(0, 3)}`)), m.push(Buffer.from(`${CRED_B.slice(3)}é\n`)), m.end()];
    expect(Buffer.concat(parts).toString("utf8")).toBe("a ******é\n");
    const plain = makeMasker([]);
    const bytes = Buffer.from([0xff, 0xfe, 0x00]);
    expect(plain.push(bytes)).toBe(bytes);
    // the bytes of a character that is split across chunks come out whole
    const w = makeMasker([CRED_A]);
    const out = Buffer.concat([w.push(Buffer.from([0xc3])), w.push(Buffer.from([0xa9])), w.end()]);
    expect(out.toString("utf8")).toBe("é");
  });
});

describe("the run's own Docker (#1240)", () => {
  it("uses the same paths as the server", () => {
    expect(DOCKER_SOCKET).toBe(RUN_DOCKER_SOCKET);
    expect(DOCKER_DATA).toBe(DOCKER_DATA_IN_CONTAINER);
  });

  it("starts the daemon with the fixed arguments in its own group, and stop() ends it", async () => {
    const dir = join(root, `docker${n++}`);
    const data = join(root, `data${n}`);
    mkdirSync(data);
    const argvFile = join(root, `argv${n}`);
    const bin = join(root, `fake-dockerd${n}`);
    // writes its arguments and XDG_RUNTIME_DIR, then waits for a signal
    writeFileSync(bin, `#!/bin/sh\necho "$XDG_RUNTIME_DIR $*" > "${argvFile}"\ntrap 'exit 0' TERM\nwhile true; do sleep 0.1; done\n`, { mode: 0o755 });
    const logs: string[] = [];
    const d = startRunDocker({ bin, dir, dataRoot: data, log: (t: string) => logs.push(t), stopWaitMs: 5000 });
    // registered at once: a failing assertion below must not leave the loop running
    onTestFinished(() => d.stop());
    await until(() => existsSync(argvFile) && readFileSync(argvFile, "utf8").endsWith("\n"));
    expect(readFileSync(argvFile, "utf8").trim()).toBe(`${dir} --data-root ${data} --exec-root ${dir}/exec --pidfile ${dir}/docker.pid -H unix://${dir}/docker.sock`);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    await d.stop();
    expect(logs.join("\n")).toMatch(/the run's Docker stopped \(exit 0\)/);
    await d.stop(); // a second stop is harmless
  });

  it("logs a fixed line when the program is missing, and does not throw", async () => {
    const logs: string[] = [];
    const data = join(root, `data${n}`);
    mkdirSync(data);
    const d = startRunDocker({ bin: join(root, "no-such-dockerd"), dir: join(root, `docker${n++}`), dataRoot: data, log: (t: string) => logs.push(t) });
    await until(() => logs.length > 0);
    expect(logs).toEqual(["the run's Docker could not be started: ENOENT"]);
    await d.stop();
  });

  it("does not start the daemon when the data folder is not writable for this user", () => {
    const logs: string[] = [];
    let spawned = 0;
    const spawnFn = () => {
      spawned++;
      throw new Error("must not be called");
    };
    const d = startRunDocker({ bin: "unused", dir: join(root, `docker${n++}`), dataRoot: join(root, "no-such-data-folder"), spawnFn, log: (t: string) => logs.push(t) });
    expect(spawned).toBe(0);
    expect(logs).toEqual([`the run's Docker was not started: the data folder ${join(root, "no-such-data-folder")} is not writable by this user (the image must provide it)`]);
    return d.stop();
  });
});

describe("the dependency report of a step (#1573)", () => {
  const inWork = (p: string) => (p.startsWith("/work/") ? dirs.work + p.slice("/work".length) : p);
  const reports = () => readdirSync(dirs.results).filter((f) => f.startsWith("deps-")).sort();

  it("names the folders that have files; an empty or linked folder is not named", async () => {
    startRunner({ hostPath: inWork });
    mkdirSync(join(dirs.work, "node_modules"));
    mkdirSync(join(dirs.work, "repo"));
    symlinkSync(root, join(dirs.work, "repo", "node_modules"));
    expect((await relay(submit("true"))).code).toBe(0);
    expect(reports()).toEqual([]);
    const id = submit("echo x > node_modules/a");
    expect((await relay(id)).stepCode).toBe(0);
    expect(reports()).toEqual([`deps-${id}.json`]);
    expect(JSON.parse(readFileSync(join(dirs.results, `deps-${id}.json`), "utf8"))).toEqual({ filled: ["node_modules"] });
  });

  it("gives two steps at once a report each", async () => {
    startRunner({ hostPath: inWork });
    mkdirSync(join(dirs.work, "node_modules"));
    const ids = [submit("echo x > node_modules/a"), submit("echo x > node_modules/b")];
    await Promise.all(ids.map((id) => relay(id)));
    expect(reports()).toEqual(ids.map((id) => `deps-${id}.json`).sort());
  });

  it("fails the step when the report cannot be written", async () => {
    startRunner({ hostPath: inWork });
    mkdirSync(join(dirs.work, "node_modules"));
    const id = submit("echo x > node_modules/a");
    mkdirSync(join(dirs.results, `deps-${id}.json`));
    const r = await relay(id);
    expect(r.stepCode).toBe(RELAY_FAILED);
    expect(r.stderr).toMatch(/dependency report/);
  });
});

describe("makeMasker says whether it hid a value (#1469)", () => {
  it("is false for text without a value, and true once a value was hidden, also when it is split across chunks", () => {
    const m = makeMasker(["secret-value-0001"]);
    const out = [m.push(Buffer.from("a *** b secret-val")), m.push(Buffer.from("ue-0001 c")), m.end()].map((b) => b.toString("latin1")).join("");
    expect(out).toContain("***");
    expect(out.replace(/\*\*\*/g, "")).not.toContain("secret-value-0001");
    expect(m.masked()).toBe(true);
    const plain = makeMasker(["secret-value-0001"]);
    plain.push(Buffer.from("a *** b"));
    plain.end();
    expect(plain.masked()).toBe(false); // a literal *** is not a hidden value
    expect(makeMasker([]).masked()).toBe(false);
  });
});

describe("the tools of the run image (#1465)", () => {
  const script = join(process.cwd(), "tools", "containers", "step-runner.mjs");
  /** The CLI as the container service calls it. */
  const cli = (...args: string[]) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [script, "check", ...args], { stdio: ["ignore", "pipe", "pipe"] });
      children.push(child);
      let out = "";
      let err = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (err += d.toString()));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out, err }));
    });
  const program = (dir: string, name: string, mode = 0o755) => writeFileSync(join(dir, name), "#!/bin/sh\nexit 0\n", { mode });
  let toolDir: string;
  beforeEach(() => {
    toolDir = join(dirs.work, "bin");
    mkdirSync(toolDir);
  });

  it("exits 0 and prints nothing when every tool is a program, also through a symlink", async () => {
    program(toolDir, "git");
    program(toolDir, "real-gh");
    symlinkSync(join(toolDir, "real-gh"), join(toolDir, "gh"));
    program(toolDir, "claude");
    expect(await cli("claude,git,gh", toolDir)).toEqual({ code: 0, out: "", err: "" });
  });

  it("exits 1 and names each missing tool on its own line: absent, not executable, or a folder", async () => {
    program(toolDir, "git");
    program(toolDir, "gh", 0o644);
    mkdirSync(join(toolDir, "codex"));
    expect(await cli("claude,codex,git,gh", toolDir)).toEqual({ code: 1, out: "claude\ncodex\ngh\n", err: "" });
  });

  it("looks in the step's PATH folders when no folder is given, so a tool that is not there is missing", async () => {
    // the real default folders: a tool name that no image has there is reported, and the exit code is 1 or 0, never a usage error
    const r = await cli("codex,git,gh,claude");
    expect([0, 1]).toContain(r.code);
    if (r.code === 1) expect(r.out.split("\n").filter(Boolean).every((l) => RUN_TOOLS.includes(l))).toBe(true);
    expect(r.err).toBe("");
  });

  it("the CLI exits 2 with a usage line and nothing on stdout for an unknown name", async () => {
    const r = await cli("curl");
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toContain("usage: step-runner.mjs check");
  });

  it.each([
    ["an unknown name", "curl"],
    ["a name with a separator", "git;rm"],
    ["a repeated name", "git,git"],
    ["an empty list", ""],
    ["no list", undefined],
  ])("checkTools refuses %s with code 2 and nothing on stdout", (_what, list) => {
    const r = checkTools(list as string, [toolDir]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("usage: step-runner.mjs check");
  });

  it("checkTools refuses a relative folder with code 2", () => {
    expect(checkTools("git", ["relative/dir"]).code).toBe(2);
    expect(checkTools("git", ["/abs", "rel"]).code).toBe(2);
  });

  it("checkTools checks in this process without throwing", () => {
    program(toolDir, "git");
    expect(checkTools("git", [toolDir])).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(checkTools("gh", [toolDir])).toMatchObject({ code: 1, stdout: "gh\n" });
  });

  it("keeps its lists the same as the server's", () => {
    expect([...RUN_TOOLS]).toEqual([...SERVER_RUN_TOOLS]);
    expect(TOOL_DIRS.join(":")).toBe(CONTAINER_PATH);
  });
});
