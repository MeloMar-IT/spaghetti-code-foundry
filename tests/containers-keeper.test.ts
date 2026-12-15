// test-budget: the four restart cases start real keeper processes and a real service socket (about 3 s to 13 s each alone, more under load);
// the other cases are in-process or unit-sized. Keep the restart cases few.
// The keeper of a step and a restart of the container service (#1467). The keeper (tools/containers/exec-keeper.mjs) is a real
// process that owns the `docker exec` of a step and writes its record; the docker is a Node script (tests/fixtures/fake-docker.mjs).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { containerRequest } from "../src/containers/client.js";
import { containerName } from "../src/containers/names.js";
import { z } from "zod";
import { keeperFileOf, keptDockerExec } from "../src/containers/kept-exec.js";
import { ContainerResponseSchema } from "../src/containers/requests.js";
import { dockerExec, startContainerService } from "../src/containers/service.js";
import { KEEPER_FAILED, keeperFileOf as keeperFileOfScript, runKeeper } from "../tools/containers/exec-keeper.mjs";
import { INSTALL, drive, harness } from "./containers-helpers.js";

const FAKE_DOCKER = join(import.meta.dirname, "fixtures", "fake-docker.mjs");
const KEEPER = join(import.meta.dirname, "..", "tools", "containers", "exec-keeper.mjs");
// a short folder: a socket path is limited to 103 bytes
const root = realpathSync(mkdtempSync("/tmp/scfk-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let folders = 0;
const STEP = "a".repeat(32);
const NAME = containerName(INSTALL, "r1");

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

/** Waits for a condition that another process makes true; gives up after 10 s. */
async function until(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 10_000;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`gave up waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const readJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

describe("runKeeper", () => {
  /** A command that ends with `code` once `release` exists. */
  const waiting = (release: string, code: number): string[] => ["-e", `const fs = require("fs"); const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) process.exit(${code}); }, 5);`, "--"];
  const fresh = () => {
    const dir = join(root, `k${folders++}`);
    mkdirSync(dir, { recursive: true });
    return { dir, record: join(dir, `${STEP}.json`), release: join(root, `release${folders++}`) };
  };

  it("writes running with its pid first, and finished with the code of the command when it ends", async () => {
    const { record, release } = fresh();
    const done = runKeeper({ recordFile: record, timeoutMs: 10_000, bin: process.execPath, args: waiting(release, 3), pid: 4242 });
    closers.push(async () => {
      writeFileSync(release, "");
      await done;
    });
    await until("the running record", () => existsSync(record));
    await until("the keeper file", () => existsSync(keeperFileOf(record)));
    expect(readJson(record)).toEqual({ v: 1, state: "running" });
    expect(readJson(keeperFileOf(record))).toEqual({ v: 1, pid: 4242 });
    writeFileSync(release, "");
    expect(await done).toBe(3);
    expect(readJson(record)).toEqual({ v: 1, state: "finished", code: 3 });
  });

  it("the running record keeps the format of an older service (rollback)", async () => {
    const { record, release } = fresh();
    const done = runKeeper({ recordFile: record, timeoutMs: 10_000, bin: process.execPath, args: waiting(release, 0) });
    closers.push(async () => {
      writeFileSync(release, "");
      await done; // the keeper ends whatever the assertions did
    });
    await until("the keeper file", () => existsSync(keeperFileOf(record)));
    // the schema of #1466: only v and state
    const running = z.object({ v: z.literal(1), state: z.literal("running") }).strict();
    const finished = z.object({ v: z.literal(1), state: z.literal("finished"), code: z.number().int().min(0).max(255) }).strict();
    expect(running.safeParse(readJson(record)).success).toBe(true);
    writeFileSync(release, "");
    await done;
    expect(finished.safeParse(readJson(record)).success).toBe(true);
  });

  it("does not run the command when it cannot write its keeper file", async () => {
    const { record } = fresh();
    mkdirSync(keeperFileOf(record)); // a folder where the file goes: the rename fails
    const marker = join(root, `marker${folders++}`);
    expect(await runKeeper({ recordFile: record, timeoutMs: 5000, bin: process.execPath, args: ["-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "")`] })).toBe(KEEPER_FAILED);
    expect(existsSync(marker)).toBe(false);
  });

  it("keeperFileOf of the keeper and of the service agree", () => {
    const rec = join(root, `${STEP}.json`);
    expect(keeperFileOf(rec)).toBe(keeperFileOfScript(rec));
    expect(keeperFileOf(rec)).toBe(join(root, `${STEP}.keeper.json`));
    expect(keeperFileOf(rec)).not.toBe(rec);
  });

  it("started resolves from the keeper file while the command still runs", async () => {
    const { record, release } = fresh();
    const exec = keptDockerExec(process.execPath, [], process.env, { script: KEEPER, startWaitMs: 8000 });
    const run = exec(waiting(release, 0), record, 10_000);
    closers.push(async () => {
      writeFileSync(release, "");
      await run.done;
    });
    let ended = false;
    void run.done.then(() => {
      ended = true;
    });
    await run.started;
    expect(existsSync(keeperFileOf(record))).toBe(true);
    expect(ended).toBe(false);
    writeFileSync(release, "");
    await run.done;
  });

  it("gives 125 for a command that outlives the time limit, and for one that cannot start", async () => {
    const { record, release } = fresh();
    expect(await runKeeper({ recordFile: record, timeoutMs: 100, bin: process.execPath, args: waiting(release, 0) })).toBe(125);
    expect(readJson(record)).toEqual({ v: 1, state: "finished", code: 125 });
    const other = fresh();
    expect(await runKeeper({ recordFile: other.record, timeoutMs: 5000, bin: join(other.dir, "no-such-program"), args: [] })).toBe(125);
    expect(readJson(other.record)).toEqual({ v: 1, state: "finished", code: 125 });
  });

  it("writes no record when the folder of the records was removed meanwhile (the removal is not undone)", async () => {
    const { dir, record, release } = fresh();
    const done = runKeeper({ recordFile: record, timeoutMs: 10_000, bin: process.execPath, args: waiting(release, 0) });
    await until("the running record", () => existsSync(record));
    rmSync(dir, { recursive: true, force: true }); // the service stopped the container and forgot its steps
    writeFileSync(release, "");
    expect(await done).toBe(0); // the command's own code; no record is written for it
    expect(existsSync(dir)).toBe(false);
  });

  it("retries a failed write of the result, and never makes up a code when it cannot be written", async () => {
    const { record, release } = fresh();
    const done = runKeeper({ recordFile: record, timeoutMs: 10_000, bin: process.execPath, args: waiting(release, 3), tries: 3, retryMs: 5 });
    await until("the running record", () => existsSync(record));
    mkdirSync(`${record}.keeper.tmp`); // the temporary file cannot be made
    writeFileSync(release, "");
    expect(await done).toBe(KEEPER_FAILED);
    expect(readJson(record)).toEqual({ v: 1, state: "running" });
    expect(readJson(keeperFileOf(record))).toEqual({ v: 1, pid: process.pid }); // still running: it reads "lost", the step runs again
  });

  it("does not run the command when it cannot write the running record", async () => {
    const { dir } = fresh();
    expect(await runKeeper({ recordFile: join(dir, "missing", `${STEP}.json`), timeoutMs: 1000, bin: process.execPath, args: ["-e", "process.exit(0)"] })).toBe(KEEPER_FAILED);
  });

  it("refuses a bad command line with its own failure code", () => {
    const r = spawnSync(process.execPath, [KEEPER, "relative/file", "1000", "--", "true"], { encoding: "utf8" });
    expect(r.status).toBe(KEEPER_FAILED);
    expect(r.stderr).toContain("usage");
  });
});

