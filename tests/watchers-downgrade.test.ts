import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RepoWatcherSchema } from "../src/config.js";
import { withAuthLock } from "../src/auth/store.js";
import { writeBundle } from "../src/data/bundle.js";
import { exactItem, matchItem } from "../src/data/catalogue.js";
import { rewriteWatchersDowngrade } from "../src/data/import-rewrite.js";
import { DEFAULT_SELECTION } from "../src/data/selection.js";
import { readTar } from "../src/data/tar.js";
import { addRepoWatcher, listRepoWatchers, previewRepoWatcher, removeOrphanWatchers, removeRepoWatcher, repoWatchersPath, storedEntryOf, undoProblems, undoWatcherChange, updateRepoWatcher, type StoredWatcher } from "../src/repos/watchers.js";
import { listSettingBackups } from "../src/repos/setting-backups.js";
import {
  discardWatchersDowngradeEntry, prepareWatchersDowngrade, undoWatchersDowngrade, watchersCommand, watchersDowngradeHint,
} from "../src/repos/watchers-downgrade.js";
import { NEWER_WATCHER_OPTIONS, NEWER_WATCHER_SOURCES, watchersDowngradePath } from "../src/repos/watchers-newer.js";
import { OLD_WATCHER_KEYS, OldRepoWatchersFileSchema } from "./fixtures/repo-watchers-schema-before-1732.js";

// A write or a removal that fails on purpose: `fail.file` names the file (by its last path part) and `fail.nth` which write of it throws.
const fail = vi.hoisted(() => ({ file: "", nth: 0, seen: 0, rm: "" }));
vi.mock("../src/auth/store.js", async (orig) => {
  const real = await orig<typeof import("../src/auth/store.js")>();
  return {
    ...real,
    writeJsonFile: (path: string, data: unknown, before?: (tmp: string) => void) => {
      if (fail.file && path.endsWith(fail.file) && ++fail.seen === fail.nth) throw new real.StoreError("cannot-write", path, "cannot be written (ENOSPC)");
      real.writeJsonFile(path, data, before);
    },
  };
});
// rmSync is not reached by the mock above: a removal of the side file can fail too
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  return {
    ...real,
    rmSync: (path: Parameters<typeof real.rmSync>[0], options?: Parameters<typeof real.rmSync>[1]) => {
      if (fail.rm && String(path).endsWith(fail.rm)) throw Object.assign(new Error("EIO: the file cannot be removed"), { code: "EIO" });
      real.rmSync(path, options);
    },
  };
});

const R1 = randomUUID();
const R2 = randomUUID();
const SIDE = "repo-watchers-downgrade.json";
const REPOS = () => [R1, R2];

let home: string;
let saved: string | undefined;

