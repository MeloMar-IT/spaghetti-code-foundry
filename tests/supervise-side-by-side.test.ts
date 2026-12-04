// The supervisor starts a new version next to the running server (#1112), with fake servers as children.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startGuard } from "../src/self-update-state.js";
import { freePort, handoverRequest, WARM_UP_MARK, warmUpOverdue, warmUpSupported } from "../src/supervise-side-by-side.js";
import { RENEW_CODE, supervise, type PendingUpdate, type SelfRestart, type StartGuard } from "../src/supervise.js";
import { fixture, installV2, removeFixtures, STEPS } from "./helpers/self-update.js";

const roots: string[] = [];
let running: { dir: string; done: Promise<number> } | undefined;
afterEach(async () => {
  // every fake server ends when `quit` exists, also after a failed test
  if (running) {
    writeFileSync(join(running.dir, "quit"), "");
    await running.done;
    running = undefined;
  }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  removeFixtures();
});

interface Event {
  who: "old" | "new" | "next";
  pid: number;
  what: string;
  [k: string]: unknown;
}

const HEAD = (d: string) => `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
const dir = ${JSON.stringify(d)};
const warming = process.env.FACTORY_WARM_UP === "1";
if (!warming) appendFileSync(dir + "/starts", "x");
const who = warming ? "new" : readFileSync(dir + "/starts", "utf8").length === 1 ? "old" : "next";
const log = (what, more = {}) => appendFileSync(dir + "/events", JSON.stringify({ who, pid: process.pid, what, ...more }) + "\\n");
setInterval(() => existsSync(dir + "/quit") && process.exit(0), 20);
const serve = (port) => new Promise((r) => { const s = createServer((q, a) => a.end(who)).listen(port, "127.0.0.1", () => r(s)); });
log("start");
`;

/** The old server asks for a handover; `old` and `warm` are the JavaScript of each side. A later start ends at once. */
function setup(o: { old?: string; warm?: string; marker?: boolean; script?: string }) {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "scf-side-")));
  roots.push(d);
  if (o.marker !== false) {
    mkdirSync(join(d, "server"));
    writeFileSync(join(d, "server", "warm-up.js"), "export const WARM_UP_VERSION = 1;\n");
  }
  const script = join(d, "server.mjs");
  writeFileSync(script, HEAD(d) + (o.script ?? `
if (who === "old") {
  const server = await serve(0);
  const port = server.address().port;
  process.on("message", (m) => { log(m.type, m); ${o.old ?? `
    if (m.type === "stop" || m.type === "restart") process.exit(m.type === "stop" ? 75 : 0);
    if (m.type === "cancel") process.send({ type: "cancelled" });`} });
  if (existsSync(dir + "/install")) writeFileSync(dir + "/record", readFileSync(dir + "/install"));
  writeFileSync(dir + "/port", String(port));
  process.send({ type: "handover", port });
} else if (who === "new") {
  ${o.warm ?? ""}
} else process.exit(0);
`));
  const logs: string[] = [];
  const events = (): Event[] => (existsSync(join(d, "events")) ? readFileSync(join(d, "events"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Event) : []);
  const names = () => events().map((e) => `${e.who} ${e.what}`);
  const run = (guard: StartGuard, self?: SelfRestart) => {
    const done = supervise(script, [], (m) => logs.push(m), guard, self);
    running = { dir: d, done };
    return done;
  };
  const seen = async (name: string) => {
    for (let i = 0; i < 500 && !names().includes(name); i++) await new Promise((r) => setTimeout(r, 20));
    expect(names()).toContain(name);
  };
  return { d, logs, events, names, run, seen, quit: () => writeFileSync(join(d, "quit"), "") };
}

const PENDING: PendingUpdate = { from: "1".repeat(40), to: "2".repeat(40), phase: "installed", stamp: 1 };
/** An install that appears when the old server asks (it writes `record`). */
function fakeGuard(d: () => string, over: Partial<StartGuard> & { clears?: boolean; ok?: boolean; calls?: string[] } = {}): StartGuard {
  let cleared = false;
  return {
    pending: () => (!cleared && existsSync(join(d(), "record")) ? PENDING : undefined),
    rollBack: async (why) => {
      over.calls?.push(why);
      cleared = over.clears !== false;
      return over.ok !== false;
    },
    pollMs: 20,
    ...over,
  };
}

const ready = `process.send({ type: "stage", stage: "boot" }); process.send({ type: "ready" });`;