describe("a restart of the container service alone", () => {
  const ask = (h: { o: { socketPath: string } }, req: object) => containerRequest(h.o.socketPath, req as never);

  /** A service A with a held step, closed again: only the keeper of the step is left. Returns what a second service B needs. */
  async function afterRestart(env: NodeJS.ProcessEnv = {}) {
    const release = join(root, `release${folders++}`);
    const dir = join(root, `d${folders++}`);
    mkdirSync(dir, { recursive: true });
    // registered first: however the test ends, the held step is released and its keeper's end is waited for
    let stepRecord: string | undefined;
    const keeperEnded = (): boolean => stepRecord !== undefined && existsSync(stepRecord) && (readJson(stepRecord) as { state: string }).state === "finished";
    closers.push(async () => {
      writeFileSync(release, "");
      if (stepRecord) await until("the keeper's end", keeperEnded).catch(() => undefined);
    });
    const dockerEnv: NodeJS.ProcessEnv = { ...process.env, FAKE_DOCKER_HOLD: release, FAKE_DOCKER_EXEC_CODE: "3", ...env, FAKE_DOCKER_LOG: join(dir, "log"), FAKE_DOCKER_STATE: join(dir, "state.json") };
    writeFileSync(join(dir, "log"), "");
    const keptExec = keptDockerExec(process.execPath, [FAKE_DOCKER], dockerEnv);
    const h = harness(root, { docker: dockerExec(process.execPath, [FAKE_DOCKER], dockerEnv), keptExec });
    drive(h.runDir); // the run is active: the start-up sweep of B keeps its container
    const a = await startContainerService(h.o);
    closers.push(() => a.close()); // closed again by a test that restarts it: close is idempotent
    expect(await ask(h, { op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(await ask(h, { op: "exec", runId: "r1", stepId: STEP })).toEqual({ ok: true });
    stepRecord = join(h.data, "containers", "steps", "r1", `${STEP}.json`);
    const record = stepRecord;
    expect(readJson(record)).toEqual({ v: 1, state: "running" });
    expect(readJson(keeperFileOf(record))).toMatchObject({ v: 1, pid: expect.any(Number) }); // the keeper wrote it before the answer
    await until("the held step", () => existsSync(join(dir, `state.json.held.${STEP}`)));
    await a.close(); // the service goes; the keeper and its `docker exec` do not
    const restart = async () => {
      const b = await startContainerService(h.o);
      closers.push(() => b.close());
    };
    return { h, release, record, restart, dir };
  }

  it("answers running, and then finished with Docker's code, for a step that the first service started", async () => {
    const { h, release, restart } = await afterRestart();
    await restart();
    expect(await ask(h, { op: "step", runId: "r1", stepId: STEP })).toEqual({ ok: true, step: { state: "running" } });
    expect(await ask(h, { op: "status", runId: "r1" })).toEqual({ ok: true, state: "running" });
    writeFileSync(release, "");
    await until("the code", async () => JSON.stringify(await ask(h, { op: "step", runId: "r1", stepId: STEP })) === JSON.stringify({ ok: true, step: { state: "finished", code: 3 } }));
  });

  it("answers finished with the code for a step that ended while no service ran", async () => {
    const { h, release, record, restart } = await afterRestart();
    writeFileSync(release, "");
    await until("the keeper's record", () => (readJson(record) as { state: string }).state === "finished");
    await restart();
    expect(await ask(h, { op: "step", runId: "r1", stepId: STEP })).toEqual({ ok: true, step: { state: "finished", code: 3 } });
  });

  it("cancels, from the second service, a step that the first one started", async () => {
    const { h, dir, restart } = await afterRestart();
    await restart();
    expect(await ask(h, { op: "cancel", runId: "r1", stepId: STEP })).toEqual({ ok: true });
    expect(readFileSync(join(dir, "log"), "utf8")).toContain(`"cancel","${STEP}"`);
    await until("the code", async () => JSON.stringify(await ask(h, { op: "step", runId: "r1", stepId: STEP })) === JSON.stringify({ ok: true, step: { state: "finished", code: 143 } }));
  });

  it("keeps the keeper's pid in its own file, and the answer to a client has no pid", async () => {
    const { h, record, release, restart } = await afterRestart();
    await restart();
    expect(readJson(record)).not.toHaveProperty("pid");
    expect((readJson(keeperFileOf(record)) as { pid?: number }).pid).toBeGreaterThan(0);
    const r = await ask(h, { op: "step", runId: "r1", stepId: STEP });
    expect(ContainerResponseSchema.safeParse(r).success).toBe(true);
    expect(JSON.stringify(r)).not.toContain("pid");
    writeFileSync(release, ""); // lets the keeper end before the test folders go
    await until("the end", () => (readJson(record) as { state: string }).state === "finished");
  });
});

describe("a running record whose keeper is gone", () => {
  // in-process: the record is read by handleRequest directly (no socket, no docker process)
  const ask = (h: { req(r: unknown): Promise<unknown> }, req: object) => h.req(req);
  function withRecord(rec: object, ageS = 0, keeper?: unknown) {
    const h = harness(root);
    const dir = join(h.data, "containers", "steps", "r1");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${STEP}.json`);
    writeFileSync(file, JSON.stringify(rec));
    if (keeper === "dir") mkdirSync(keeperFileOf(file));
    else if (keeper !== undefined) writeFileSync(keeperFileOf(file), typeof keeper === "string" ? keeper : JSON.stringify(keeper));
    if (ageS > 0) utimesSync(file, new Date(Date.now() - ageS * 1000), new Date(Date.now() - ageS * 1000));
    return h;
  }

  it("reads the pid from the keeper file: dead means lost, alive means running", async () => {
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
    const lost = withRecord({ v: 1, state: "running" }, 0, { v: 1, pid: dead });
    expect(JSON.stringify(await ask(lost, { op: "step", runId: "r1", stepId: STEP }))).toMatch(/lost/);
    const alive = withRecord({ v: 1, state: "running" }, 120, { v: 1, pid: process.pid });
    expect(await ask(alive, { op: "step", runId: "r1", stepId: STEP })).toEqual({ ok: true, step: { state: "running" } });
  });

  it.each([
    ["not json", "not json"],
    ["extra keys", { v: 1, pid: 1, x: 1 }],
    ["a folder", "dir"],
    ["over 1 KiB", "x".repeat(2048)],
  ])("a keeper file that is %s counts as no pid", async (_name, keeper) => {
    const young = withRecord({ v: 1, state: "running" }, 0, keeper);
    expect(await ask(young, { op: "step", runId: "r1", stepId: STEP })).toEqual({ ok: true, step: { state: "running" } });
    const old = withRecord({ v: 1, state: "running" }, 120, keeper);
    expect(JSON.stringify(await ask(old, { op: "step", runId: "r1", stepId: STEP }))).toMatch(/lost/);
  });

  it("answers lost when the pid is dead (a record of an earlier build with the pid inside)", async () => {
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid; // ended: its pid is free
    const h = withRecord({ v: 1, state: "running", pid: dead });
    const r = await ask(h, { op: "step", runId: "r1", stepId: STEP });
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).toMatch(/lost/);
  });

  it("answers running while the pid lives (a record of an earlier build with the pid inside)", async () => {
    const h = withRecord({ v: 1, state: "running", pid: process.pid });
    expect(await ask(h, { op: "step", runId: "r1", stepId: STEP })).toEqual({ ok: true, step: { state: "running" } });
  });

  it("answers lost for a record with no pid after the start grace period, and running before it (an older service's record)", async () => {
    const old = withRecord({ v: 1, state: "running" }, 120);
    expect(JSON.stringify(await ask(old, { op: "step", runId: "r1", stepId: STEP }))).toMatch(/lost/);
    const young = withRecord({ v: 1, state: "running" });
    expect(await ask(young, { op: "step", runId: "r1", stepId: STEP })).toEqual({ ok: true, step: { state: "running" } });
  });

  it("still reads a legacy finished record", async () => {
    const h = withRecord({ v: 1, state: "finished", code: 7 });
    expect(await ask(h, { op: "step", runId: "r1", stepId: STEP })).toEqual({ ok: true, step: { state: "finished", code: 7 } });
  });
});
