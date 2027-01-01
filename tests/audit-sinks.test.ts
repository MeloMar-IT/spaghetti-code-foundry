// The delivery of audit.jsonl to audit sinks (#1713). One case runs dist/cli.js (`npm run build` first): a line of another process.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditSinkProblems, auditSinkStats, disposeAuditSinks, readAuditSink, startAuditDelivery, supplyAuditSink, type AuditSink } from "../src/audit-sinks/contract.js";
import { cursorPath } from "../src/audit-sinks/cursor.js";
import type { AuditSinkLimits } from "../src/audit-sinks/delivery.js";
import { auditPath, prepareAuditBatchLocked, purgeAudit, writeAudit, type AuditEvent } from "../src/auth/audit.js";
import { withAuthLock } from "../src/auth/store.js";
import { TEST_PASSWORD } from "./helpers/session.js";

// switches that make one append, or the save of a place, fail (the rest of the store stays real)
const hook = vi.hoisted(() => ({ failOn: undefined as ((line: string) => boolean) | undefined, failSave: false }));
vi.mock("../src/auth/store.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/auth/store.js")>();
  return {
    ...real,
    openAppendLocked: (path: string) => {
      const file = real.openAppendLocked(path);
      return {
        ...file,
        append(line: string) {
          if (hook.failOn?.(line)) throw new Error("append refused by the test");
          file.append(line);
        },
      };
    },
    writeJsonFile: (path: string, data: unknown) => {
      if (hook.failSave) throw new real.StoreError("cannot-write", path, "cannot be written (ENOSPC)");
      real.writeJsonFile(path, data);
    },
  };
});

const FAST: Partial<AuditSinkLimits> = { retryFirstMs: 5, retryMaxMs: 20, timeoutMs: 50, pollMs: 10 };
/** Nothing but the hook of the writer wakes the delivery. */
const NO_POLL: Partial<AuditSinkLimits> = { ...FAST, pollMs: 3_600_000 };
const LONG = 60_000;

let home: string;
let saved: string | undefined;
let child: ChildProcess | undefined;
const logs: string[] = [];
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "audit-sink-"));
  process.env.FACTORY_HOME = home;
  logs.length = 0;
});
afterEach(() => {
  child?.kill("SIGKILL");
  child = undefined;
  disposeAuditSinks("t");
  hook.failOn = undefined;
  hook.failSave = false;
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

/** A sink that records every call; `behave` gives the answer of call n (1-based), which may be a wrong one. */
function fakeSink(behave: (n: number, signal: AbortSignal) => unknown = () => true) {
  const calls: string[][] = [];
  const signals: AbortSignal[] = [];
  const answers: (readonly "refused"[] | undefined)[] = [];
  const sink: AuditSink = {
    name: "fake",
    send(lines, signal, accepted) {
      calls.push([...lines]);
      signals.push(signal);
      answers.push(accepted);
      return behave(calls.length, signal) as boolean; // a deliberately wrong answer goes through as it is
    },
  };
  return { sink, calls, signals, answers };
}
const never = () => new Promise<boolean>(() => undefined);
function start(sink: AuditSink, limits = FAST, off?: () => boolean): void {
  expect(supplyAuditSink({ owner: "t", plugin: "p.mjs", sink, log: (m) => logs.push(m) })).toBe("ok");
  startAuditDelivery({ limits, ...(off ? { off } : {}) });
}
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 5 });
const sent = (n: number) => until(() => expect(auditSinkStats()[0]!.sent).toBe(n));

const by = randomUUID();
const ev = (target: string): AuditEvent => ({ action: "sign-in", result: "ok", target });
const write = (...targets: string[]) => targets.forEach((t) => writeAudit(by, ev(t)));
/** Lines with an old time, for the clean-up. */
const writeOld = (...targets: string[]) => {
  withAuthLock(() => {
    const log = prepareAuditBatchLocked(by, targets.map(ev), "2020-01-01T00:00:00.000Z");
    log.write();
    log.close();
  });
};
const fileLines = (): string[] => readFileSync(auditPath(), "utf8").split("\n").filter((l) => l !== "");
const targets = (lines: string[]) => lines.map((l) => (JSON.parse(l) as { target: string }).target);

describe("readAuditSink", () => {
  it("refuses a bad shape with fixed words", () => {
    expect(readAuditSink(undefined)).toEqual({ problem: "the sink must be an object" });
    expect(readAuditSink({ send: () => true })).toEqual({ problem: "the sink needs a name" });
    expect(readAuditSink({ name: "Bad Name", send: () => true })).toMatchObject({ problem: expect.stringContaining("lower-case") });
    expect(readAuditSink({ name: "ok" })).toEqual({ problem: "send() is missing" });
    expect(readAuditSink({ name: "ok", send: 1 })).toEqual({ problem: "send must be a function" });
  });
  it("reports a getter that throws", () => {
    const sink = {
      get name(): string {
        throw new Error("boom");
      },
      send: () => true,
    };
    expect(readAuditSink(sink)).toEqual({ problem: "the sink could not be read" });
  });
});

