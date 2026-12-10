import { fork, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { freePort } from "./helpers/port.js";
import { folderSnapshot } from "./helpers/snapshot.js";

// The built CLI, forked with FACTORY_WARM_UP=1 (`npm run build` first).

const CLI = resolve("dist/cli.js");
let home: string;
let child: ChildProcess | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "warm-up-cli-"));
});
afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const gone = new Promise((r) => child!.once("exit", r));
    child.kill("SIGKILL");
    await gone;
  }
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function warm(env: NodeJS.ProcessEnv) {
  const port = await freePort();
  const c = (child = fork(CLI, ["serve", "--port", String(port), "--repo", home], {
    env: { ...process.env, FACTORY_WARM_UP: "1", ...env },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  }));
  let output = "";
  c.stdout!.on("data", (d) => (output += d));
  c.stderr!.on("data", (d) => (output += d));
  const messages: Array<{ type: string }> = [];
  c.on("message", (m) => void messages.push(m as { type: string }));
  // not "close": it does not come after the parent disconnects the channel
  const exit = new Promise<number | null>((r) => c.once("exit", r));
  const ready = () =>
    vi.waitFor(() => expect(messages.at(-1)?.type, output).toBe("ready"), { timeout: 20_000, interval: 20 });
  return { c, port, messages, exit, ready, output: () => output };
}

describe("scf serve in warm-up", () => {
  it("writes nothing and exits 0 when the channel closes before go", async () => {
    const before = folderSnapshot(home);
    const w = await warm({ FACTORY_HOME: home });
    await w.ready();
    expect((await fetch(`http://127.0.0.1:${w.port}/api/ready`)).status).toBe(200);
    // the liveness check answers too, also to a (fake) service token: warm-up looks at no token, as that would write
    const live = await fetch(`http://127.0.0.1:${w.port}/api/live`, { headers: { authorization: "Bearer scf_svc_fake" } });
    expect([live.status, await live.text()]).toEqual([200, '{"ok":true}']);
    for(const f of ["heartbeat.json", "restart-guard.json", "self-update.json"]) expect(existsSync(join(home, f))).toBe(false);
    w.c.disconnect();
    expect(await w.exit).toBe(0);
    expect(folderSnapshot(home)).toEqual(before);
  });

  it("works on the new port after go", async () => {
    const w = await warm({ FACTORY_HOME: home });
    await w.ready();
    const port = await freePort();
    w.c.send({ type: "go", port });
    await vi.waitFor(() => expect(existsSync(join(home, "heartbeat.json")), w.output()).toBe(true), { timeout: 20_000, interval: 20 });
    expect((await fetch(`http://127.0.0.1:${port}/api/ready`)).status).toBe(200);
    await expect(fetch(`http://127.0.0.1:${w.port}/api/ready`)).rejects.toThrow();
    expect(w.output()).toContain(`:${port}`);
  });

  it("refuses a data folder that still has to move, and changes nothing", async () => {
    mkdirSync(join(home, ".claude-factory"));
    writeFileSync(join(home, ".claude-factory", "config.yaml"), "");
    const before = folderSnapshot(home);
    const env: NodeJS.ProcessEnv = { HOME: home, FACTORY_HOME: "", SCF_HOME: "" };
    const w = await warm(env);
    expect(await w.exit).not.toBe(0);
    await vi.waitFor(() => expect(w.output()).toContain("Start the server normally"));
    expect(folderSnapshot(home)).toEqual(before);
  });
});
