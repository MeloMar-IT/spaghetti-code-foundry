import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserIo } from "../src/auth/cli.js";

// The cleanup of the install note (note first, folder flush, identity last) under injected faults. The faults wrap the
// real rmSync and syncFolder; everything else is real, in a temporary data folder.

const probe = vi.hoisted(() => ({
  events: [] as string[],
  removed: 0,
  stopAfterFirstRemoval: false,
  failSyncAfterNoteRemoval: false,
  failNextSync: false,
}));
const NOTE = "plugin-install-pending.json";
const IDENTITY = "plugin-install-pending-id.json";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const rmSync: typeof actual.rmSync = (path, options) => {
    const name = basename(String(path));
    if (name === NOTE || name === IDENTITY) {
      if (probe.stopAfterFirstRemoval && ++probe.removed === 2) throw new Error("stopped");
      actual.rmSync(path, options);
      probe.events.push(`rm:${name}`);
      return;
    }
    actual.rmSync(path, options);
  };
  return { ...actual, rmSync, default: { ...actual, rmSync } };
});

vi.mock("../src/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config.js")>();
  return {
    ...actual,
    syncFolder: (dir: string) => {
      probe.events.push(`sync:${dir}`);
      if (probe.failNextSync) {
        probe.failNextSync = false;
        throw new Error("sync failed");
      }
      if (probe.failSyncAfterNoteRemoval && probe.events.includes(`rm:${NOTE}`) && !probe.events.includes(`rm:${IDENTITY}`)) {
        probe.failSyncAfterNoteRemoval = false;
        throw new Error("sync failed");
      }
      actual.syncFolder(dir);
    },
  };
});

const { auditPath, prepareAuditLocked } = await import("../src/auth/audit.js");
const { dataHome } = await import("../src/auth/store.js");
const { pluginsCommand } = await import("../src/plugins/cli.js");
type PluginsCliOptions = import("../src/plugins/cli.js").PluginsCliOptions;

const GOOD = 'export const kind = "audit";\nexport const apiVersion = "0.5";\nexport function register() {}\n';
const BASE = "concurrency: 2\nplugins:\n  - module: /x/first.mjs\n";

let home: string;
let work: string;
let saved: string | undefined;
let n = 0;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "plugins-cleanup-"));
  process.env.FACTORY_HOME = home;
  work = mkdtempSync(join(tmpdir(), "plugins-cleanup-work-"));
  probe.events = [];
  probe.removed = 0;
  probe.stopAfterFirstRemoval = false;
  probe.failSyncAfterNoteRemoval = false;
  probe.failNextSync = false;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

function setup() {
  const dir = join(work, `t${++n}`);
  for (const d of ["plug", "runs", "repo"]) mkdirSync(join(dir, d), { recursive: true });
  const config = join(dir, "config.yaml");
  writeFileSync(config, BASE);
  return {
    config,
    runs: join(dir, "runs"),
    repo: join(dir, "repo"),
    plug: (name: string) => (writeFileSync(join(dir, "plug", name), GOOD), join(dir, "plug", name)),
  };
}
type Setup = ReturnType<typeof setup>;

function fakeIo() {
  const out: string[] = [];
  const err: string[] = [];
  const io: UserIo = {
    isTTY: false,
    ask: async () => "",
    askHidden: async () => "",
    readStdinLine: async () => undefined,
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
  };
  return { io, out, err };
}

const options = (s: Setup, extra: Partial<PluginsCliOptions> = {}): PluginsCliOptions => ({ runsDir: s.runs, repo: s.repo, configPath: s.config, yes: true, ...extra });
const noAppend: NonNullable<PluginsCliOptions["prepareAudit"]> = () => ({
  write: () => {
    throw new Error("stopped");
  },
  close: () => undefined,
});
const lineCount = (label: string) =>
  existsSync(auditPath()) ? readFileSync(auditPath(), "utf8").split("\n").filter((l) => l.includes(`plugins: added ${label}`)).length : 0;
const install = (s: Setup, file: string, extra: Partial<PluginsCliOptions> = {}) => {
  const t = fakeIo();
  return pluginsCommand(["install", file], options(s, extra), t.io).then((code) => ({ code, out: t.out.join("\n"), err: t.err.join("\n") }));
};

