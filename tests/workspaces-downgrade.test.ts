// Going back to a version before team review rules (#2011): scf workspaces downgrade / downgrade-undo. Unit tests on a temporary data folder.
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadPlugins } from "../src/plugins/load.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { loadConfig, writeConfigFile } from "../src/config.js";
import { exactItem, matchItem } from "../src/data/catalogue.js";
import { teamReviewRules } from "../src/auth/review-rules.js";
import {
  discardWorkspacesDowngradeEntry,
  prepareWorkspacesDowngrade,
  savedTeamRuleIds,
  undoWorkspacesDowngrade,
  workspacesCommand,
  workspacesDowngradeHint,
  workspacesDowngradePath,
} from "../src/workspaces/downgrade.js";
import { olderVersionReads } from "./fixtures/workspace-schema-before-1733.js";

// A write of the side file that fails on purpose: `fail.nth` says which write throws (0: none).
const fail = vi.hoisted(() => ({ nth: 0, seen: 0 }));
vi.mock("../src/auth/store.js", async (orig) => {
  const real = await orig<typeof import("../src/auth/store.js")>();
  return {
    ...real,
    writeJsonFile: (path: string, data: unknown, before?: (tmp: string) => void) => {
      if (fail.nth && path.endsWith("workspaces-downgrade.json") && ++fail.seen === fail.nth) throw new real.StoreError("cannot-write", path, "cannot be written (ENOSPC)");
      real.writeJsonFile(path, data, before);
    },
  };
});

const RULES = "NO RAW SQL\nNO SECRETS IN LOGS\n";
const BLOCK = "    review_rules: |\n      NO RAW SQL\n      NO SECRETS IN LOGS\n";
const BEFORE = "# our teams\nworkspaces:\n  # the first team\n  - id: team-x\n    name: X\n    hosts:\n      - example.invalid\n";
const AFTER = "  - id: team-y\n    name: Y\n# the end\n";
const WITH = `${BEFORE}${BLOCK}${AFTER}`;
const WITHOUT = `${BEFORE}${AFTER}`;