describe("delivery", () => {
  it("sends each line, also one from before the first start, equal to the file and in its order, soon after the write", async () => {
    write("before the first start");
    const f = fakeSink();
    start(f.sink, NO_POLL);
    write("a1", "a2");
    withAuthLock(() => {
      const log = prepareAuditBatchLocked(by, [ev("b1"), ev("b2")]);
      log.write();
      log.close();
    });
    expect(f.calls).toHaveLength(0); // the writer never calls the sink
    await sent(5);
    expect(f.calls.flat()).toEqual(fileLines());
  });
  it("sends batches of a limited size, and multibyte text whole", async () => {
    const f = fakeSink();
    start(f.sink, { ...FAST, batchLines: 100, batchBytes: 1000 });
    const names = Array.from({ length: 120 }, (_, i) => `é€${i}`);
    writeOld(...names);
    await sent(120);
    expect(targets(f.calls.flat())).toEqual(names);
    expect(Math.max(...f.calls.map((c) => Buffer.byteLength(c.join("\n"))))).toBeLessThanOrEqual(1000);
  });
  it("never makes the writer throw, wait or log, also when the sink throws", async () => {
    const f = fakeSink(() => {
      throw new Error("secret-xyz");
    });
    start(f.sink);
    expect(() => write("a1")).not.toThrow();
    expect(f.calls).toHaveLength(0);
    expect(logs).toEqual([]);
    await until(() => expect(auditSinkProblems()[0]?.reason).toContain("send() failed"));
    expect(JSON.stringify([logs, auditSinkProblems()])).not.toContain("secret-xyz");
  });
  it("sends no line that is not valid or whose append failed, and the others in order", async () => {
    const f = fakeSink();
    start(f.sink);
    expect(() => write("")).toThrow();
    hook.failOn = (line) => line.includes('"bad"');
    expect(() => writeOld("t1", "bad", "t3")).toThrow();
    await sent(2);
    expect(targets(f.calls.flat())).toEqual(["t1", "t3"]);
  });
  it("steps over a cut-off line, and drops and counts one that is too long", async () => {
    const f = fakeSink();
    start(f.sink, { ...FAST, batchBytes: 500 });
    appendFileSync(auditPath(), `{"cut":"o\n${JSON.stringify({ long: "x".repeat(1700) })}\n`);
    write("after");
    await sent(1);
    expect(targets(f.calls.flat())).toEqual(["after"]);
    expect(auditSinkStats()[0]!.dropped).toBe(1);
    expect(auditSinkProblems()).toEqual([{ plugin: "p.mjs", reason: 'audit sink "fake": 1 audit line(s) were dropped before they could be delivered' }]);
  });
  it("waits for the end of a line that is still being written", async () => {
    const f = fakeSink();
    start(f.sink);
    write("a1");
    await sent(1);
    appendFileSync(auditPath(), '{"half":');
    await new Promise((r) => setImmediate(r));
    appendFileSync(auditPath(), "1}\n");
    await sent(2);
    expect(f.calls.flat()[1]).toBe('{"half":1}');
  });
});

