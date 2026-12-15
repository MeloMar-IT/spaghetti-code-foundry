// The one real-process boundary of the container service (#1450): the socket, the service and a `docker` that is a Node script.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { containerRequest } from "../src/containers/client.js";
import { ContainerRefusal, RUNNER_IN_CONTAINER, credentialsArgs, detailArgs, stepCancelArgs, stepExecArgs } from "../src/containers/args.js";
import { containerName } from "../src/containers/names.js";
import { ContainerRequestSchema, ContainerResponseSchema } from "../src/containers/requests.js";
import { type DockerExec, dockerExec, startContainerService, sweepContainers } from "../src/containers/service.js";
import { INSTALL, addRun, drive, harness, imageId } from "./containers-helpers.js";

const FAKE_DOCKER = join(import.meta.dirname, "fixtures", "fake-docker.mjs");
// a short folder: a socket path is limited to 103 bytes
const root = realpathSync(mkdtempSync("/tmp/scfb-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let folders = 0;

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

/** A docker that is the fake script: its state and log are files in a temporary folder. */
/** `seed`: the boxes the docker already has when it starts (the state file of the fake). */
function fakeDocker(extra: NodeJS.ProcessEnv = {}, seed?: object): DockerExec & { dir: string } {
  const dir = join(root, `d${folders++}`);
  mkdirSync(dir, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra, FAKE_DOCKER_LOG: join(dir, "log"), FAKE_DOCKER_STATE: join(dir, "state.json") };
  writeFileSync(join(dir, "log"), "");
  if (seed) writeFileSync(join(dir, "state.json"), JSON.stringify(seed));
  return Object.assign(dockerExec(process.execPath, [FAKE_DOCKER], env), { dir });
}

describe("the real chain: client, socket, service and a docker script", () => {
  it("starts, reads the status and logs, and stops a container through the socket", async () => {
    const h = harness(root, { docker: fakeDocker() });
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    expect(await containerRequest(h.o.socketPath, { op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(await containerRequest(h.o.socketPath, { op: "status", runId: "r1" })).toEqual({ ok: true, state: "running" });
    const logs = await containerRequest(h.o.socketPath, { op: "logs", runId: "r1", lines: 3 });
    expect(logs).toEqual({ ok: true, logs: "line 1\nline 2\nline 3\n" });
    expect(await containerRequest(h.o.socketPath, { op: "stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
    expect(await containerRequest(h.o.socketPath, { op: "status", runId: "r1" })).toEqual({ ok: true, state: "absent" });
  });

  it("removes a leftover container of a run with no driver at start-up, and keeps one of a driven run", async () => {
    const far = String(Date.now() + 3_600_000);
    const box = (id: string, run: string) => ({ id, status: "running", labels: { "scf.install": INSTALL, "scf.run": run, "scf.deadline": far } });
    const seed = { next: 10, boxes: { [containerName(INSTALL, "r1")]: box("o1", "r1"), [containerName(INSTALL, "r2")]: box("o2", "r2") } };
    const h = harness(root, { docker: fakeDocker({}, seed) });
    const driven = addRun(h, "r2");
    drive(driven);
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    expect(await containerRequest(h.o.socketPath, { op: "status", runId: "r1" })).toEqual({ ok: true, state: "absent" });
    expect(await containerRequest(h.o.socketPath, { op: "status", runId: "r2" })).toEqual({ ok: true, state: "running" });
    expect(existsSync(join(h.runDir, "container"))).toBe(false);
    expect(existsSync(join(driven, "container"))).toBe(true);
  });

  it("does not cut a slow start: the receive limit ends only before the line arrives", async () => {
    const h = harness(root, { docker: fakeDocker({ FAKE_DOCKER_DELAY_MS: "300" }), receiveMs: 30 });
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    expect(await containerRequest(h.o.socketPath, { op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    await containerRequest(h.o.socketPath, { op: "stop", runId: "r1" });
  });
});

// ── the exit code of a step comes from Docker (#1466) ──

const STEP = "a".repeat(32);
const until = async (fn: () => boolean) => {
  for (let i = 0; !fn(); i++) {
    if (i > 1000) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const NAME = containerName(INSTALL, "r1");

describe("the requests and the Docker arguments of a step", () => {
  it.each(["exec", "step", "cancel"])("accepts %s with a run id and a 32-hex step id, and nothing else", (op) => {
    expect(ContainerRequestSchema.safeParse({ op, runId: "r1", stepId: STEP }).success).toBe(true);
    for (const bad of [
      { stepId: "A".repeat(32) },
      { stepId: "a".repeat(31) },
      { stepId: "a".repeat(33) },
      { stepId: "../x" },
      { stepId: undefined },
      { extra: 1 },
    ]) expect(ContainerRequestSchema.safeParse({ op, runId: "r1", stepId: STEP, ...bad }).success, JSON.stringify(bad)).toBe(false);
  });

  it("answers with a step state that is running, or finished with a code from 0 to 255", () => {
    expect(ContainerResponseSchema.safeParse({ ok: true, step: { state: "running" } }).success).toBe(true);
    expect(ContainerResponseSchema.safeParse({ ok: true, step: { state: "finished", code: 3 } }).success).toBe(true);
    expect(ContainerResponseSchema.safeParse({ ok: true, step: { state: "finished", code: 256 } }).success).toBe(false);
    expect(ContainerResponseSchema.safeParse({ ok: true, step: { state: "finished" } }).success).toBe(false);
  });

  it("builds the exec lists, with no option that the exec list never has", () => {
    const want = (mode: string) => ["exec", "--user", "501:20", NAME, "node", RUNNER_IN_CONTAINER, mode, STEP];
    expect(stepExecArgs(NAME, STEP, 501, 20)).toEqual(want("step"));
    expect(stepCancelArgs(NAME, STEP, 501, 20)).toEqual(want("cancel"));
    for (const a of [stepExecArgs(NAME, STEP, 501, 20), stepCancelArgs(NAME, STEP, 501, 20)]) {
      for (const bad of ["-d", "--detach", "-e", "--env", "--env-file", "-w", "--workdir", "-t", "--privileged", "-v", "--volume", "--network", "--cap-add"]) expect(a).not.toContain(bad);
    }
  });

  it("refuses root, a bad container reference and a bad step id", () => {
    for (const make of [stepExecArgs, stepCancelArgs]) {
      expect(() => make(NAME, STEP, 0, 20)).toThrow(ContainerRefusal);
      for (const ref of ["../x", "--privileged", "-x", "a b", ""]) expect(() => make(ref, STEP, 501, 20), ref).toThrow(ContainerRefusal);
      expect(make("a".repeat(64), STEP, 501, 20)).toContain("a".repeat(64)); // a full id is a valid reference
      for (const id of ["../x", "A".repeat(32), "a".repeat(31), `${STEP} -e X=1`]) expect(() => make(NAME, id, 501, 20)).toThrow(ContainerRefusal);
    }
    expect(credentialsArgs(NAME, 501, 20)).toContain("credentials"); // the other exec list still passes the check
  });

  it("asks inspect for the exit code and the out-of-memory flag", () => {
    const format = detailArgs(NAME)[2] ?? "";
    expect(format).toContain(".State.ExitCode");
    expect(format).toContain(".State.OOMKilled");
  });
});

describe("a step through the socket and a docker script", () => {
  const ask = (h: { o: { socketPath: string } }, req: object) => containerRequest(h.o.socketPath, req as never);
  /** A service whose `exec … step` is held until the test makes the release file. */
  async function held(env: NodeJS.ProcessEnv = {}) {
    const release = join(root, `release${folders++}`);
    const docker = fakeDocker({ FAKE_DOCKER_HOLD: release, ...env });
    const h = harness(root, { docker });
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    expect(await ask(h, { op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    return { h, docker, release };
  }
  const box = (docker: { dir: string }, change: object) => {
    const file = join(docker.dir, "state.json");
    const state = JSON.parse(readFileSync(file, "utf8"));
    Object.assign(state.boxes[NAME], change);
    writeFileSync(`${file}.t`, JSON.stringify(state)); // atomic: a held exec of the fake reads the file all the time
    renameSync(`${file}.t`, file);
  };

  it("runs the step apart from the queue and keeps Docker's code where the container cannot write", async () => {
    const { h, release } = await held({ FAKE_DOCKER_EXEC_CODE: "3" });
    expect(await ask(h, { op: "exec", runId: "r1", stepId: STEP })).toEqual({ ok: true });
    expect(await ask(h, { op: "step", runId: "r1", stepId: STEP })).toEqual({ ok: true, step: { state: "running" } });
    // the step is still held: `status` answers
    expect(await ask(h, { op: "status", runId: "r1" })).toEqual({ ok: true, state: "running" });
    writeFileSync(release, "");
    await h.waitFor("step-finished");
    expect(await ask(h, { op: "step", runId: "r1", stepId: STEP })).toEqual({ ok: true, step: { state: "finished", code: 3 } });
    const file = join(h.data, "containers", "steps", "r1", `${STEP}.json`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(h.data, "containers", "steps", "r1")).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ v: 1, state: "finished", code: 3 });
  });

  it("cancel makes the running exec end (143)", async () => {
    const { h, docker } = await held();
    await ask(h, { op: "exec", runId: "r1", stepId: STEP });
    expect(await ask(h, { op: "cancel", runId: "r1", stepId: STEP })).toEqual({ ok: true });
    await h.waitFor("step-finished");
    expect(await ask(h, { op: "step", runId: "r1", stepId: STEP })).toEqual({ ok: true, step: { state: "finished", code: 143 } });
    expect(readFileSync(join(docker.dir, "log"), "utf8")).toContain(`"cancel","${STEP}"`);
    expect(await ask(h, { op: "cancel", runId: "r1", stepId: "b".repeat(32) })).toEqual({ ok: true }); // a step that is not live: nothing to do
  });

  it("reports the container's own state from docker inspect: exited, out of memory, gone", async () => {
    const { h, docker } = await held();
    box(docker, { status: "exited", exitCode: 137, oomKilled: true });
    expect(await ask(h, { op: "status", runId: "r1" })).toEqual({ ok: true, state: "exited", exitCode: 137, oomKilled: true });
    box(docker, { status: "exited", exitCode: 2, oomKilled: false });
    expect(await ask(h, { op: "status", runId: "r1" })).toEqual({ ok: true, state: "exited", exitCode: 2 });
    expect(await ask(h, { op: "stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
    expect(await ask(h, { op: "status", runId: "r1" })).toEqual({ ok: true, state: "absent" });
  });

  it("stop ends a running exec and removes the records of the run", async () => {
    const { h } = await held();
    await ask(h, { op: "exec", runId: "r1", stepId: STEP });
    expect(existsSync(join(h.data, "containers", "steps", "r1"))).toBe(true);
    expect(await ask(h, { op: "stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
    expect(existsSync(join(h.data, "containers", "steps", "r1"))).toBe(false);
    await Promise.allSettled([...h.st.inflight]);
    expect(existsSync(join(h.data, "containers", "steps", "r1"))).toBe(false); // the exec that ended did not write its record again
    expect((await ask(h, { op: "step", runId: "r1", stepId: STEP })).ok).toBe(false);
  });

  it("keeps the record when a sweep removes the stopped container of an active run, and removes it for a run that is not active", async () => {
    const { h, docker } = await held();
    drive(h.runDir);
    await ask(h, { op: "exec", runId: "r1", stepId: STEP });
    // the container stops under the running exec: it ends by itself, and Docker's code is stored
    await until(() => existsSync(join(docker.dir, `state.json.held.${STEP}`)));
    box(docker, { status: "exited", exitCode: 137 });
    await h.waitFor("step-finished");
    // a sweep runs between Docker's end of the step and the follower's next look
    await sweepContainers(h.o, h.st);
    expect(JSON.parse(readFileSync(join(docker.dir, "state.json"), "utf8")).boxes[NAME]).toBeUndefined(); // the stopped container is removed
    expect(await ask(h, { op: "step", runId: "r1", stepId: STEP })).toEqual({ ok: true, step: { state: "finished", code: 137 } }); // the record is not
  });

  it("removes the records with the container of a run that is not active", async () => {
    const { h, docker } = await held();
    await ask(h, { op: "exec", runId: "r1", stepId: STEP });
    expect(existsSync(join(h.data, "containers", "steps", "r1"))).toBe(true);
    // the step ends first (its exec is not the sweep's state: this test's sweep has a state of its own, so a late exec could write again)
    box(docker, { status: "exited", exitCode: 137 });
    await h.waitFor("step-finished");
    await sweepContainers(h.o, h.st); // no driver lock: the run is not active
    expect(JSON.parse(readFileSync(join(docker.dir, "state.json"), "utf8")).boxes[NAME]).toBeUndefined();
    expect(existsSync(join(h.data, "containers", "steps", "r1"))).toBe(false);
  });

  it("refuses an exec without a running container, a second exec of the same step, a bad request (no request text in the log) and an unknown step", async () => {
    const docker = fakeDocker();
    const h = harness(root, { docker });
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    expect((await ask(h, { op: "exec", runId: "r1", stepId: STEP })).ok).toBe(false); // no container
    await ask(h, { op: "start", runId: "r1" });
    expect(await ask(h, { op: "exec", runId: "r1", stepId: STEP })).toEqual({ ok: true });
    expect(await ask(h, { op: "exec", runId: "r1", stepId: STEP })).toEqual({ ok: false, error: "this step was already started" });
    const marker = "secret-marker-text";
    // the client refuses it too; the service itself is asked directly
    expect(await h.req({ op: "exec", runId: "r1", stepId: marker })).toEqual({ ok: false, error: "refused: not a valid request" });
    expect(h.logs.join("\n")).not.toContain(marker);
    expect((await ask(h, { op: "step", runId: "r1", stepId: "c".repeat(32) })).ok).toBe(false);
  });
});

describe("the image of a run through the real chain (#1462)", () => {
  const CURRENT = "example.invalid/scf-run:test";
  const OLD = "example.invalid/old:1";
  const OLD_ID = `sha256:${"b".repeat(64)}`;

  it("answers the image of a start through the client, and a start after a resume uses the stored id", async () => {
    const seed = { next: 1, boxes: {}, images: { [OLD]: { id: OLD_ID } } };
    const h = harness(root, { docker: fakeDocker({}, seed), version: "9.8.7" });
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    expect(await containerRequest(h.o.socketPath, { op: "start", runId: "r1", serverVersion: "9.8.7" })).toEqual({ ok: true, state: "running", image: { ref: CURRENT, id: imageId(CURRENT) } });
    expect(await containerRequest(h.o.socketPath, { op: "stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
    // the engine saved the image of the first start; the configuration has changed since (the service reads the same run.json)
    writeFileSync(join(h.runDir, "run.json"), JSON.stringify({ containerImage: { ref: OLD, id: OLD_ID } }));
    expect(await containerRequest(h.o.socketPath, { op: "start", runId: "r1", serverVersion: "9.8.7" })).toEqual({ ok: true, state: "running", image: { ref: OLD, id: OLD_ID } });
    expect(await containerRequest(h.o.socketPath, { op: "stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
  });
});