describe("install note cleanup", () => {
  it("a stop between the two removals never writes the audit line twice", async () => {
    const s = setup();
    const file = s.plug("stop-between.mjs");
    expect((await install(s, file, { prepareAudit: noAppend })).code).toBe(1);
    expect(existsSync(join(dataHome(), NOTE))).toBe(true);
    expect(existsSync(join(dataHome(), IDENTITY))).toBe(true);

    probe.stopAfterFirstRemoval = true;
    const stopped = await install(s, file, { prepareAudit: prepareAuditLocked });
    expect(stopped.code).toBe(1);
    expect(stopped.err).toContain("earlier install could not be recorded");
    expect(lineCount("stop-between.mjs")).toBe(1);
    expect(existsSync(join(dataHome(), NOTE))).toBe(false);
    expect(existsSync(join(dataHome(), IDENTITY))).toBe(true);

    probe.stopAfterFirstRemoval = false;
    const again = await install(s, file);
    expect(again.code).toBe(1);
    expect(again.err).toContain("already in config");
    expect(again.out).not.toContain("recorded the earlier install");
    expect(lineCount("stop-between.mjs")).toBe(1);
  });

  it("removes the note, flushes the folder, then removes the identity", async () => {
    const s = setup();
    probe.events = [];
    expect((await install(s, s.plug("order.mjs"))).code).toBe(0);
    expect(probe.events.slice(-3)).toEqual([`rm:${NOTE}`, `sync:${dataHome()}`, `rm:${IDENTITY}`]);
  });

  it("keeps the identity when the flush fails, so a note that comes back is not recorded again", async () => {
    const s = setup();
    const file = s.plug("kept-id.mjs");
    probe.failSyncAfterNoteRemoval = true;
    expect((await install(s, file)).code).toBe(0);
    expect(lineCount("kept-id.mjs")).toBe(1);
    expect(existsSync(join(dataHome(), NOTE))).toBe(false);
    const identity = JSON.parse(readFileSync(join(dataHome(), IDENTITY), "utf8")) as { module: string };
    expect(identity.module).toBe(file);

    // the removal of the note was lost in a crash: the note is back
    writeFileSync(join(dataHome(), NOTE), JSON.stringify({ module: file }));
    const other = s.plug("other.mjs");
    const next = await install(s, other);
    expect(next.code).toBe(0);
    expect(next.out).not.toContain("recorded the earlier install");
    expect(lineCount("kept-id.mjs")).toBe(1);
    expect(lineCount("other.mjs")).toBe(1);
    expect(existsSync(join(dataHome(), NOTE))).toBe(false);
  });

  it("stops a new install when an earlier note's removal is not confirmed, and replaces no identity", async () => {
    const s = setup();
    const earlier = s.plug("earlier.mjs");
    expect((await install(s, earlier, { prepareAudit: noAppend })).code).toBe(1);
    const newer = s.plug("newer.mjs");

    probe.events = [];
    probe.failSyncAfterNoteRemoval = true;
    const blocked = await install(s, newer);
    expect(blocked.code).toBe(1);
    expect(blocked.err).toContain("earlier install could not be recorded");
    const identity = JSON.parse(readFileSync(join(dataHome(), IDENTITY), "utf8")) as { module: string };
    expect(identity.module).toBe(earlier);
    expect(lineCount("newer.mjs")).toBe(0);

    expect((await install(s, newer)).code).toBe(0);
    expect(lineCount("newer.mjs")).toBe(1);
  });

  it("does not replace a kept identity before the removal of the note is confirmed on disk", async () => {
    const s = setup();
    const file = s.plug("kept-2.mjs");
    probe.failSyncAfterNoteRemoval = true;
    expect((await install(s, file)).code).toBe(0);

    probe.failNextSync = true;
    const other = s.plug("blocked.mjs");
    const blocked = await install(s, other);
    expect(blocked.code).toBe(1);
    expect(blocked.err).toContain("earlier install could not be recorded");
    expect(lineCount("blocked.mjs")).toBe(0);
    const identity = JSON.parse(readFileSync(join(dataHome(), IDENTITY), "utf8")) as { module: string };
    expect(identity.module).toBe(file);

    // the flush works again: the next install goes through
    expect((await install(s, other)).code).toBe(0);
    expect(lineCount("blocked.mjs")).toBe(1);
  });
});
