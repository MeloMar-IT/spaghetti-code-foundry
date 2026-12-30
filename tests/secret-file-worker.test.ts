// The secret-file worker (#2040), run from dist/ through tests/fixtures/secret-file-worker-driver.mjs (`npm run build` first).
// The driver's parent (this test process) holds a lock as a stand-in for a slow store, so a worker waits for it at most 2 s:
// no case can hang. Each case owns its driver and folder and cleans them up in `finally`.
// test-budget: each case starts a driver with real worker threads; the timeout cases wait out a worker's 2 s lock wait.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { waitUntil } from "./helpers/gate-wait.js";

const DRIVER = fileURLToPath(new URL("./fixtures/secret-file-worker-driver.mjs", import.meta.url));
const hex = () => randomBytes(32).toString("hex");

interface Failure {
  name: string;
  code?: string;
  kind?: string;
  leaks: boolean;
}
interface BasicOut {
  mode: string;
  found: boolean;
  has: boolean;
  removed: boolean;
  foundAfter: unknown;
  removedAgain: boolean;
  keyFound: boolean;
  wrongKey: { error: Failure };
  noKey: { error: Failure };
  notJson: { error: Failure };
  lockGone: boolean;
}
interface ResponsiveOut {
  pending: boolean;
  timers: number;
  immediates: number;
  matched: boolean;
  lockGone: boolean;
}
interface FifoOut {
  refused: Failure;
  lockGone: boolean;
  recovered: boolean;
}
interface TimeoutOut {
  first: Failure;
  busy: Failure;
  startsWhileStuck: number;
  heldByOther: boolean;
  presentAfter: boolean;
  recovered: boolean;
  lockGone: boolean;
}
interface QueueOut {
  startsWhileStuck: number;
  startsAtA: number;
  startsAfter: number;
  a: boolean;
  b: boolean;
  lockGone: boolean;
}

interface Case {
  dir: string;
  gate: string;
  env: NodeJS.ProcessEnv;
  value: string;
  key: string;
  otherKey: string;
  child?: ChildProcess;
  exited?: Promise<void>;
}

