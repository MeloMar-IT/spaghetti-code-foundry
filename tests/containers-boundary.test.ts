// The one real-process boundary of the container service (#1450): the socket, the service and a `docker` that is a Node script.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { containerRequest } from "../src/containers/client.js";
import { dockerExec, startContainerService } from "../src/containers/service.js";
import { harness } from "./containers-helpers.js";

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
function fakeDocker(extra: NodeJS.ProcessEnv = {}) {
  const dir = join(root, `d${folders++}`);
  mkdirSync(dir, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra, FAKE_DOCKER_LOG: join(dir, "log"), FAKE_DOCKER_STATE: join(dir, "state.json") };
  writeFileSync(join(dir, "log"), "");
  return dockerExec(process.execPath, [FAKE_DOCKER], env);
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

  it("does not cut a slow start: the receive limit ends only before the line arrives", async () => {
    const h = harness(root, { docker: fakeDocker({ FAKE_DOCKER_DELAY_MS: "300" }), receiveMs: 30 });
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    expect(await containerRequest(h.o.socketPath, { op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    await containerRequest(h.o.socketPath, { op: "stop", runId: "r1" });
  });
});
