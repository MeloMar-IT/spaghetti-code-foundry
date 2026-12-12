// The keeper of a step and a restart of the container service (#1467). The keeper (tools/containers/exec-keeper.mjs) is a real
// process that owns the `docker exec` of a step and writes its record; the docker is a Node script (tests/fixtures/fake-docker.mjs).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { containerRequest } from "../src/containers/client.js";
import { containerName } from "../src/containers/args.js";
import { keptDockerExec } from "../src/containers/kept-exec.js";
import { ContainerResponseSchema } from "../src/containers/requests.js";
import { dockerExec, startContainerService } from "../src/containers/service.js";
import { KEEPER_FAILED, runKeeper } from "../tools/containers/exec-keeper.mjs";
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
    await until("the running record", () => existsSync(record));
    expect(readJson(record)).toEqual({ v: 1, state: "running", pid: 4242 });
    writeFileSync(release, "");
    expect(await done).toBe(3);
    expect(readJson(record)).toEqual({ v: 1, state: "finished", code: 3 });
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
    expect(readJson(record)).toEqual({ v: 1, state: "running", pid: process.pid }); // still running: it reads "lost", the step runs again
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
    expect(readJson(record)).toMatchObject({ v: 1, state: "running", pid: expect.any(Number) }); // the keeper wrote it before the answer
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

  it("keeps the record when the keeper's pid is in it, and the answer to a client has no pid", async () => {
    const { h, record, release, restart } = await afterRestart();
    await restart();
    expect((readJson(record) as { pid?: number }).pid).toBeGreaterThan(0);
    const r = await ask(h, { op: "step", runId: "r1", stepId: STEP });
    expect(ContainerResponseSchema.safeParse(r).success).toBe(true);
    expect(JSON.stringify(r)).not.toContain("pid");
    writeFileSync(release, ""); // lets the keeper end before the test folders go
    await until("the end", () => (readJson(record) as { state: string }).state === "finished");
  });
});

describe("a running record whose keeper is gone", () => {
  const ask = (h: { o: { socketPath: string } }, req: object) => containerRequest(h.o.socketPath, req as never);
  async function withRecord(rec: object, ageS = 0) {
    const h = harness(root, { docker: dockerExec(process.execPath, [FAKE_DOCKER], { ...process.env, FAKE_DOCKER_STATE: join(root, `s${folders++}.json`) }) });
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    const dir = join(h.data, "containers", "steps", "r1");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${STEP}.json`);
    writeFileSync(file, JSON.stringify(rec));
    if (ageS > 0) utimesSync(file, new Date(Date.now() - ageS * 1000), new Date(Date.now() - ageS * 1000));
    return h;
  }

  it("answers lost when the pid is dead", async () => {
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid; // ended: its pid is free
    const h = await withRecord({ v: 1, state: "running", pid: dead });
    const r = await ask(h, { op: "step", runId: "r1", stepId: STEP });
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).toMatch(/lost/);
  });

  it("answers running while the pid lives", async () => {
    const h = await withRecord({ v: 1, state: "running", pid: process.pid });
    expect(await ask(h, { op: "step", runId: "r1", stepId: STEP })).toEqual({ ok: true, step: { state: "running" } });
  });

  it("answers lost for a record with no pid after the start grace period, and running before it (an older service's record)", async () => {
    const old = await withRecord({ v: 1, state: "running" }, 120);
    expect(JSON.stringify(await ask(old, { op: "step", runId: "r1", stepId: STEP }))).toMatch(/lost/);
    const young = await withRecord({ v: 1, state: "running" });
    expect(await ask(young, { op: "step", runId: "r1", stepId: STEP })).toEqual({ ok: true, step: { state: "running" } });
  });

  it("still reads a legacy finished record", async () => {
    const h = await withRecord({ v: 1, state: "finished", code: 7 });
    expect(await ask(h, { op: "step", runId: "r1", stepId: STEP })).toEqual({ ok: true, step: { state: "finished", code: 7 } });
  });
});