describe("supervise(): a side-by-side start", () => {
  it("keeps the checkout and says so when the running server does not confirm the cancel", async () => {
    // the old server ignores `cancel`: its stop could still come, so nothing is put back
    const s = setup({
      warm: `${ready} setTimeout(() => process.exit(1), 200);`,
      old: "",
    });
    writeFileSync(join(s.d, "install"), "x");
    const calls: string[] = [];
    const done = s.run(fakeGuard(() => s.d, { calls, cancelMs: 100 }));
    await s.seen("old stay");
    expect(s.events().find((e) => e.what === "stay")).toMatchObject({ updates: false });
    expect(calls).toEqual([]);
    expect(s.logs.join("\n")).toContain("did not confirm the cancel");
    s.quit();
    expect(await done).toBe(0);
  });

  it("leaves the old server answering when the new one hangs, and records a failed start", async () => {
    const f = fixture();
    const v1 = f.head();
    const { v2 } = await installV2(f);
    const record = readFileSync(f.file, "utf8");
    writeFileSync(f.file, "{}");
    const s = setup({ old: `if (m.type === "cancel") process.send({ type: "cancelled" });` });
    // the old server writes the install back into the record just before it asks
    writeFileSync(join(s.d, "install"), record);
    const script = join(s.d, "server.mjs");
    writeFileSync(script, readFileSync(script, "utf8").replace(`dir + "/record"`, JSON.stringify(f.file)));
    const done = s.run(startGuard(() => {}, { dir: f.install, file: f.file, steps: STEPS, pollMs: 20, healthMs: 300 }));
    await s.seen("old stay");
    expect(s.events().find((e) => e.what === "stay")).toMatchObject({ updates: true });
    expect(s.names()).not.toContain("old stop");
    const port = Number(readFileSync(join(s.d, "port"), "utf8"));
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("old");
    expect(f.state().failed).toMatchObject({ commit: v2, stage: "start", startTries: 1 });
    expect(f.state().pending).toBeUndefined();
    expect(f.head()).toBe(v1);
    const warm = s.events().find((e) => e.who === "new")!;
    expect(() => process.kill(warm.pid, 0)).toThrow();
    s.quit();
    expect(await done).toBe(0);
  });

  it("cancels the stop before anything is put back when the new version dies after ready", async () => {
    let order: string[] = [];
    const s = setup({
      warm: `${ready} setTimeout(() => process.exit(1), 200);`,
      old: `if (m.type === "cancel") process.send({ type: "cancelled" });`, // a stop that waits: it does not exit
    });
    writeFileSync(join(s.d, "install"), "x");
    const calls: string[] = [];
    const guard = fakeGuard(() => s.d, { calls });
    const rollBack = guard.rollBack;
    guard.rollBack = (why, p) => {
      order = s.names();
      return rollBack(why, p);
    };
    const done = s.run(guard);
    await s.seen("old stay");
    expect(order).toContain("old cancel");
    expect(calls).toEqual(["exit"]);
    s.quit();
    expect(await done).toBe(0);
    expect(s.names()).not.toContain("next start");
  });

  for (const [name, old] of [
    ["during the warm-up", `if (m.type === "warming") setTimeout(() => process.exit(75), 100);`],
    ["during the cancel", `if (m.type === "cancel") process.exit(75);`],
  ] as const) {
    it(`stops the new version and starts normally when the old server exits ${name}`, async () => {
      const s = setup({ old, warm: name === "during the cancel" ? "setTimeout(() => process.exit(1), 100);" : "" });
      expect(await s.run(fakeGuard(() => s.d))).toBe(0);
      expect(s.names()).toContain("next start");
      for (const e of s.events().filter((x) => x.who === "new")) expect(() => process.kill(e.pid, 0)).toThrow();
    });
  }

  for (const [name, over] of [["the failure is not written down", { clears: false }], ["the checkout cannot be put back", { ok: false }]] as const) {
    it(`holds the updates when ${name}`, async () => {
      const s = setup({ warm: "process.exit(1);" });
      writeFileSync(join(s.d, "install"), "x");
      const done = s.run(fakeGuard(() => s.d, over));
      await s.seen("old stay");
      expect(s.events().find((e) => e.what === "stay")).toMatchObject({ updates: false });
      s.quit();
      await done;
      expect(s.logs.join("\n")).toContain("the recovery is incomplete");
    });
  }

  it("answers restart, and starts nothing, without the marker or with a cut-off install", async () => {
    const plain = setup({ marker: false });
    expect(await plain.run(fakeGuard(() => plain.d))).toBe(0);
    expect(plain.names()).toEqual(["old start", "old restart"]);

    const cut = setup({});
    writeFileSync(join(cut.d, "install"), "x");
    const guard = fakeGuard(() => cut.d);
    guard.pending = () => (existsSync(join(cut.d, "record")) ? { ...PENDING, phase: "apply" } : undefined);
    await cut.run(guard);
    expect(cut.names()).toContain("old restart");
    expect(cut.names()).not.toContain("new start");
  });

  it("answers restart when the supervisor is to start its own new code", async () => {
    const s = setup({});
    let reads = 0;
    const self: SelfRestart = { code: () => (reads++ === 0 ? "a" : "b"), mayRenew: () => true, takeOver: async () => true };
    expect(await s.run(fakeGuard(() => s.d), self)).toBe(0);
    expect(s.names()).toEqual(["old start", "old restart"]);
    expect(RENEW_CODE).toBe(76);
  });

  it("works with the server's own handover and warm-up code", async () => {
    const built = (file: string) => JSON.stringify(pathToFileURL(resolve("dist", file)).href);
    const s = setup({
      script: `
const { createRestartHandover } = await import(${built("restart-handover.js")});
const { warmUpFromEnv } = await import(${built("server/warm-up.js")});
if (who === "old") {
  const server = await serve(0);
  const port = server.address().port;
  writeFileSync(dir + "/port", String(port));
  createRestartHandover({
    port, scheduler: { queue: () => ({ active: [], pending: [] }), currentStep: () => undefined, interrupt: async () => true, retryResumes: () => true },
    watcherResumes: () => false, updaterBusy: () => false, onOpen: () => log("drain"), onStay: () => log("stay"),
    beforeExit: () => { log("exit"); server.close(); }, log: () => {}, everyMs: 20,
  }).restart();
} else if (who === "new") {
  const warmUp = warmUpFromEnv();
  const first = await serve(warmUp.port);
  warmUp.stage("listening");
  warmUp.ready();
  const go = await warmUp.go();
  first.close();
  await serve(go.port);
  log("go");
} else process.exit(0);
`,
    });
    const done = s.run(fakeGuard(() => s.d));
    await s.seen("new go");
    const port = Number(readFileSync(join(s.d, "port"), "utf8"));
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("new");
    expect(s.names()).toEqual(["old start", "old drain", "new start", "old exit", "new go"]);
    s.quit();
    expect(await done).toBe(0);
  });
});

