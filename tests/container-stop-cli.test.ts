import { fork, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { freePort } from "./helpers/port.js";

// The whole chain of the container stop: the built CLI (`npm run build` first), a real run, real signals, no Docker.

const CLI = resolve("dist/cli.js");
let home: string;
let child: ChildProcess | undefined;

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const gone = new Promise((r) => child!.once("exit", r));
    child.kill("SIGKILL");
    await gone;
  }
  // a step that a killed server leaves behind: its `sleep` is a process of its own
  // the step runs in the work folder, and writes its pid there
  const pidFile = join(home, "work", "pid");
  if (existsSync(pidFile)) {
    const pid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // it has ended already
    }
  }
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A data folder with one queued run: its step (`step`) waits the first time, and ends at once when it runs again. */
function prepare(step = "wait") {
  home = mkdtempSync(join(tmpdir(), "container-stop-"));
  const work = join(home, "work");
  mkdirSync(work);
  const flow = parseFlow(`name: t\nworkspace: inplace\nsteps:\n  - id: ${step}\n    type: shell\n    run: "if [ -f started ]; then echo again >> resumed; else touch started; exec sh -c 'echo $$ > pid; exec sleep 60'; fi"\n`);
  const job = { runId: "container-stop-1", job: { kind: "run", flow, task: "t", repo: work, vars: {} }, source: "cli", enqueuedAt: new Date().toISOString() };
  writeFileSync(join(home, "queue.json"), JSON.stringify([job]));
  return work;
}

async function serve(env: NodeJS.ProcessEnv) {
  const port = await freePort();
  const c = (child = fork(CLI, ["serve", "--port", String(port), "--repo", home], {
    env: { ...process.env, FACTORY_HOME: home, SCF_HOME: home, FACTORY_NO_SUPERVISE: "1", FACTORY_SUPERVISED: "", FACTORY_NO_OPEN: "1", ...env },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  }));
  let output = "";
  c.stdout!.on("data", (d) => (output += d));
  c.stderr!.on("data", (d) => (output += d));
  const exit = new Promise<number | null>((r) => c.once("exit", r));
  const until = (check: () => void) => vi.waitFor(check, { timeout: 15_000, interval: 25 });
  await until(() => expect(output).toContain("Spaghetti Code Foundry →"));
  return { c, port, exit, until, output: () => output };
}

const queued = () => (JSON.parse(readFileSync(join(home, "queue.json"), "utf8")) as { runId: string; job: { kind: string } }[]).map((q) => `${q.job.kind} ${q.runId}`);

describe("scf serve stops in a container", () => {
  it("saves the resume on SIGTERM, and the next start resumes the run once", async () => {
    const work = prepare();
    const first = await serve({ SCF_CONTAINER: "1" });
    await first.until(() => expect(existsSync(join(work, "pid")), first.output()).toBe(true));
    first.c.kill("SIGTERM");
    first.c.kill("SIGTERM");
    expect(await first.exit, first.output()).toBe(143);
    expect(first.output()).toContain("container: stopping");
    expect(first.output().split("container: runs stopped")).toHaveLength(2);
    expect(queued()).toEqual(["resume container-stop-1"]);

    const second = await serve({ SCF_CONTAINER: "1" });
    await second.until(() => expect(existsSync(join(work, "resumed")), second.output()).toBe(true));
    await second.until(() => expect(queued()).toEqual([]));
    second.c.kill("SIGTERM");
    expect(await second.exit).toBe(143);
    expect(readFileSync(join(work, "resumed"), "utf8")).toBe("again\n");
  });

  it("keeps the resume of a run in a step that must not be cut when the server is killed during the grace time", async () => {
    const work = prepare("push");
    const first = await serve({ SCF_CONTAINER: "1", SCF_STOP_GRACE_SECONDS: "30" });
    await first.until(() => expect(existsSync(join(work, "pid")), first.output()).toBe(true));
    first.c.kill("SIGTERM");
    // the stop waits for the run in `push`; the kill comes before the grace time is over
    await first.until(() => expect(first.output(), first.output()).toContain("container: waits up to 30 s"));
    expect(queued()).toEqual(["resume container-stop-1"]);
    first.c.kill("SIGKILL");
    await first.exit;

    const second = await serve({ SCF_CONTAINER: "1" });
    await second.until(() => expect(existsSync(join(work, "resumed")), second.output()).toBe(true));
    await second.until(() => expect(queued()).toEqual([]));
    second.c.kill("SIGTERM");
    expect(await second.exit).toBe(143);
  });

  it("outside a container saves nothing on SIGTERM, as before", async () => {
    const work = prepare();
    const server = await serve({ SCF_CONTAINER: "" });
    await server.until(() => expect(existsSync(join(work, "pid")), server.output()).toBe(true));
    server.c.kill("SIGTERM");
    expect(await server.exit, server.output()).toBe(143);
    expect(server.output()).not.toContain("container:");
    expect(queued()).toEqual([]);
  });
});