const mainText = () => readFileSync(repoWatchersPath(), "utf8");
const sideText = () => readFileSync(watchersDowngradePath(), "utf8");
const side = () => JSON.parse(sideText()) as { version: number; prepared: string; watchers: { repoId: string; id: string }[]; options: { repoId: string; id: string; base: Record<string, unknown>; values: Record<string, unknown> }[] };
const byId = (list: StoredWatcher[]) => [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
/** Writes repo-watchers.json the way the older version does (no check of the newer fields). */
const olderVersionWrites = (list: Record<string, unknown>[]) => writeFileSync(repoWatchersPath(), JSON.stringify({ version: 1, watchers: list }, null, 2));
const stamp = (path: string) => `${statSync(path).ino}:${statSync(path).mtimeMs}`;
const fileOf = (name: string) => join(home, name);
const noFail = () => {
  fail.file = "";
  fail.nth = 0;
  fail.seen = 0;
  fail.rm = "";
};
/** pr-review watchers p1 (R1) and p2 (R2), a connectors watcher c1 (R1) and plain issues watchers i1 (R1) and i2 (R2). */
function seed() {
  addRepoWatcher(R1, { id: "i1" });
  addRepoWatcher(R1, { id: "p1", source: "pr-review", max_reviews_per_day: 5 });
  addRepoWatcher(R1, { id: "c1", connectors: ["docs"], every: "7m" });
  addRepoWatcher(R2, { id: "p2", source: "pr-review" });
  addRepoWatcher(R2, { id: "i2", every: "20m" });
}

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "watchers-downgrade-"));
  process.env.FACTORY_HOME = home;
  noFail();
});
afterEach(() => {
  noFail();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("the older reader", () => {
  it("rejects a file with a pr-review watcher or connectors, and reads it after prepare, with every watcher that is left", () => {
    seed();
    const issues = listRepoWatchers().filter((w) => w.source !== "pr-review");
    expect(OldRepoWatchersFileSchema.safeParse(JSON.parse(mainText())).success).toBe(false);
    prepareWatchersDowngrade();
    const read = OldRepoWatchersFileSchema.safeParse(JSON.parse(mainText()));
    expect(read.success).toBe(true);
    expect(read.data?.watchers).toHaveLength(issues.length);
  });

  it("rejects connectors alone", () => {
    addRepoWatcher(R1, { id: "c", connectors: ["docs"] });
    expect(OldRepoWatchersFileSchema.safeParse(JSON.parse(mainText())).success).toBe(false);
  });

  it("guard: the keys and sources the current schema has beyond the older one are exactly the lists in watchers-newer.ts", () => {
    const newerKeys = Object.keys(RepoWatcherSchema.shape).filter((k) => !OLD_WATCHER_KEYS.includes(k));
    expect(newerKeys.sort((a, b) => a.localeCompare(b))).toEqual([...NEWER_WATCHER_OPTIONS].sort((a, b) => a.localeCompare(b)));
    const sources = RepoWatcherSchema.shape.source.unwrap().options.filter((s) => !["issues", "pr-feedback", "ci-failures", "schedule"].includes(s));
    expect(sources).toEqual([...NEWER_WATCHER_SOURCES]);
  });
});

describe("prepareWatchersDowngrade", () => {
  it("moves the pr-review watchers whole, strips the newer options and leaves every other watcher as it is", () => {
    seed();
    const before = listRepoWatchers();
    const r = prepareWatchersDowngrade(new Date("2026-12-27T10:00:00.000Z"));
    expect(r.watchers.map((w) => w.id)).toEqual(["p1", "p2"]);
    expect(r.options).toEqual([{ repoId: R1, id: "c1", keys: ["connectors"] }]);
    expect(r.saved).toBe(3);
    const after = listRepoWatchers();
    expect(after.map((w) => w.id)).toEqual(["i1", "c1", "i2"]);
    for (const id of ["i1", "i2"]) expect(after.find((w) => w.id === id)).toEqual(before.find((w) => w.id === id));
    expect(after.find((w) => w.id === "c1")).toEqual({ ...before.find((w) => w.id === "c1"), connectors: undefined });
    expect(after.find((w) => w.id === "c1")).not.toHaveProperty("connectors");
    const s = side();
    expect(s.prepared).toBe("2026-12-27T10:00:00.000Z");
    expect(s.watchers).toEqual(before.filter((w) => w.source === "pr-review"));
    expect(s.options).toEqual([{ repoId: R1, id: "c1", base: after.find((w) => w.id === "c1"), values: { connectors: ["docs"] } }]);
    expect(statSync(watchersDowngradePath()).mode & 0o777).toBe(0o600);
  });

  it("writes nothing when there is nothing to take, and when everything was taken already", () => {
    addRepoWatcher(R1, { id: "plain" });
    const first = stamp(repoWatchersPath());
    expect(prepareWatchersDowngrade()).toEqual({ watchers: [], options: [], saved: 0 });
    expect(existsSync(watchersDowngradePath())).toBe(false);
    expect(stamp(repoWatchersPath())).toBe(first);

    seed();
    prepareWatchersDowngrade();
    const [m, s] = [stamp(repoWatchersPath()), stamp(watchersDowngradePath())];
    const again = prepareWatchersDowngrade();
    expect(again).toEqual({ watchers: [], options: [], saved: 3 });
    expect([stamp(repoWatchersPath()), stamp(watchersDowngradePath())]).toEqual([m, s]);
  });

  it("an interrupted prepare loses nothing: the side file is written first, a second run finishes it, undo restores every watcher once", () => {
    seed();
    const original = listRepoWatchers();
    const text = mainText();
    fail.file = "repo-watchers.json";
    fail.nth = 1;
    expect(() => prepareWatchersDowngrade()).toThrow(/cannot be written/);
    expect(existsSync(watchersDowngradePath())).toBe(true);
    expect(mainText()).toBe(text);
    noFail();
    prepareWatchersDowngrade();
    const ids = [...side().watchers.map((w) => w.id), ...side().options.map((o) => o.id)];
    expect(ids.sort((a, b) => a.localeCompare(b))).toEqual(["c1", "p1", "p2"]);
    expect(OldRepoWatchersFileSchema.safeParse(JSON.parse(mainText())).success).toBe(true);
    expect(undoWatchersDowngrade(REPOS).skipped).toEqual([]);
    expect(byId(listRepoWatchers())).toEqual(byId(original));
    expect(existsSync(watchersDowngradePath())).toBe(false);
  });

  it("refuses a side entry that differs from the current watcher, and writes nothing", () => {
    seed();
    prepareWatchersDowngrade();
    olderVersionWrites([...listRepoWatchers(), { repoId: R1, id: "p1", source: "pr-review", every: "9m" }]);
    const files = [mainText(), sideText()];
    expect(() => prepareWatchersDowngrade()).toThrow(/different watcher with the id p1/);
    expect([mainText(), sideText()]).toEqual(files);
  });
});

describe("undoWatchersDowngrade", () => {
  it("says so when nothing is prepared", () => {
    expect(undoWatchersDowngrade(REPOS)).toEqual({ none: true, restored: [], skipped: [] });
    expect(() => discardWatchersDowngradeEntry("p1")).toThrow("no watcher downgrade is prepared");
  });

  it("restores the watchers and options, lists them and removes the side file", () => {
    seed();
    const original = listRepoWatchers();
    prepareWatchersDowngrade();
    const r = undoWatchersDowngrade(REPOS);
    expect(r.none).toBe(false);
    expect(r.skipped).toEqual([]);
    expect(r.restored).toEqual([{ repoId: R1, id: "p1" }, { repoId: R2, id: "p2" }, { repoId: R1, id: "c1", keys: ["connectors"] }]);
    expect(byId(listRepoWatchers())).toEqual(byId(original));
    expect(existsSync(watchersDowngradePath())).toBe(false);
  });

  it("a failed rewrite of the side file (with a conflict kept) is finished by a second undo, each watcher once", () => {
    seed();
    prepareWatchersDowngrade();
    olderVersionWrites([...listRepoWatchers(), { repoId: R2, id: "p2", source: "issues" }]);
    fail.file = SIDE;
    fail.nth = 1;
    expect(() => undoWatchersDowngrade(REPOS)).toThrow(/cannot be written/);
    expect(listRepoWatchers().filter((w) => w.id === "p1")).toHaveLength(1); // the main file was written first
    noFail();
    const r = undoWatchersDowngrade(REPOS);
    expect(r.skipped.map((s) => s.id)).toEqual(["p2"]);
    expect(r.restored.map((w) => w.id)).toEqual(["p1", "c1"]);
    for (const id of ["p1", "c1", "p2"]) expect(listRepoWatchers().filter((w) => w.id === id), id).toHaveLength(1);
    expect(side().watchers.map((w) => w.id)).toEqual(["p2"]);
    expect(side().options).toEqual([]);
  });

  it("a failed removal of the side file after the main file was restored is retried by a second undo", () => {
    seed();
    prepareWatchersDowngrade();
    fail.rm = SIDE;
    expect(() => undoWatchersDowngrade(REPOS)).toThrow(/cannot be removed/);
    expect(existsSync(watchersDowngradePath())).toBe(true);
    expect(listRepoWatchers().map((w) => w.id).sort((a, b) => a.localeCompare(b))).toEqual(["c1", "i1", "i2", "p1", "p2"]);
    noFail();
    const r = undoWatchersDowngrade(REPOS);
    expect(r.skipped).toEqual([]);
    expect(r.restored).toHaveLength(3);
    expect(listRepoWatchers()).toHaveLength(5);
    expect(listRepoWatchers().find((w) => w.id === "c1")?.connectors).toEqual(["docs"]);
    expect(existsSync(watchersDowngradePath())).toBe(false);
  });

  it("an id the older version has taken is reported and kept, the other watcher is not changed, and discard gives it up", () => {
    seed();
    prepareWatchersDowngrade();
    olderVersionWrites([...listRepoWatchers(), { repoId: R1, id: "p1", source: "issues", every: "15m" }]);
    const mine = listRepoWatchers().find((w) => w.id === "p1");
    const r = undoWatchersDowngrade(REPOS);
    expect(r.skipped).toEqual([{ id: "p1", why: "the id is used by another watcher now" }]);
    expect(listRepoWatchers().find((w) => w.id === "p1")).toEqual(mine);
    expect(listRepoWatchers().find((w) => w.id === "p2")?.source).toBe("pr-review");
    expect(side().watchers.map((w) => w.id)).toEqual(["p1"]);
    expect(() => discardWatchersDowngradeEntry("nope")).toThrow("no entry for the watcher nope");
    discardWatchersDowngradeEntry("p1");
    expect(existsSync(watchersDowngradePath())).toBe(false);
  });

  it("an id of a watcher in config.yaml counts as taken", () => {
    seed();
    prepareWatchersDowngrade();
    writeFileSync(fileOf("config.yaml"), "watchers:\n  - id: p2\n    source: monitor\n");
    const r = undoWatchersDowngrade(REPOS);
    expect(r.skipped.map((s) => s.id)).toEqual(["p2"]);
    expect(listRepoWatchers().some((w) => w.id === "p2")).toBe(false);
  });

  it("a malformed config.yaml stops the undo before either file is written", () => {
    seed();
    prepareWatchersDowngrade();
    const main = mainText();
    const side0 = sideText();
    writeFileSync(fileOf("config.yaml"), "watchers:\n  - id: [unclosed\n");
    expect(() => undoWatchersDowngrade(REPOS)).toThrow();
    expect(mainText()).toBe(main);
    expect(sideText()).toBe(side0);
    expect(existsSync(watchersDowngradePath())).toBe(true);
  });

  it("a whole watcher of a missing repository is kept, so the orphan cleanup at start has nothing to delete", () => {
    seed();
    prepareWatchersDowngrade();
    const r = undoWatchersDowngrade(() => [R1]); // R2 was deleted in the meantime
    expect(r.skipped).toEqual([{ id: "p2", why: "its repository is not connected any more" }]);
    expect(side().watchers.map((w) => w.id)).toEqual(["p2"]);
    expect(removeOrphanWatchers(() => [R1])).toEqual([expect.objectContaining({ id: "i2" })]); // only the watcher that was stored for R2
    expect(listRepoWatchers().some((w) => w.id === "p2")).toBe(false);
    expect(side().watchers.map((w) => w.id)).toEqual(["p2"]);
  });

  it("options go back only onto the watcher they came from", () => {
    seed();
    prepareWatchersDowngrade();
    // re-created with the same repository and id, but other settings
    olderVersionWrites(listRepoWatchers().map((w) => (w.id === "c1" ? { ...w, every: "9m" } : w)));
    const changed = listRepoWatchers().find((w) => w.id === "c1");
    let r = undoWatchersDowngrade(REPOS);
    expect(r.skipped.map((s) => s.id)).toEqual(["c1"]);
    expect(listRepoWatchers().find((w) => w.id === "c1")).toEqual(changed);
    expect(side().options).toHaveLength(1);
    // the watcher is gone
    olderVersionWrites(listRepoWatchers().filter((w) => w.id !== "c1"));
    r = undoWatchersDowngrade(REPOS);
    expect(r.skipped).toEqual([{ id: "c1", why: "the watcher does not exist any more" }]);
    expect(listRepoWatchers().some((w) => w.id === "c1")).toBe(false);
  });

  it("another value of the option is a conflict, and the same value counts as restored already", () => {
    seed();
    prepareWatchersDowngrade();
    const c1 = listRepoWatchers().find((w) => w.id === "c1")!;
    olderVersionWrites(listRepoWatchers().map((w) => (w.id === "c1" ? { ...w, connectors: ["other"] } : w)));
    let r = undoWatchersDowngrade(REPOS);
    expect(r.skipped.map((s) => s.id)).toEqual(["c1"]);
    expect(listRepoWatchers().find((w) => w.id === "c1")?.connectors).toEqual(["other"]);
    olderVersionWrites(listRepoWatchers().map((w) => (w.id === "c1" ? { ...c1, connectors: ["docs"] } : w)));
    r = undoWatchersDowngrade(REPOS);
    expect(r.skipped).toEqual([]);
    expect(r.restored.map((w) => w.id)).toContain("c1");
    expect(existsSync(watchersDowngradePath())).toBe(false);
  });

  it("an entry that this version cannot parse is reported and kept", () => {
    seed();
    prepareWatchersDowngrade();
    const s = side();
    writeFileSync(watchersDowngradePath(), JSON.stringify({ ...s, watchers: s.watchers.map((w) => (w.id === "p1" ? { ...w, every: 5 } : w)) }));
    const r = undoWatchersDowngrade(REPOS);
    expect(r.skipped).toEqual([{ id: "p1", why: "the saved watcher is not valid for this version" }]);
    expect(listRepoWatchers().some((w) => w.id === "p1")).toBe(false);
  });

  it("discard removes both kinds of entry of an id, and the file with the last one", () => {
    seed();
    prepareWatchersDowngrade();
    discardWatchersDowngradeEntry("c1");
    expect(side().options).toEqual([]);
    discardWatchersDowngradeEntry("p1");
    discardWatchersDowngradeEntry("p2");
    expect(existsSync(watchersDowngradePath())).toBe(false);
  });
});

describe("while the side file exists", () => {
  const BACKUP = { by: "test" };
  it("refuses to bring in a pr-review watcher or a newer option, with a sentence that names downgrade-undo", () => {
    seed();
    prepareWatchersDowngrade();
    const refused = (fn: () => unknown) => expect(fn).toThrow(expect.objectContaining({ name: "RepoWatcherError", code: "bad-watcher", message: expect.stringContaining("scf watchers downgrade-undo") }));
    refused(() => addRepoWatcher(R1, { id: "new", source: "pr-review" }));
    refused(() => addRepoWatcher(R1, { id: "new", connectors: ["docs"] }));
    refused(() => updateRepoWatcher(R1, "i1", { source: "pr-review" }));
    refused(() => updateRepoWatcher(R1, "i1", { connectors: ["docs"] }));
    const preview = previewRepoWatcher(R1, { kind: "add", input: { id: "new", source: "pr-review" } });
    expect(preview.ok).toBe(false);
    expect(preview.problems[0]?.message).toContain("scf watchers downgrade-undo");
    expect(listRepoWatchers().some((w) => w.id === "new")).toBe(false);
    // what the older version reads is still allowed
    expect(addRepoWatcher(R1, { id: "issues-ok", source: "issues" }).id).toBe("issues-ok");
    expect(updateRepoWatcher(R1, "i1", { every: "30m" }).changed).toEqual(["every"]);
  });

  it("still lets a watcher left behind by an interrupted prepare be disabled, and a newer option be removed", () => {
    seed();
    fail.file = "repo-watchers.json";
    fail.nth = 1;
    expect(() => prepareWatchersDowngrade()).toThrow(/cannot be written/);
    noFail();
    expect(updateRepoWatcher(R1, "p1", { enabled: false }).watcher.enabled).toBe(false);
    expect(updateRepoWatcher(R1, "p1", { max_reviews_per_day: null }).changed).toEqual(["max_reviews_per_day"]);
  });

  it("works again after the undo", () => {
    seed();
    prepareWatchersDowngrade();
    undoWatchersDowngrade(REPOS);
    expect(addRepoWatcher(R1, { id: "again", source: "pr-review" }).source).toBe("pr-review");
  });

  it("refuses to undo a backup that would restore a pr-review watcher, and the backups list says the same", () => {
    addRepoWatcher(R1, { id: "gone", source: "pr-review" }, { backup: BACKUP });
    addRepoWatcher(R1, { id: "p1", source: "pr-review" });
    removeRepoWatcher(R1, "gone", BACKUP);
    const removal = listSettingBackups({}, storedEntryOf()).find((b) => b.action === "remove")!;
    expect(undoProblems()(removal)).toBeUndefined(); // before the downgrade it may be undone
    prepareWatchersDowngrade();
    const problem = undoProblems()(removal);
    expect(problem).toContain("scf watchers downgrade-undo");
    expect(() => undoWatcherChange(removal.id, BACKUP)).toThrow(expect.objectContaining({ name: "RepoWatcherError", message: problem }));
    expect(listRepoWatchers().some((w) => w.id === "gone")).toBe(false);
  });
});

describe("watchersDowngradeHint", () => {
  it("is undefined without a side file and names the command with one, also when it is damaged", () => {
    expect(watchersDowngradeHint()).toBeUndefined();
    seed();
    prepareWatchersDowngrade();
    expect(watchersDowngradeHint()).toContain("scf watchers downgrade-undo");
    writeFileSync(watchersDowngradePath(), "not json");
    expect(watchersDowngradeHint()).toContain("scf watchers downgrade-undo");
  });
});

describe("the data catalogue and the import", () => {
  it("lists the side file as essential, and a bundle without state still includes it", async () => {
    expect(exactItem(SIDE, "file")?.kind).toBe("essential");
    expect(matchItem(SIDE, "file")?.kind).toBe("essential");
    seed();
    prepareWatchersDowngrade();
    const outDir = mkdtempSync(join(tmpdir(), "watchers-downgrade-out-"));
    const out = join(outDir, "bundle.tar");
    try {
      await writeBundle({ home, out, selection: { ...DEFAULT_SELECTION, state: false }, stateIncluded: false, now: Date.now(), foundry: { version: "1", commit: null }, host: "box" });
      const paths: string[] = [];
      for await (const m of readTar(createReadStream(out), { keep: () => true })) paths.push(m.path);
      expect(paths).toContain(`data/${SIDE}`);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("rewriteWatchersDowngrade drops the entries of dropped repositories, and leaves other bytes alone", () => {
    const bytes = Buffer.from(JSON.stringify({ version: 1, prepared: "x", watchers: [{ repoId: R1, id: "a" }, { repoId: R2, id: "b" }], options: [{ repoId: R2, id: "c" }, { repoId: R1, id: "d" }] }));
    const out = JSON.parse(rewriteWatchersDowngrade(bytes, new Set([R2])).toString("utf8")) as { watchers: { id: string }[]; options: { id: string }[]; prepared: string };
    expect(out.watchers.map((w) => w.id)).toEqual(["a"]);
    expect(out.options.map((o) => o.id)).toEqual(["d"]);
    expect(out.prepared).toBe("x");
    expect(rewriteWatchersDowngrade(bytes, new Set())).toBe(bytes);
    const text = Buffer.from("not json");
    expect(rewriteWatchersDowngrade(text, new Set([R2]))).toBe(text);
  });
});

describe("scf watchers downgrade and downgrade-undo", () => {
  const run = async (positionals: string[], values: Record<string, unknown> = {}, repos = REPOS) => {
    const lines: string[] = [];
    const code = await watchersCommand({ positionals, values }, { out: (l) => void lines.push(l) }, repos);
    return { code, lines };
  };

  it("prints what was taken out and put back, and exits 1 when an entry was skipped", async () => {
    seed();
    const down = await run(["downgrade"]);
    expect(down.code).toBe(0);
    expect(down.lines.slice(0, 3)).toEqual(["took out the pr-review watcher p1", "took out the pr-review watcher p2", "took out connectors of the watcher c1"]);
    expect((await run(["downgrade"])).lines[0]).toContain("nothing was changed");
    olderVersionWrites([...listRepoWatchers(), { repoId: R2, id: "p2", source: "issues" }]);
    const up = await run(["downgrade-undo"]);
    expect(up.code).toBe(1);
    expect(up.lines).toEqual([
      "put back the pr-review watcher p1",
      "put back connectors of the watcher c1",
      "skipped p2: the id is used by another watcher now (to give up this entry: scf watchers downgrade-undo --discard p2)",
    ]);
    const gone = await run(["downgrade-undo"], { discard: "p2" });
    expect(gone).toEqual({ code: 0, lines: ["discarded the entry of the watcher p2"] });
    expect(await run(["downgrade-undo"])).toEqual({ code: 0, lines: ["no watcher downgrade is prepared: nothing to undo"] });
  });

  it("checks the syntax before it reads or writes anything", async () => {
    seed();
    const text = mainText();
    await expect(run(["downgrade", "x"])).rejects.toThrow("takes no operands");
    await expect(run(["downgrade"], { discard: "x" })).rejects.toThrow("unexpected option --discard");
    await expect(run(["downgrade-undo"], { discard: "bad id" })).rejects.toThrow("--discard needs a watcher id");
    await expect(run(["downgrade-undo"], { discard: "" })).rejects.toThrow("--discard needs a watcher id");
    await expect(run(["other"])).rejects.toThrow("usage: scf watchers downgrade");
    await expect(run([])).rejects.toThrow("usage: scf watchers downgrade");
    expect(mainText()).toBe(text);
    expect(existsSync(watchersDowngradePath())).toBe(false);
  });
});

describe("the lock", () => {
  it("is taken by the commands: a caller inside the lock cannot start them", () => {
    seed();
    expect(() => withAuthLock(() => prepareWatchersDowngrade())).toThrow("withAuthLock is not re-entrant");
  });
});
