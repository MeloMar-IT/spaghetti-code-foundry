// The Keychain tool of a Copilot token change outlives its parent (#2039). A driver process (dist/, `npm run build`
// first) starts a change with the fake `security` tool and is killed; the tool lives on, and changes stay busy until it
// has ended. Needs PID 1 (launchd, systemd, tini) to reap the orphaned tool, or the bounded waits time out.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearCopilotTokenAsync, COPILOT_TOKEN_ACCOUNT, COPILOT_TOKEN_SERVICE, CopilotChangeBusy, setCopilotTokenAsync, tryResolveCopilotTokenPending } from "../src/auth/copilot-token.js";
import { copilotBusyPath, copilotTokenPendingPath, copilotToolPath } from "../src/auth/copilot-token-pending.js";
import { pidAlive } from "../src/home-migrate.js";
import { waitUntil } from "./helpers/gate-wait.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

// Built at run time, so this file holds no token-shaped string.
const A = "fake-" + "Aq7".repeat(10);
const B = "fake-" + "Bq7".repeat(10);
const DRIVER = resolve("tests/fixtures/copilot-async-driver.mjs");

let dir: string;
let home: string;
let gate: string;
let kc: FakeKeychain;
let savedHome: string | undefined;
let drivers: Array<{ child: ChildProcess; closed: Promise<NodeJS.Signals | null>; done: () => boolean }>;
let toolPids: number[];

beforeEach(() => {
  savedHome = process.env.FACTORY_HOME;
  dir = mkdtempSync(join(tmpdir(), "copilot-tool-"));
  home = join(dir, "data");
  mkdirSync(home);
  gate = join(dir, "gate");
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
  drivers = [];
  toolPids = [];
});

afterEach(async () => {
  writeFileSync(gate, ""); // every held tool and paused driver goes on
  for (const pid of toolPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone (ESRCH)
    }
  }
  for (const d of drivers) d.child.kill("SIGKILL");
  await Promise.all(drivers.map((d) => d.closed));
  await waitUntil(() => toolPids.every((p) => !pidAlive(p)), "the tools to end", 10_000).catch(() => {});
  kc.remove();
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
});

const stored = () => kc.items()[`${COPILOT_TOKEN_SERVICE}\0${COPILOT_TOKEN_ACCOUNT}`];
const auditFile = () => join(home, "audit.jsonl");
const auditLines = () =>
  (existsSync(auditFile()) ? readFileSync(auditFile(), "utf8") : "")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, string>);
const gone = (path: string) => !existsSync(path);
const everyFile = () =>
  readdirSync(home, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => readFileSync(join(e.parentPath, e.name), "utf8"))
    .join("\n");
const pidOf = (path: string) => Number.parseInt(readFileSync(path, "utf8"), 10);
const toolPid = () => (JSON.parse(readFileSync(copilotToolPath(), "utf8")) as { pid: number }).pid;

/** Starts the driver of the built code on the fake `security` tool, with the add of the fake held at `gate`. */
function startDriver(extra: Record<string, string>) {
  const env: NodeJS.ProcessEnv = { ...process.env, SCF_HOME: home, SCF_DRIVER_BACKEND: "keychain", SCF_DRIVER_VALUE: A, ...extra };
  delete env.FACTORY_HOME;
  const child = spawn(process.execPath, [DRIVER], { env, stdio: "ignore" });
  let finished = false;
  const closed = new Promise<NodeJS.Signals | null>((done) => {
    child.on("close", (_code, signal) => {
      finished = true;
      done(signal);
    });
    child.on("error", () => {
      finished = true;
      done(null);
    });
  });
  const d = { child, closed, done: () => finished };
  drivers.push(d);
  return d;
}

describe("a Keychain tool that outlives the killed server", () => {
  it("keeps the change busy until the tool has ended, then settles it with one failed line", async () => {
    const d = startDriver({ FAKE_KEYCHAIN_HOLD_ADD: gate });
    await waitUntil(() => existsSync(`${gate}.started`) || d.done(), "the held tool");
    expect(existsSync(`${gate}.started`)).toBe(true);
    const pid = toolPid();
    toolPids.push(pid);
    expect(pid).toBe(pidOf(`${gate}.started`));
    expect(pidAlive(pid)).toBe(true);

    d.child.kill("SIGKILL");
    expect(await d.closed).toBe("SIGKILL");
    expect(pidAlive(pid)).toBe(true); // the tool lives on
    expect(tryResolveCopilotTokenPending().outcome).toBe("busy");
    await expect(setCopilotTokenAsync(B)).rejects.toBeInstanceOf(CopilotChangeBusy);
    expect(JSON.parse(readFileSync(copilotTokenPendingPath(), "utf8")).version).toBe(3);
    expect(auditLines()).toEqual([]);

    writeFileSync(gate, "");
    await waitUntil(() => !pidAlive(pid), "the tool to end", 15_000);
    expect(stored()).toBe(A); // the orphaned tool did write
    expect(tryResolveCopilotTokenPending().outcome).toBe("written");
    expect(auditLines().map((l) => [l.action, l.result])).toEqual([["copilot-token-set", "failed"]]);
    expect(gone(copilotTokenPendingPath()) && gone(copilotBusyPath()) && gone(copilotToolPath())).toBe(true);
    expect(tryResolveCopilotTokenPending().outcome).toBe("done");

    await setCopilotTokenAsync(B);
    expect(stored()).toBe(B);
    expect(auditLines().map((l) => l.result)).toEqual(["failed", "ok"]);
    expect(everyFile()).not.toContain(A);
    expect(everyFile()).not.toContain(B);
  });

  /** The parent dies after it spawned the shell and before the record is written: the tool must never run. */
  async function diesBeforeRecord(op: "set" | "clear"): Promise<void> {
    const d = startDriver({ SCF_DRIVER_PAUSE_BEFORE_RECORD: gate, SCF_DRIVER_OP: op });
    await waitUntil(() => existsSync(`${gate}.paused`) || d.done(), "the driver to pause");
    expect(existsSync(`${gate}.paused`)).toBe(true);
    const shell = pidOf(`${gate}.paused`);
    toolPids.push(shell);
    d.child.kill("SIGKILL");
    expect(await d.closed).toBe("SIGKILL");
    await waitUntil(() => !pidAlive(shell), "the shell to end without running the tool", 15_000);
    expect(kc.calls()).toEqual([]); // the tool never ran
    expect(gone(copilotToolPath())).toBe(true);
    expect(existsSync(copilotTokenPendingPath())).toBe(true);
  }

  it("never runs an add when the parent dies before the record is written; recovery then settles it", async () => {
    await diesBeforeRecord("set");
    expect(stored()).toBeUndefined();
    expect(tryResolveCopilotTokenPending().outcome).toBe("written");
    expect(auditLines().map((l) => l.result)).toEqual(["failed"]);
    await setCopilotTokenAsync(B);
    expect(stored()).toBe(B);
  });

  it("never runs a delete when the parent dies before the record is written; recovery then settles it", async () => {
    writeFileSync(kc.file, JSON.stringify({ [`${COPILOT_TOKEN_SERVICE}\0${COPILOT_TOKEN_ACCOUNT}`]: A }));
    await diesBeforeRecord("clear");
    expect(stored()).toBe(A); // the item is still there
    expect(tryResolveCopilotTokenPending().outcome).toBe("written");
    expect(await clearCopilotTokenAsync()).toBe(true);
    expect(stored()).toBeUndefined();
    expect(auditLines().map((l) => l.result)).toEqual(["failed", "ok"]);
  });
});