let home: string;
let saved: string | undefined;
const cfgPath = () => join(home, "config.yaml");
const cfgText = () => readFileSync(cfgPath(), "utf8");
// the YAML writer puts a blank line before a comment at the end: not a change of any setting
const plain = () => cfgText().replaceAll("\n\n", "\n");
const setCfg = (t: string) => writeFileSync(cfgPath(), t);
const side = () => JSON.parse(readFileSync(workspacesDowngradePath(), "utf8")) as { rules: { id: string; review_rules: string }[] };
const inFile = () => (parse(cfgText()) as { workspaces: unknown }).workspaces;

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "workspaces-downgrade-"));
  process.env.FACTORY_HOME = home;
  fail.nth = 0;
  fail.seen = 0;
});
afterEach(() => {
  fail.nth = 0;
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("prepare and undo", () => {
  it("round trip: the older version reads the file, the comments stay, and undo restores everything", () => {
    setCfg(WITH);
    const before = loadConfig().workspaces;
    expect(olderVersionReads(inFile())).toBe(false);

    const r = prepareWorkspacesDowngrade();
    expect(r).toMatchObject({ taken: ["team-x"], saved: 1, durable: true, plugins: false });
    expect(olderVersionReads(inFile())).toBe(true);
    expect(plain()).toBe(WITHOUT);
    expect(cfgText()).toContain("# the first team");
    expect(loadConfig().workspaces.map((w) => w.id)).toEqual(["team-x", "team-y"]);
    expect(side().rules).toEqual([{ id: "team-x", review_rules: RULES }]);
    expect(teamReviewRules("team-x")).toEqual({ error: true });
    expect(teamReviewRules("team-y")).toEqual({});
    expect(workspacesDowngradeHint()).toContain("1 workspace review rule is saved aside");

    const u = undoWorkspacesDowngrade();
    expect(u).toEqual({ none: false, restored: ["team-x"], skipped: [], durable: true });
    expect(teamReviewRules("team-x")).toEqual({ text: RULES });
    expect(existsSync(workspacesDowngradePath())).toBe(false);
    expect(workspacesDowngradeHint()).toBeUndefined();
    expect(loadConfig().workspaces).toEqual(before);
    expect(cfgText()).toContain("# our teams");
  });

  it("writes nothing when there is nothing to take, also without a config.yaml", () => {
    expect(prepareWorkspacesDowngrade()).toMatchObject({ taken: [], saved: 0 });
    expect(existsSync(cfgPath())).toBe(false);
    expect(existsSync(workspacesDowngradePath())).toBe(false);
    setCfg(WITHOUT);
    expect(prepareWorkspacesDowngrade().taken).toEqual([]);
    expect(plain()).toBe(WITHOUT);
    expect(existsSync(workspacesDowngradePath())).toBe(false);
  });

  it("a second prepare changes nothing", () => {
    setCfg(WITH);
    prepareWorkspacesDowngrade();
    const sideText = readFileSync(workspacesDowngradePath(), "utf8");
    expect(prepareWorkspacesDowngrade().taken).toEqual([]);
    expect(readFileSync(workspacesDowngradePath(), "utf8")).toBe(sideText);
    expect(plain()).toBe(WITHOUT);
  });

  it("an empty saved text is taken out too, but does not stop a run", () => {
    setCfg(`${BEFORE}    review_rules: ""\n${AFTER}`);
    expect(prepareWorkspacesDowngrade().taken).toEqual(["team-x"]);
    expect(olderVersionReads(inFile())).toBe(true);
    expect(savedTeamRuleIds().size).toBe(0);
    expect(teamReviewRules("team-x")).toEqual({});
    expect(undoWorkspacesDowngrade().restored).toEqual(["team-x"]);
    expect(loadConfig().workspaces[0]?.review_rules).toBe("");
  });

  it("reports the plugin reminder when config.yaml lists plugins", async () => {
    setCfg(`plugins:\n  - module: example-plugin\n${WITH}`);
    const lines: string[] = [];
    expect(await workspacesCommand({ positionals: ["downgrade"], values: {} }, { out: (l) => void lines.push(l) })).toBe(0);
    expect(lines.join("\n")).toContain("PLUGIN_API.md, Workspaces");
    expect(lines).toContain("took out review_rules of the workspace team-x");
  });
});

describe("failure paths of prepare", () => {
  it("a side file that cannot be written leaves config.yaml as it was", () => {
    setCfg(WITH);
    fail.nth = 1;
    expect(() => prepareWorkspacesDowngrade()).toThrow(/cannot be written/);
    expect(cfgText()).toBe(WITH);
    expect(existsSync(workspacesDowngradePath())).toBe(false);
    fail.nth = 0;
    expect(prepareWorkspacesDowngrade().taken).toEqual(["team-x"]);
  });

  it("a side file that cannot be flushed leaves config.yaml as it was, and a retry finishes the job", () => {
    setCfg(WITH);
    const flushed: string[] = [];
    expect(() => prepareWorkspacesDowngrade({ flush: () => { throw new Error("EIO"); } })).toThrow("EIO");
    expect(cfgText()).toBe(WITH);
    expect(teamReviewRules("team-x")).toEqual({ text: RULES });
    expect(prepareWorkspacesDowngrade({ flush: (p) => void flushed.push(p) }).taken).toEqual(["team-x"]);
    expect(flushed).toEqual([workspacesDowngradePath()]);
    expect(plain()).toBe(WITHOUT);
  });

  it("an existing side file is flushed again before config.yaml changes", () => {
    setCfg(WITH);
    expect(() => prepareWorkspacesDowngrade({ write: () => { throw new Error("EIO"); } })).toThrow("EIO");
    const flushed: string[] = [];
    prepareWorkspacesDowngrade({ flush: (p) => void flushed.push(p) });
    expect(flushed).toEqual([workspacesDowngradePath()]);
  });

  it("a config.yaml that cannot be written keeps the side file, config.yaml wins, and a second run finishes", () => {
    setCfg(WITH);
    expect(() => prepareWorkspacesDowngrade({ write: () => { throw new Error("EIO"); } })).toThrow("EIO");
    expect(cfgText()).toBe(WITH);
    expect(side().rules).toHaveLength(1);
    expect(teamReviewRules("team-x")).toEqual({ text: RULES });
    expect(prepareWorkspacesDowngrade().taken).toEqual(["team-x"]);
    expect(plain()).toBe(WITHOUT);
    expect(side().rules).toHaveLength(1);
  });

  it("a write that is not confirmed on disk is reported", () => {
    setCfg(WITH);
    expect(prepareWorkspacesDowngrade({ write: () => false })).toMatchObject({ taken: ["team-x"], durable: false });
    expect(side().rules).toHaveLength(1);
  });

  it("config.yaml that changed while the command ran is not written", () => {
    setCfg(WITH);
    let n = 0;
    const read = () => (++n === 1 ? WITH : `${WITH}# other\n`);
    const wrote: string[] = [];
    expect(() => prepareWorkspacesDowngrade({ read, write: (t) => (wrote.push(t), true) })).toThrow("changed while the command ran");
    expect(wrote).toEqual([]);
    expect(side().rules).toHaveLength(1);
  });

  it("a side file with other text for the workspace is never overwritten", () => {
    setCfg(WITH);
    prepareWorkspacesDowngrade();
    setCfg(`${BEFORE}    review_rules: other\n${AFTER}`);
    const sideText = readFileSync(workspacesDowngradePath(), "utf8");
    expect(() => prepareWorkspacesDowngrade()).toThrow(/--discard team-x/);
    expect(readFileSync(workspacesDowngradePath(), "utf8")).toBe(sideText);
    expect(cfgText()).toContain("review_rules: other");
  });

  it("an invalid config.yaml fails without quoting the file", () => {
    setCfg("workspaces: [unclosed\n  api_key: do-not-print-this\n");
    let message = "";
    try {
      prepareWorkspacesDowngrade();
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("nothing was changed");
    expect(message).not.toContain("do-not-print-this");
    expect(existsSync(workspacesDowngradePath())).toBe(false);
  });
});

describe("undo", () => {
  const twoSaved = () => {
    setCfg(`${BEFORE}${BLOCK}  - id: team-z\n    name: Z\n    review_rules: Z RULES\n${AFTER}`);
    prepareWorkspacesDowngrade();
  };

  it("skips a workspace that is gone or has other rules, keeps the entry and exits 1; --discard gives it up", async () => {
    twoSaved();
    setCfg(`${BEFORE}    review_rules: hand written\n${AFTER}`);
    const lines: string[] = [];
    const io = { out: (l: string) => void lines.push(l) };
    expect(await workspacesCommand({ positionals: ["downgrade-undo"], values: {} }, io)).toBe(1);
    expect(lines.join("\n")).toContain("skipped team-x: config.yaml has other review rules");
    expect(lines.join("\n")).toContain("skipped team-z: the workspace is not in config.yaml any more");
    expect(lines.join("\n")).toContain("--discard team-z");
    expect(cfgText()).toContain("review_rules: hand written");
    expect(side().rules.map((e) => e.id)).toEqual(["team-x", "team-z"]);

    expect(await workspacesCommand({ positionals: ["downgrade-undo"], values: { discard: "team-x" } }, io)).toBe(0);
    expect(side().rules.map((e) => e.id)).toEqual(["team-z"]);
    discardWorkspacesDowngradeEntry("team-z");
    expect(existsSync(workspacesDowngradePath())).toBe(false);
    expect(() => discardWorkspacesDowngradeEntry("team-z")).toThrow("no workspace downgrade is prepared");
  });

  it("an undo stopped half way is finished by the next one", () => {
    setCfg(WITH);
    prepareWorkspacesDowngrade();
    setCfg(WITH); // config.yaml written, the side file not updated
    expect(undoWorkspacesDowngrade()).toMatchObject({ restored: ["team-x"], skipped: [] });
    expect(existsSync(workspacesDowngradePath())).toBe(false);
    expect(cfgText()).toBe(WITH);
  });

  it("a failed update of the side file keeps config.yaml restored and the next run settles it", () => {
    twoSaved();
    setCfg(`${BEFORE}${AFTER}`); // team-z is gone, team-x is back without rules
    fail.nth = 1;
    expect(() => undoWorkspacesDowngrade()).toThrow(/cannot be written/);
    expect(parse(cfgText()).workspaces[0].review_rules).toBe(RULES);
    expect(side().rules).toHaveLength(2);
    fail.nth = 0;
    const r = undoWorkspacesDowngrade();
    expect(r.restored).toEqual(["team-x"]);
    expect(r.skipped.map((s) => s.id)).toEqual(["team-z"]);
    expect(side().rules.map((e) => e.id)).toEqual(["team-z"]);
  });

  it("keeps every entry while config.yaml is not confirmed on disk, and a retry removes them", () => {
    setCfg(WITH);
    prepareWorkspacesDowngrade();
    const r = undoWorkspacesDowngrade({ write: () => false });
    expect(r).toMatchObject({ restored: ["team-x"], durable: false });
    expect(side().rules).toHaveLength(1);
    expect(undoWorkspacesDowngrade()).toMatchObject({ restored: ["team-x"], durable: true });
    expect(existsSync(workspacesDowngradePath())).toBe(false);
  });

  it("an entry that is restored already is removed only when config.yaml can be flushed", () => {
    setCfg(WITH);
    prepareWorkspacesDowngrade();
    setCfg(WITH);
    expect(undoWorkspacesDowngrade({ flush: () => { throw new Error("EIO"); } })).toMatchObject({ durable: false });
    expect(side().rules).toHaveLength(1);
    const flushed: string[] = [];
    expect(undoWorkspacesDowngrade({ flush: (p) => void flushed.push(p) }).durable).toBe(true);
    expect(flushed).toEqual([cfgPath()]);
    expect(existsSync(workspacesDowngradePath())).toBe(false);
  });

  it("says so when nothing is prepared", async () => {
    const lines: string[] = [];
    expect(await workspacesCommand({ positionals: ["downgrade-undo"], values: {} }, { out: (l) => void lines.push(l) })).toBe(0);
    expect(lines).toEqual(["no workspace downgrade is prepared: nothing to undo"]);
  });
});

describe("the side file", () => {
  it("an unreadable side file stops the team lookup and still gives a hint", () => {
    writeFileSync(workspacesDowngradePath(), "{ not json");
    expect(teamReviewRules("team-x", { supplied: () => undefined, load: loadConfig })).toEqual({ error: true });
    expect(teamReviewRules("team-x")).toEqual({ error: true });
    expect(typeof workspacesDowngradeHint()).toBe("string");
  });

  it("is in the data catalogue", () => {
    expect(exactItem("workspaces-downgrade.json", "file")?.kind).toBe("essential");
    expect(matchItem("workspaces-downgrade.json", "file")?.kind).toBe("essential");
  });
});

// Durability of the saved rules: a failed flush or an unconfirmed write must keep them until a run confirms config.yaml (#2011 review).
describe("durability of the saved rules", () => {
  it("a config write that replaced the file but was not confirmed: the retry confirms config.yaml before it reports success", () => {
    setCfg(WITH);
    const r1 = prepareWorkspacesDowngrade({ write: (t) => { writeConfigFile(cfgPath(), t); return false; } });
    expect(r1).toMatchObject({ taken: ["team-x"], durable: false });
    expect(plain()).toBe(WITHOUT);
    const flushed: string[] = [];
    expect(prepareWorkspacesDowngrade({ flush: (p) => void flushed.push(p) })).toMatchObject({ taken: [], saved: 1, durable: true });
    expect(flushed).toEqual([cfgPath()]);
    expect(prepareWorkspacesDowngrade({ flush: () => { throw new Error("EIO"); } })).toMatchObject({ taken: [], saved: 1, durable: false });
    expect(side().rules).toHaveLength(1);
  });

  it("a side file replaced by undo that cannot be flushed: the error is reported, and the next run settles it", () => {
    setCfg(`${BEFORE}${BLOCK}  - id: team-z\n    name: Z\n    review_rules: Z RULES\n${AFTER}`);
    prepareWorkspacesDowngrade();
    setCfg(`${BEFORE}${AFTER}`); // team-z is gone from config.yaml, team-x is back without rules
    const failSide = (p: string) => {
      if (p.endsWith("workspaces-downgrade.json")) throw new Error("EIO");
    };
    expect(() => undoWorkspacesDowngrade({ flush: failSide })).toThrow("EIO");
    expect(parse(cfgText()).workspaces[0].review_rules).toBe(RULES);
    expect(side().rules.map((e) => e.id)).toEqual(["team-z"]);
    const r = undoWorkspacesDowngrade();
    expect(r.skipped.map((s) => s.id)).toEqual(["team-z"]);
    expect(side().rules.map((e) => e.id)).toEqual(["team-z"]);
  });

  it("removing the last entry is flushed, and a removal that cannot be confirmed is reported", () => {
    setCfg(WITH);
    prepareWorkspacesDowngrade();
    const dirs: string[] = [];
    expect(() => discardWorkspacesDowngradeEntry("team-x", (d) => { dirs.push(d); throw new Error("EIO"); })).toThrow(/could not be confirmed/);
    expect(dirs).toEqual([dirname(workspacesDowngradePath())]);
    expect(existsSync(workspacesDowngradePath())).toBe(false);
  });

  it("undo that removes the last entry flushes the folder, and a failed flush is reported", () => {
    setCfg(WITH);
    prepareWorkspacesDowngrade();
    const dirs: string[] = [];
    expect(() => undoWorkspacesDowngrade({ flushDir: (d) => { dirs.push(d); throw new Error("EIO"); } })).toThrow(/could not be confirmed/);
    expect(dirs).toEqual([dirname(workspacesDowngradePath())]);
    expect((parse(cfgText()) as { workspaces: { review_rules?: string }[] }).workspaces[0]?.review_rules).toBe(RULES);
    expect(existsSync(workspacesDowngradePath())).toBe(false);
  });

  it("undo with a folder flush that works reports durable", () => {
    setCfg(WITH);
    prepareWorkspacesDowngrade();
    const dirs: string[] = [];
    expect(undoWorkspacesDowngrade({ flushDir: (d) => void dirs.push(d) })).toMatchObject({ durable: true });
    expect(dirs).toEqual([dirname(workspacesDowngradePath())]);
  });

  it("config.yaml as a link: prepare and undo write the target and confirm it", () => {
    // the target lives in its own folder, outside the data folder
    const outside = mkdtempSync(join(tmpdir(), "workspaces-downgrade-link-"));
    try {
      const real = join(outside, "config.yaml");
      writeFileSync(real, WITH);
      symlinkSync(real, cfgPath());
      expect(prepareWorkspacesDowngrade()).toMatchObject({ taken: ["team-x"], durable: true });
      expect(parse(readFileSync(real, "utf8")).workspaces[0].review_rules).toBeUndefined();
      expect(undoWorkspacesDowngrade()).toMatchObject({ restored: ["team-x"], durable: true });
      expect(readFileSync(real, "utf8")).toContain("NO RAW SQL");
      expect(lstatSync(cfgPath()).isSymbolicLink()).toBe(true);
      expect(existsSync(workspacesDowngradePath())).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("the command syntax", () => {
  const out = { out: () => {} };
  it("checks the words before any file is read", async () => {
    const bad = [
      { positionals: [], values: {} },
      { positionals: ["nope"], values: {} },
      { positionals: ["downgrade"], values: { discard: "team-x" } },
      { positionals: ["downgrade", "extra"], values: {} },
      { positionals: ["downgrade-undo"], values: { other: "x" } },
      { positionals: ["downgrade-undo"], values: { discard: "Bad Id" } },
    ];
    for (const args of bad) await expect(workspacesCommand(args, out)).rejects.toThrow(/usage: scf workspaces/);
    expect(existsSync(workspacesDowngradePath())).toBe(false);
    expect(existsSync(cfgPath())).toBe(false);
  });

  it("prints that nothing was changed when no workspace has rules", async () => {
    const lines: string[] = [];
    expect(await workspacesCommand({ positionals: ["downgrade"], values: {} }, { out: (l) => void lines.push(l) })).toBe(0);
    expect(lines[0]).toContain("nothing was changed");
  });
});

describe("a plugin's workspace list (PLUGIN_API.md procedure)", () => {
  const fixturePath = resolve("tests/fixtures/plugins/workspace-rules-rollback.mjs");
  type Team = { review_rules?: string };
  const listOf = async (options: Record<string, unknown>): Promise<Team[]> => {
    const mod = (await import(pathToFileURL(fixturePath).href)) as { register: (api: unknown) => void };
    let store: { list: () => Team[] } | undefined;
    mod.register({ options, workspaces: (s: { list: () => Team[] }) => void (store = s) });
    return store ? store.list() : [];
  };

  it("the doc shows the tested example", () => {
    const doc = readFileSync(resolve("docs/PLUGIN_API.md"), "utf8");
    expect(doc).toContain(readFileSync(fixturePath, "utf8").trim());
  });

  it("with omit_review_rules the older version reads the list; without it, it does not", async () => {
    const omitted = await listOf({ omit_review_rules: true });
    expect(olderVersionReads(omitted)).toBe(true);
    expect(omitted.some((t) => "review_rules" in t)).toBe(false);
    const full = await listOf({});
    expect(olderVersionReads(full)).toBe(false);
    expect(full[0]?.review_rules).toBe("NO RAW SQL\n");
  });

  it("the real loader: the switch hides the team rules, removing it restores them", async () => {
    const off = await loadPlugins([{ module: fixturePath, options: { omit_review_rules: true } }], { blockedDirs: [] });
    try {
      expect(teamReviewRules("team-api")).toEqual({});
    } finally {
      off.dispose?.();
    }
    const on = await loadPlugins([{ module: fixturePath, options: {} }], { blockedDirs: [] });
    try {
      expect(teamReviewRules("team-api")).toEqual({ text: "NO RAW SQL\n" });
    } finally {
      on.dispose?.();
    }
  });
});