describe("side-by-side helpers", () => {
  it("reads the warm-up marker of the server's own source", () => {
    expect(readFileSync("src/server/warm-up.ts", "utf8")).toMatch(WARM_UP_MARK);
    const d = mkdtempSync(join(tmpdir(), "scf-mark-"));
    roots.push(d);
    expect(warmUpSupported(d)).toBe(false);
    mkdirSync(join(d, "server"));
    for (const [text, want] of [["export const WARM_UP_VERSION = 0;\n", false], ["// WARM_UP_VERSION = 1\n", false], ["x;\nexport const WARM_UP_VERSION = 2;\n", true]] as const) {
      writeFileSync(join(d, "server", "warm-up.js"), text);
      expect(warmUpSupported(d), text).toBe(want);
    }
  });

  it("checks a request by its form", () => {
    expect(handoverRequest({ type: "handover", port: 4777 })).toBe(4777);
    for (const m of [null, "handover", { type: "handover" }, { type: "handover", port: 0 }, { type: "handover", port: 65536 }, { type: "handover", port: "1" }, { type: "go", port: 1 }]) {
      expect(handoverRequest(m)).toBeUndefined();
    }
  });

  it("finds a free port and applies the start rules", async () => {
    expect(await freePort()).toBeGreaterThan(0);
    const o = { started: 0, allowedMs: 100, stallMs: 50, maxMs: 300, lastProgress: undefined as number | undefined };
    expect(warmUpOverdue({ ...o, now: 99 })).toBeUndefined();
    expect(warmUpOverdue({ ...o, now: 100 })).toBe("silent");
    expect(warmUpOverdue({ ...o, now: 200, lastProgress: 180 })).toBeUndefined();
    expect(warmUpOverdue({ ...o, now: 230, lastProgress: 180 })).toBe("stall");
    expect(warmUpOverdue({ ...o, now: 300, lastProgress: 290 })).toBe("limit");
  });
});