describe("a sink that fails", () => {
  it("gets the same batch again until it accepts it, and the problem goes away then", async () => {
    let up = false;
    const f = fakeSink(() => up);
    start(f.sink);
    writeOld("a1", "a2");
    await until(() => expect(auditSinkProblems()[0]?.reason).toMatch(/not delivered \(\d+ failed tries in a row\): the sink did not accept the lines/));
    expect(logs.filter((l) => l.includes("are not delivered"))).toHaveLength(1);
    up = true;
    await sent(2);
    expect(f.calls.every((c) => targets(c).join() === "a1,a2")).toBe(true);
    await until(() => expect(auditSinkProblems()).toEqual([]));
    expect(logs.at(-1)).toContain("delivered again");
  });
  it("shows a refusal at once, keeps it after a plain failure, keeps the batch and clears it after a send works", async () => {
    let open: (answer: boolean) => void = () => undefined;
    let up = false;
    // call 1 is refused; call 2 waits for the test, so the problem is read before anything else happens
    const f = fakeSink((n) => (n === 1 ? "refused" : n === 2 ? new Promise<boolean>((resolve) => (open = resolve)) : up));
    start(f.sink, { ...FAST, timeoutMs: LONG });
    writeOld("a1", "a2");
    await until(() => expect(f.calls).toHaveLength(2));
    expect(auditSinkProblems()[0]?.reason).toContain("the receiver refuses them");
    expect(auditSinkProblems()[0]!.reason).toContain("check the address and the token");
    expect(logs.filter((l) => l.includes("refuses them"))).toHaveLength(1);
    expect(auditSinkStats()[0]!.sent).toBe(0);
    // plain failures after the refusal leave the problem in place
    open(false);
    await until(() => expect(f.calls.length).toBeGreaterThanOrEqual(4));
    expect(auditSinkProblems()[0]?.reason).toContain("the receiver refuses them");
    up = true;
    await sent(2);
    await until(() => expect(auditSinkProblems()).toEqual([]));
    expect(f.calls.every((c) => targets(c).join() === "a1,a2")).toBe(true);
    expect(logs.at(-1)).toContain("delivered again");
  });
  it("hands every send the answers it accepts, frozen", async () => {
    const f = fakeSink();
    start(f.sink);
    write("a1");
    await sent(1);
    expect(f.answers[0]).toEqual(["refused"]);
    expect(Object.isFrozen(f.answers[0])).toBe(true);
  });
  it("logs each kind once per outage when the answers switch between refused and failed", async () => {
    const f = fakeSink((n) => (n > 8 ? true : n % 2 === 0 ? "refused" : false));
    start(f.sink);
    write("a1");
    await sent(1);
    expect(logs.filter((l) => l.includes("refuses them"))).toHaveLength(1);
    expect(logs.filter((l) => l.includes("did not accept the lines"))).toHaveLength(1);
    expect(logs.at(-1)).toContain("delivered again");
    expect(auditSinkProblems()).toEqual([]);
  });
  it("is stopped at the deadline and asked again", async () => {
    const f = fakeSink((n, signal) => (n === 1 ? new Promise((_r, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true })) : true));
    start(f.sink);
    write("a1");
    await sent(1);
    expect(f.signals[0]!.aborted).toBe(true);
    expect(targets(f.calls.flat())).toEqual(["a1", "a1"]);
  });
  it("never has two sends at once, also when it ignores the abort", async () => {
    const f = fakeSink(never);
    start(f.sink);
    write("a1");
    await until(() => expect(auditSinkProblems()[0]?.reason).toContain("still running after its deadline"));
    expect(f.calls).toHaveLength(1);
  });
  it("is told apart from one that gives a wrong answer", async () => {
    start(fakeSink(() => "yes").sink);
    write("a1");
    await until(() => expect(auditSinkProblems()[0]?.reason).toContain("an answer that is not valid"));
    expect(auditSinkStats()[0]!.sent).toBe(0);
  });
});

describe("the saved place", () => {
  it("goes on after a stop with a send in flight: no line is lost, delivered ones are not sent again", async () => {
    const first = fakeSink((n) => (n === 1 ? true : never()));
    start(first.sink, { ...FAST, timeoutMs: LONG });
    write("a1");
    await sent(1);
    write("a2");
    await until(() => expect(first.calls).toHaveLength(2));
    const place = readFileSync(cursorPath("fake"), "utf8");
    disposeAuditSinks("t");
    expect(first.signals[1]!.aborted).toBe(true);
    expect(readFileSync(cursorPath("fake"), "utf8")).toBe(place); // a stop saves nothing: a crash leaves the same file
    write("while stopped");
    const second = fakeSink();
    start(second.sink);
    await sent(2);
    expect(targets(second.calls.flat())).toEqual(["a2", "while stopped"]);
  });
  it("holds no text of a line", async () => {
    start(fakeSink().sink);
    write("very-private");
    await sent(1);
    expect(readFileSync(cursorPath("fake"), "utf8")).not.toContain("very-private");
  });
  it("is saved again later when the disk was full, and says so meanwhile", async () => {
    const f = fakeSink();
    start(f.sink);
    hook.failSave = true;
    write("a1");
    await sent(1);
    await until(() => expect(auditSinkProblems()[0]?.reason).toContain("cannot be saved"));
    hook.failSave = false;
    await until(() => expect(auditSinkProblems()).toEqual([]));
    disposeAuditSinks("t");
    write("a2");
    const second = fakeSink();
    start(second.sink);
    await sent(1);
    expect(targets(second.calls.flat())).toEqual(["a2"]);
  });
  it("that could never be saved sends the waiting lines after a restart", async () => {
    write("before the sink");
    hook.failSave = true;
    const first = fakeSink(never);
    start(first.sink, { ...FAST, timeoutMs: LONG });
    write("a1", "a2");
    await until(() => expect(first.calls).toHaveLength(1));
    expect(existsSync(cursorPath("fake"))).toBe(false);
    disposeAuditSinks("t"); // as a crash: nothing was ever saved
    hook.failSave = false;
    write("while stopped");
    const second = fakeSink();
    start(second.sink);
    await sent(4);
    expect(targets(second.calls.flat())).toEqual(["before the sink", "a1", "a2", "while stopped"]);
    expect(logs.filter((l) => l.includes("from its first line"))).toEqual([]);
  });
  it("that is damaged, or belongs to another log, sends the log from its first line", async () => {
    write("a1", "a2");
    writeFileSync(cursorPath("fake"), "{ nope");
    const f = fakeSink();
    start(f.sink);
    await sent(2);
    disposeAuditSinks("t");
    rmSync(auditPath());
    write("another log", "with more", "lines in it");
    const second = fakeSink();
    start(second.sink);
    await sent(3);
    expect(targets(second.calls.flat())).toEqual(["another log", "with more", "lines in it"]);
    expect(logs.filter((l) => l.includes("sent again from its first line"))).toHaveLength(2);
  });
});

