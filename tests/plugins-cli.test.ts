import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserIo } from "../src/auth/cli.js";
import { auditPath, prepareAuditLocked, type PreparedAudit } from "../src/auth/audit.js";
import { dataHome } from "../src/auth/store.js";
import { parseConfigText, writeConfigFile } from "../src/config.js";
import { PLUGIN_TRUST_WARNING, pluginInstallText, pluginsCommand, type PluginsCliOptions } from "../src/plugins/cli.js";
import { emitUsage, usageIdle } from "../src/usage/hub.js";

// The plugins commands on files in a temporary folder: no server, no child process.

const root = mkdtempSync(join(tmpdir(), "factory-plugins-cli-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

interface Setup {
  dir: string;
  config: string;
  runs: string;
  repo: string;
  plug: (name: string, source: string) => string;
}
function setup(configText?: string): Setup {
  const dir = join(root, `t${++n}`);
  for (const d of ["plug", "runs", "repo"]) mkdirSync(join(dir, d), { recursive: true });
  const config = join(dir, "config.yaml");
  if (configText !== undefined) writeFileSync(config, configText);
  return {
    dir, config, runs: join(dir, "runs"), repo: join(dir, "repo"),
    plug: (name, source) => (writeFileSync(join(dir, "plug", name), source), join(dir, "plug", name)),
  };
}

function fakeIo(opts: { tty?: boolean; answer?: string } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const io: UserIo = {
    isTTY: opts.tty ?? false,
    ask: async (p) => (asked.push(p), opts.answer ?? ""),
    askHidden: async () => "",
    readStdinLine: async () => undefined,
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
  };
  return { io, out, err, asked, all: () => [...out, ...err].join("\n") };
}

const options = (s: Setup, extra: Partial<PluginsCliOptions> = {}): PluginsCliOptions => ({ runsDir: s.runs, repo: s.repo, configPath: s.config, ...extra });
const read = (s: Setup) => readFileSync(s.config, "utf8");
const GOOD = 'export const kind = "audit";\nexport const apiVersion = "0.5";\nexport function register() {}\n';
const BASE = "# my settings\nconcurrency: 2 # two\nplugins:\n  # the first\n  - module: /x/first.mjs\n    options: { keep: 1 }\n";

beforeEach(() => void ((globalThis as { __scfCliUsage?: string[] }).__scfCliUsage = []));

describe("pluginInstallText", () => {
  it("adds the module with no options and changes nothing else", () => {
    const next = pluginInstallText(BASE, "/x/second.mjs");
    expect(next).toContain("# my settings");
    expect(next).toContain("# two");
    expect(next).toContain("# the first");
    const c = parseConfigText(next);
    expect(c.plugins).toEqual([{ module: "/x/first.mjs", options: { keep: 1 } }, { module: "/x/second.mjs", options: {} }]);
    expect(c.concurrency).toBe(2);
  });
  it("makes the list in a file without one", () => {
    expect(parseConfigText(pluginInstallText("", "acme")).plugins).toEqual([{ module: "acme", options: {} }]);
  });
  it("refuses a listed module and a full list", () => {
    expect(() => pluginInstallText(BASE, "/x/first.mjs")).toThrow(/already in config\.yaml/);
    const full = `plugins:\n${Array.from({ length: 20 }, (_, i) => `  - module: p${i}\n`).join("")}`;
    expect(() => pluginInstallText(full, "p20")).toThrow(/20 plugins already/);
  });
});

describe("scf plugins install", () => {
  it("adds the entry, keeps the file, shows the warning, and writes one audit line without options", async () => {
    const s = setup(BASE);
    const file = s.plug("p.mjs", GOOD);
    const t = fakeIo();
    expect(await pluginsCommand(["install", file], options(s, { yes: true }), t.io)).toBe(0);
    expect(t.out).toContain(PLUGIN_TRUST_WARNING);
    expect(t.all()).toMatch(/restart the server/);
    expect(read(s)).toContain("# the first");
    expect(parseConfigText(read(s), s.config).plugins).toEqual([{ module: "/x/first.mjs", options: { keep: 1 } }, { module: file, options: {} }]);
    const lines = readFileSync(auditPath(), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    const mine = lines.filter((l) => l.detail === "plugins: added p.mjs");
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ action: "settings-change", result: "ok", target: "config.yaml", by: "cli" });
    expect(JSON.stringify(mine[0])).not.toContain("keep");
  });

  it("changes nothing without --yes and without a terminal, but still shows the warning", async () => {
    const s = setup(BASE);
    const file = s.plug("p.mjs", GOOD);
    const t = fakeIo();
    expect(await pluginsCommand(["install", file], options(s), t.io)).toBe(1);
    expect(read(s)).toBe(BASE);
    expect(t.out).toContain(PLUGIN_TRUST_WARNING);
    expect(t.err.join("\n")).toContain("--yes");
  });

  it("asks on a terminal: no changes nothing, yes adds", async () => {
    const s = setup(BASE);
    const file = s.plug("p.mjs", GOOD);
    const no = fakeIo({ tty: true, answer: "no" });
    expect(await pluginsCommand(["install", file], options(s), no.io)).toBe(1);
    expect(read(s)).toBe(BASE);
    expect(no.asked).toHaveLength(1);
    const yes = fakeIo({ tty: true, answer: "yes" });
    expect(await pluginsCommand(["install", file], options(s), yes.io)).toBe(0);
    expect(read(s)).toContain("p.mjs");
  });

  it("refuses bad modules and leaves the file unchanged", async () => {
    const s = setup(BASE);
    const file = s.plug("p.mjs", GOOD);
    const inRuns = join(s.runs, "r.mjs");
    writeFileSync(inRuns, GOOD);
    const cases: [string[], RegExp, Partial<PluginsCliOptions>?][] = [
      [["./p.mjs"], /relative path/],
      [["https://example.invalid/p.mjs"], /URL/],
      [["/x/first.mjs"], /already in config/],
      [["/nope/p.mjs"], /cannot be found/, { resolve: () => { throw new Error("nope"); } }],
      [[join(s.dir, "missing.mjs")], /cannot be found/], // the real resolver: an absolute path that is not a file
      [[s.dir], /cannot be found/], // a folder is not a plugin either
      [[inRuns], /inside a folder where runs write/],
      [[], /usage/],
      [[file, file], /usage/],
    ];
    for (const [args, re, extra] of cases) {
      const t = fakeIo();
      expect(await pluginsCommand(["install", ...args], options(s, { yes: true, ...extra }), t.io), args.join(" ")).toBe(1);
      expect(t.all()).toMatch(re);
      expect(read(s)).toBe(BASE);
    }
  });

  it("refuses a 21st plugin", async () => {
    const s = setup(`plugins:\n${Array.from({ length: 20 }, (_, i) => `  - module: p${i}\n`).join("")}`);
    const before = read(s);
    const t = fakeIo();
    expect(await pluginsCommand(["install", s.plug("p.mjs", GOOD)], options(s, { yes: true }), t.io)).toBe(1);
    expect(t.all()).toMatch(/20 plugins/);
    expect(read(s)).toBe(before);
  });

  it("gives a line number and never the file for a broken config.yaml", async () => {
    const s = setup("token: SECRET-OPT-VALUE\nplugins:\n  - module: [\n");
    const before = read(s);
    const file = s.plug("p.mjs", GOOD);
    const i = fakeIo();
    expect(await pluginsCommand(["install", file], options(s, { yes: true }), i.io)).toBe(1);
    expect(i.all()).toMatch(/not valid YAML \(line \d+\)/);
    expect(i.all()).not.toContain("SECRET-OPT-VALUE");
    const c = fakeIo();
    expect(await pluginsCommand(["check"], options(s), c.io)).toBe(1);
    expect(c.all()).toMatch(/not valid YAML \(line \d+\)/);
    expect(c.all()).not.toContain("SECRET-OPT-VALUE");
    expect(read(s)).toBe(before);
  });

  it("changes nothing when the audit line cannot be prepared", async () => {
    const s = setup(BASE);
    const t = fakeIo();
    const prepareAudit = vi.fn(() => {
      throw new Error("no log");
    });
    expect(await pluginsCommand(["install", s.plug("p.mjs", GOOD)], options(s, { yes: true, prepareAudit }), t.io)).toBe(1);
    expect(read(s)).toBe(BASE);
    expect(t.err.join("\n")).toMatch(/nothing was changed/);
  });

  it("says the file is unchanged when the config write fails, and closes the audit handle", async () => {
    const s = setup(BASE);
    const t = fakeIo();
    const audit: PreparedAudit = { write: vi.fn(), close: vi.fn() };
    const writeConfig = () => {
      throw new Error("disk full");
    };
    expect(await pluginsCommand(["install", s.plug("p.mjs", GOOD)], options(s, { yes: true, prepareAudit: () => audit, writeConfig }), t.io)).toBe(1);
    expect(read(s)).toBe(BASE);
    expect(t.err.join("\n")).toMatch(/config\.yaml could not be written; the file is unchanged/);
    expect(audit.write).not.toHaveBeenCalled();
    expect(audit.close).toHaveBeenCalledTimes(1);
  });

  it("reports a plugin added when the audit append fails after the config write", async () => {
    const s = setup(BASE);
    const t = fakeIo();
    const audit: PreparedAudit = {
      write: () => {
        throw new Error("audit disk");
      },
      close: vi.fn(),
    };
    expect(await pluginsCommand(["install", s.plug("p.mjs", GOOD)], options(s, { yes: true, prepareAudit: () => audit }), t.io)).toBe(1);
    expect(read(s)).toContain("p.mjs");
    expect(t.err.join("\n")).toContain("plugin added, audit write failed");
    expect(audit.close).toHaveBeenCalledTimes(1);
  });

  it("records the audit line once on the next install after a stop between the config write and the audit line", async () => {
    const s = setup(BASE);
    const file = s.plug("recover.mjs", GOOD);
    const stopped: PreparedAudit = {
      write: () => {
        throw new Error("stopped");
      },
      close: vi.fn(),
    };
    expect(await pluginsCommand(["install", file], options(s, { yes: true, prepareAudit: () => stopped }), fakeIo().io)).toBe(1);
    const count = () => readFileSync(auditPath(), "utf8").split("\n").filter((l) => l.includes("plugins: added recover.mjs")).length;
    expect(count()).toBe(0);
    const again = fakeIo();
    // the real audit log: the module is listed already, so the install is refused, but the missing line is written first
    expect(await pluginsCommand(["install", file], options(s, { yes: true }), again.io)).toBe(1);
    expect(again.out.join("\n")).toContain("recorded the earlier install of recover.mjs");
    expect(again.err.join("\n")).toMatch(/already in config/);
    expect(count()).toBe(1);
    expect(await pluginsCommand(["install", file], options(s, { yes: true }), fakeIo().io)).toBe(1);
    expect(count()).toBe(1);
  });

  // an audit write that appends the real line and then fails, as a stop right after the append would
  const appendThenStop = (): NonNullable<PluginsCliOptions["prepareAudit"]> => (by, ev, time) => {
    const real = prepareAuditLocked(by, ev, time);
    return {
      write: () => {
        real.write();
        throw new Error("stopped after the append");
      },
      close: () => real.close(),
    };
  };
  const noAppend: NonNullable<PluginsCliOptions["prepareAudit"]> = () => ({
    write: () => {
      throw new Error("stopped");
    },
    close: () => undefined,
  });
  const lineCount = (label: string) => readFileSync(auditPath(), "utf8").split("\n").filter((l) => l.includes(`plugins: added ${label}`)).length;

  it("leaves one audit line when the install stopped after the append and before the note was removed", async () => {
    const s = setup(BASE);
    const file = s.plug("after-append.mjs", GOOD);
    expect(await pluginsCommand(["install", file], options(s, { yes: true, prepareAudit: appendThenStop() }), fakeIo().io)).toBe(1);
    expect(lineCount("after-append.mjs")).toBe(1);
    const again = fakeIo();
    expect(await pluginsCommand(["install", file], options(s, { yes: true }), again.io)).toBe(1);
    expect(again.out.join("\n")).not.toContain("recorded the earlier install");
    expect(lineCount("after-append.mjs")).toBe(1);
    expect(await pluginsCommand(["install", file], options(s, { yes: true }), fakeIo().io)).toBe(1);
    expect(lineCount("after-append.mjs")).toBe(1);
  });

  it("leaves one audit line when the recovery itself stopped after its own append", async () => {
    const s = setup(BASE);
    const file = s.plug("recover-twice.mjs", GOOD);
    expect(await pluginsCommand(["install", file], options(s, { yes: true, prepareAudit: noAppend }), fakeIo().io)).toBe(1);
    expect(lineCount("recover-twice.mjs")).toBe(0);
    const second = fakeIo();
    expect(await pluginsCommand(["install", file], options(s, { yes: true, prepareAudit: appendThenStop() }), second.io)).toBe(1);
    expect(second.err.join("\n")).toContain("earlier install could not be recorded");
    expect(lineCount("recover-twice.mjs")).toBe(1);
    await pluginsCommand(["install", file], options(s, { yes: true }), fakeIo().io);
    expect(lineCount("recover-twice.mjs")).toBe(1);
  });

  it("records a note of the old format once, and only once", async () => {
    const s = setup(BASE);
    const file = s.plug("old-note.mjs", GOOD);
    writeFileSync(s.config, `${BASE}  - module: ${file}\n`);
    writeFileSync(join(dataHome(), "plugin-install-pending.json"), JSON.stringify({ module: file }));
    const t = fakeIo();
    expect(await pluginsCommand(["install", file], options(s, { yes: true }), t.io)).toBe(1);
    expect(t.out.join("\n")).toContain("recorded the earlier install of old-note.mjs");
    expect(lineCount("old-note.mjs")).toBe(1);
    await pluginsCommand(["install", file], options(s, { yes: true }), fakeIo().io);
    expect(lineCount("old-note.mjs")).toBe(1);
  });

  it("ignores an identity left without a note (a stop between the two removals) and records the next install once", async () => {
    const s = setup(BASE);
    writeFileSync(join(dataHome(), "plugin-install-pending-id.json"), JSON.stringify({ module: "/x/gone.mjs", time: "2026-12-01T10:00:00.000Z" }));
    const file = s.plug("stale-id.mjs", GOOD);
    expect(await pluginsCommand(["install", file], options(s, { yes: true }), fakeIo().io)).toBe(0);
    expect(lineCount("stale-id.mjs")).toBe(1);
    expect(readFileSync(auditPath(), "utf8")).toContain("plugins: added stale-id.mjs");
  });

  it("keeps the note format an older CLI reads", async () => {
    const s = setup(BASE);
    expect(await pluginsCommand(["install", s.plug("compat.mjs", GOOD)], options(s, { yes: true, prepareAudit: noAppend }), fakeIo().io)).toBe(1);
    const note = JSON.parse(readFileSync(join(dataHome(), "plugin-install-pending.json"), "utf8")) as Record<string, unknown>;
    expect(Object.keys(note)).toEqual(["module"]);
  });

  it("does not mistake another module with the same file name and the same clock for a recorded install", async () => {
    const s = setup(BASE);
    mkdirSync(join(s.dir, "plug2"), { recursive: true });
    const a = s.plug("same-name.mjs", GOOD);
    const b = join(s.dir, "plug2", "same-name.mjs");
    writeFileSync(b, GOOD);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-01T10:00:00.000Z"));
    try {
      expect(await pluginsCommand(["install", a], options(s, { yes: true }), fakeIo().io)).toBe(0);
      expect(await pluginsCommand(["install", b], options(s, { yes: true, prepareAudit: noAppend }), fakeIo().io)).toBe(1);
      expect(lineCount("same-name.mjs")).toBe(1);
      const t = fakeIo();
      expect(await pluginsCommand(["install", b], options(s, { yes: true }), t.io)).toBe(1);
      expect(t.out.join("\n")).toContain("recorded the earlier install of same-name.mjs");
    } finally {
      now.mockRestore();
    }
    expect(lineCount("same-name.mjs")).toBe(2);
  });

  it("does not lose the audit line of another install that stopped while this one waited for its answer", async () => {
    const s = setup(BASE);
    const a = s.plug("a-first.mjs", GOOD);
    const b = s.plug("b-second.mjs", GOOD);
    const stopped: PreparedAudit = {
      write: () => {
        throw new Error("stopped");
      },
      close: vi.fn(),
    };
    const t = fakeIo({ tty: true });
    // while A waits for its yes, B changes config.yaml and its audit line fails: B leaves its note
    t.io.ask = async () => {
      expect(await pluginsCommand(["install", b], options(s, { yes: true, prepareAudit: () => stopped }), fakeIo().io)).toBe(1);
      return "yes";
    };
    expect(await pluginsCommand(["install", a], options(s), t.io)).toBe(0);
    const lines = readFileSync(auditPath(), "utf8").split("\n");
    expect(lines.filter((l) => l.includes("plugins: added b-second.mjs"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("plugins: added a-first.mjs"))).toHaveLength(1);
    expect(t.out.join("\n")).toContain("recorded the earlier install of b-second.mjs");
    expect(parseConfigText(read(s), s.config).plugins.map((p) => p.module)).toEqual(["/x/first.mjs", b, a]);
  });

  it("drops the note of an install that never changed the file", async () => {
    const s = setup(BASE);
    const file = s.plug("never.mjs", GOOD);
    const failing = () => {
      throw new Error("disk full");
    };
    await pluginsCommand(["install", file], options(s, { yes: true, writeConfig: failing }), fakeIo().io);
    expect(await pluginsCommand(["install", file], options(s, { yes: true }), fakeIo().io)).toBe(0);
    const lines = readFileSync(auditPath(), "utf8").split("\n").filter((l) => l.includes("plugins: added never.mjs"));
    expect(lines).toHaveLength(1);
  });

  it("warns when the new file is not confirmed on disk", async () => {
    const s = setup(BASE);
    const t = fakeIo();
    const writeConfig = (p: string, text: string) => (writeConfigFile(p, text), false);
    expect(await pluginsCommand(["install", s.plug("p.mjs", GOOD)], options(s, { yes: true, writeConfig }), t.io)).toBe(0);
    expect(t.err.join("\n")).toMatch(/could not be confirmed on disk/);
    expect(read(s)).toContain("p.mjs");
  });
});

describe("scf plugins check", () => {
  it("prints the table with kind and API for good plugins and exits 0", async () => {
    const s = setup();
    const a = s.plug("a.mjs", GOOD);
    const b = s.plug("b.mjs", "export function register() {}\n");
    writeFileSync(s.config, `plugins:\n  - module: ${a}\n  - module: ${b}\n    options: { token: SECRET-OPT-VALUE }\n`);
    const t = fakeIo();
    expect(await pluginsCommand(["check"], options(s), t.io)).toBe(0);
    const text = t.out.join("\n");
    expect(text).toMatch(/a\.mjs\s.*audit\s+0\.5/);
    expect(text).toMatch(/b\.mjs\s.*not declared\s+not declared/);
    expect(t.all()).not.toContain("SECRET-OPT-VALUE");
  });

  it("prints the JSON view with empty lists for --json when there are no plugins", async () => {
    const s = setup("concurrency: 2\n");
    const t = fakeIo();
    expect(await pluginsCommand(["check"], options(s, { json: true }), t.io)).toBe(0);
    expect(JSON.parse(t.out.join("\n"))).toMatchObject({ plugins: [], problems: [] });
  });

  it("exits 1 with the message of a refused plugin", async () => {
    const s = setup();
    const a = s.plug("a.mjs", GOOD);
    const b = s.plug("b.mjs", 'export const apiVersion = "0.14";\nexport function register() {}\n');
    writeFileSync(s.config, `plugins:\n  - module: ${a}\n  - module: ${b}\n`);
    const t = fakeIo();
    expect(await pluginsCommand(["check"], options(s), t.io)).toBe(1);
    expect(t.err.join("\n")).toMatch(/b\.mjs" needs plugin API 0\.14, but this Foundry has plugin API 0\.13/);
  });

  it("says so when there are no plugins, and exits 1 for a config that is not valid", async () => {
    const s = setup("concurrency: 2\n");
    const t = fakeIo();
    expect(await pluginsCommand(["check"], options(s), t.io)).toBe(0);
    expect(t.out).toEqual(["no plugins in config.yaml"]);
    const bad = setup("plugins: 5\n");
    const u = fakeIo();
    expect(await pluginsCommand(["check"], options(bad), u.io)).toBe(1);
    expect(u.err.join("\n")).toMatch(/invalid config/);
  });

  it("removes what the plugins registered, also when a later plugin fails", async () => {
    const s = setup();
    const handler = 'export function register(api) { api.onUsage(() => { (globalThis.__scfCliUsage ??= []).push("got"); }); }\n';
    const a = s.plug("a.mjs", handler);
    const b = s.plug("b.mjs", handler);
    const bad = s.plug("c.mjs", 'export const apiVersion = "0.14";\nexport function register() {}\n');
    const event = (id: string) => ({ id, time: "2026-11-04T10:00:00.000Z", runId: "r", workspace: "default", name: "run.started" }) as never;
    for (const [mods, code] of [[[a, b], 0], [[a, bad], 1]] as const) {
      writeFileSync(s.config, `plugins:\n${mods.map((m) => `  - module: ${m}\n`).join("")}`);
      expect(await pluginsCommand(["check"], options(s), fakeIo().io)).toBe(code);
      emitUsage(event(`check:${code}`));
      await usageIdle();
      expect((globalThis as { __scfCliUsage?: string[] }).__scfCliUsage).toEqual([]);
    }
  });

  it("prints JSON without options with --json", async () => {
    const s = setup();
    writeFileSync(s.config, `plugins:\n  - module: ${s.plug("a.mjs", GOOD)}\n    options: { token: SECRET-OPT-VALUE }\n`);
    const t = fakeIo();
    expect(await pluginsCommand(["check"], options(s, { json: true }), t.io)).toBe(0);
    const view = JSON.parse(t.out.join("\n")) as { plugins: { kind: string }[] };
    expect(view.plugins[0]!.kind).toBe("audit");
    expect(t.all()).not.toContain("SECRET-OPT-VALUE");
  });
});

describe("scf plugins usage", () => {
  it("shows the usage for an unknown action or extra arguments", async () => {
    const s = setup();
    for (const args of [["frobnicate"], [], ["check", "extra"]]) {
      const t = fakeIo();
      expect(await pluginsCommand(args, options(s), t.io), args.join(" ")).toBe(1);
      expect(t.all()).toContain("usage: scf plugins install");
    }
  });
});