function makeCase(): Case {
  const dir = mkdtempSync(join(tmpdir(), "secret-worker-"));
  const home = join(dir, "data");
  mkdirSync(home);
  const keys = join(dir, "keys");
  mkdirSync(keys);
  const key = hex();
  const otherKey = hex();
  writeFileSync(join(keys, "key"), key + "\n", { mode: 0o600 });
  writeFileSync(join(keys, "other"), otherKey + "\n", { mode: 0o600 });
  const value = `example-value-${randomBytes(6).toString("hex")}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "test",
    FACTORY_HOME: home,
    SCF_CREDENTIAL_KEY_FILE: join(keys, "key"),
    SCF_DRIVER_OTHER_KEY_FILE: join(keys, "other"),
    SCF_DRIVER_VALUE: value,
    SCF_DRIVER_KEYITEM: hex(),
    SCF_DRIVER_GATE: join(dir, "gate"),
  };
  delete env.SCF_HOME;
  return { dir, gate: join(dir, "gate"), env, value, key, otherKey };
}

interface Finished {
  code: number | null;
  stdout: string;
  stderr: string;
  json: unknown;
  closedAt: number;
}

/** Starts the driver; the promise ends when it ends. A kill timer ends one that hangs. */
function drive(c: Case, op: string): Promise<Finished> {
  const child = spawn(process.execPath, [DRIVER], { env: { ...c.env, SCF_DRIVER_OP: op }, stdio: ["ignore", "pipe", "pipe"] });
  c.child = child;
  c.exited = new Promise<void>((done) => child.once("close", () => done()));
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
  child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
  return new Promise((done, fail) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
    child.on("error", fail);
    child.on("close", (code) => {
      clearTimeout(timer);
      const closedAt = Date.now();
      let json: unknown = {};
      try {
        json = JSON.parse(stdout.trim().split("\n").pop() ?? "");
      } catch {
        // the failing assertion shows stderr
      }
      done({ code, stdout, stderr, json, closedAt });
    });
  });
}

/** Ends the driver if it still runs, waits for its exit, and removes the folder. Runs in `finally` of each case. */
async function finish(c: Case): Promise<void> {
  try {
    if (c.child && c.child.exitCode === null && c.child.signalCode === null) {
      c.child.kill("SIGKILL");
      await c.exited;
    }
  } finally {
    rmSync(c.dir, { recursive: true, force: true });
  }
}

const gateFile = (c: Case, name: string) => `${c.gate}.${name}`;

describe("secret file worker (dist)", () => {
  it("does a round trip and passes errors back as the dist classes", async () => {
    const c = makeCase();
    try {
      const r = await drive(c, "basic");
      expect(r.code, r.stderr).toBe(0);
      const j = r.json as BasicOut;
      expect(j.mode).toBe("worker");
      expect(j.found).toBe(true);
      expect(j.has).toBe(true);
      expect(j.removed).toBe(true);
      expect(j.foundAfter).toBeUndefined();
      expect(j.removedAgain).toBe(false);
      expect(j.keyFound).toBe(true);
      expect(j.wrongKey.error).toMatchObject({ name: "KeyError", code: "wrong-key", leaks: false });
      expect(j.noKey.error).toMatchObject({ name: "KeyError", code: "no-key", leaks: false });
      expect(j.notJson.error).toMatchObject({ name: "StoreError", kind: "not-json", leaks: false });
      expect(j.lockGone).toBe(true);
      for (const secret of [c.value, c.key, c.otherKey, c.env.SCF_DRIVER_KEYITEM as string]) {
        expect(r.stdout + r.stderr).not.toContain(secret);
      }
    } finally {
      await finish(c);
    }
  });

  it("keeps the main thread free while a worker waits for the lock", async () => {
    const c = makeCase();
    try {
      const r = await drive(c, "responsive-find");
      expect(r.code, r.stderr).toBe(0);
      const j = r.json as ResponsiveOut;
      expect(j.pending).toBe(true);
      expect(j.timers).toBeGreaterThanOrEqual(1);
      expect(j.immediates).toBeGreaterThanOrEqual(1);
      expect(j.matched).toBe(true);
      expect(j.lockGone).toBe(true);
    } finally {
      await finish(c);
    }
  });

  it("refuses a vault that is a FIFO at once, frees the lock, and the next call works", async () => {
    const c = makeCase();
    try {
      const r = await drive(c, "fifo-recover");
      expect(r.code, r.stderr).toBe(0);
      const j = r.json as FifoOut;
      expect(j.refused).toMatchObject({ name: "StoreError", kind: "unreadable", leaks: false });
      expect(j.lockGone).toBe(true);
      expect(j.recovered).toBe(true);
    } finally {
      await finish(c);
    }
  });

  it.each([
    { op: "timeout-add", name: "KeyWriteUnconfirmed" },
    { op: "timeout-remove", name: "KeyRemoveUnconfirmed" },
  ])("$op: the limit ends the call as $name and the next call works", async ({ op, name }) => {
    const c = makeCase();
    try {
      const r = await drive(c, op);
      expect(r.code, r.stderr).toBe(0);
      const j = r.json as TimeoutOut;
      expect(j.first).toMatchObject({ name, code: "failed", leaks: false });
      expect(j.busy).toMatchObject({ name: "KeyError", code: "failed" }); // queued, nothing ran: not "unconfirmed"
      expect(j.startsWhileStuck).toBe(1);
      expect(j.heldByOther).toBe(true); // the stuck worker removed nothing of ours or the holder's
      // a removal that timed out leaves the item; an add that timed out writes nothing
      expect(j.presentAfter).toBe(op === "timeout-remove");
      expect(j.recovered).toBe(true);
      expect(j.lockGone).toBe(true);
      expect(r.stdout + r.stderr).not.toContain(c.value);
    } finally {
      await finish(c);
    }
  });

  it("starts the second operation only after the first worker has answered and gone", async () => {
    const c = makeCase();
    try {
      const r = await drive(c, "queue-order");
      expect(r.code, r.stderr).toBe(0);
      const j = r.json as QueueOut;
      expect(j.startsWhileStuck).toBe(1); // B is queued and has no worker of its own
      expect(j.startsAtA).toBe(1); // B has not started when A answers
      expect(j.startsAfter).toBe(2);
      expect(j).toMatchObject({ a: true, b: true, lockGone: true });
    } finally {
      await finish(c);
    }
  });

  it("does not keep the process alive for a worker that is still running after a timeout", async () => {
    const c = makeCase();
    try {
      const run = drive(c, "exit-after-timeout");
      let seenAt: number | undefined;
      await waitUntil(() => {
        if (seenAt === undefined && existsSync(gateFile(c, "rejected"))) seenAt = Date.now();
        return seenAt !== undefined;
      }, "the call to be rejected");
      const r = await run;
      expect(r.code, r.stderr).toBe(0);
      expect((r.json as { error: Failure }).error).toMatchObject({ name: "KeyError", code: "failed" });
      // the worker waits about 2 s for the lock; the process must end at once after the rejection, not after that wait
      expect(r.closedAt - (seenAt ?? 0)).toBeLessThan(1000);
    } finally {
      await finish(c);
    }
  });
});