describe("the clean-up of old lines", () => {
  it("moves the place along: nothing twice, and unsent lines that were removed are counted, also after a restart", async () => {
    let up = true;
    const f = fakeSink(() => up);
    start(f.sink);
    writeOld("old, sent");
    write("new, sent");
    await sent(2);
    up = false;
    writeOld("old, unsent 1", "old, unsent 2");
    write("new, unsent");
    await until(() => expect(f.calls.length).toBeGreaterThan(2));
    expect(purgeAudit(30)).toBe(3);
    expect(auditSinkStats()[0]!.dropped).toBe(2);
    await until(() => expect(logs.join("\n")).toContain("2 audit line(s) were removed by the clean-up"));
    disposeAuditSinks("t"); // the place saved under the lock is the one that counts now
    const second = fakeSink();
    start(second.sink);
    await sent(1);
    expect(targets(second.calls.flat())).toEqual(["new, unsent"]);
    expect(auditSinkStats()[0]!.dropped).toBe(2);
    expect(auditSinkProblems()[0]?.reason).toContain("2 audit line(s) were dropped");
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 24 * 60 * 60 * 1000);
    try {
      expect(auditSinkProblems()).toEqual([]); // health is not bad for ever; the total stays
    } finally {
      now.mockRestore();
    }
  });
  it("removes nothing when the new place cannot be saved, and the old place still holds", async () => {
    const f = fakeSink();
    start(f.sink);
    writeOld("old");
    await sent(1);
    hook.failSave = true;
    expect(() => purgeAudit(30)).toThrow("cannot be written");
    hook.failSave = false;
    expect(fileLines()).toHaveLength(1);
    write("next");
    await sent(2);
    expect(targets(f.calls.flat())).toEqual(["old", "next"]);
  });
});

describe("start and stop", () => {
  it("reads, sends and writes nothing before the server starts it, or while it is off", async () => {
    const f = fakeSink();
    supplyAuditSink({ owner: "t", plugin: "p.mjs", sink: f.sink, log: (m) => logs.push(m) });
    write("a1");
    let off = true;
    startAuditDelivery({ off: () => off, limits: FAST });
    await new Promise((r) => setImmediate(r));
    expect(existsSync(cursorPath("fake"))).toBe(false);
    off = false;
    await until(() => expect(existsSync(cursorPath("fake"))).toBe(true));
    write("a2");
    await sent(2);
    expect(targets(f.calls.flat())).toEqual(["a1", "a2"]);
  });
  it("takes a name only once", () => {
    start(fakeSink().sink);
    expect(supplyAuditSink({ owner: "u", plugin: "q.mjs", sink: fakeSink().sink, log: () => undefined })).toEqual({ taken: "p.mjs" });
  });
});

describe("another process", () => {
  it("writes a line (`scf user create`) that the running delivery sends", async () => {
    const f = fakeSink();
    start(f.sink);
    child = spawn(process.execPath, [resolve("dist/cli.js"), "user", "create", "--name", "Ann", "--email", "ann@example.invalid"], { env: { ...process.env, FACTORY_HOME: home }, stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    child.stderr!.on("data", (d: Buffer) => (err += d.toString()));
    child.stdin!.end(`${TEST_PASSWORD}\n`);
    const code = await new Promise((done) => child!.on("close", done));
    expect(code, err).toBe(0);
    await sent(1);
    expect(f.calls.flat()).toEqual(fileLines());
    expect(JSON.parse(f.calls.flat()[0]!)).toMatchObject({ by: "cli", action: "create" });
  });
});
