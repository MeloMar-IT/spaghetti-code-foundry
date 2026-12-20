import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_PATH, readConfigText, writeConfigFile } from "../src/config.js";
import type { Redactor } from "../src/credentials/redact.js";
import {
  CONFIG_BACKUPS_MAX, ConfigMovedError, configBackupsPath, configChangesToKeep, isConfigBackupError, listConfigBackups, planConfigUndo, shownConfigBackups, storedKeysOfUndo,
  writeSettingsFile, type ConfigBackup, type SettingsWrite,
} from "../src/settings/config-backups.js";

/** Knows one stored (fake) value. */
const redactor: Redactor = {
  find: (text: string) => {
    const at = text.indexOf("fake-stored-value");
    return at < 0 ? [] : [{ start: at, end: at + "fake-stored-value".length }];
  },
} as Redactor;

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "config-backups-"));
  process.env.FACTORY_HOME = home;
  writeFileSync(CONFIG_PATH(), "v0\n");
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

let version = 0;
/** A save of the settings `before` to `after` onto the file as it is now. */
const change = (before: object, after: object, over: Partial<SettingsWrite> = {}) => {
  const nextText = over.nextText ?? `v${++version}\n`;
  return writeSettingsFile({
    meta: { by: "u1", redactor }, action: "change", source: "settings", before, after, currentText: readConfigText(), nextText,
    write: () => writeFileSync(CONFIG_PATH(), nextText), ...over,
  });
};
const file = () => readFileSync(configBackupsPath(), "utf8");
const backup = (over: Partial<ConfigBackup>): ConfigBackup => ({ id: "b1", at: "2026-12-01T00:00:00.000Z", by: "u1", kind: "config", source: "settings", action: "change", changes: [], ...over });

describe("configChangesToKeep", () => {
  it("keeps the changed leaves, and a key on one side only as a whole", () => {
    expect(configChangesToKeep(
      { a: 1, n: { x: 1, y: 2 }, off: true, list: [1], usage: { prices: {} }, gone: { deep: { v: 1 } } },
      { a: 2, n: { x: 1, y: 3 }, list: [2, 3], usage: { prices: { m: { in: 1 } } }, gone: { deep: {} }, empty: {} },
    )).toEqual([
      { path: ["a"], before: 1, after: 2 },
      { path: ["empty"], after: {} },
      { path: ["gone", "deep", "v"], before: 1 },
      { path: ["list"], before: [1], after: [2, 3] },
      { path: ["n", "y"], before: 2, after: 3 },
      { path: ["off"], before: true },
      { path: ["usage", "prices", "m"], after: { in: 1 } },
    ]);
  });

  it("finds nothing when the settings are the same", () => {
    expect(configChangesToKeep({ a: 1, b: undefined }, { a: 1 })).toEqual([]);
  });
});

describe("writing with a backup", () => {
  it("keeps the backup of a change that replaced the file but could not be confirmed on disk", () => {
    let durable: boolean | undefined;
    const syncDir = () => {
      throw Object.assign(new Error("io"), { code: "EIO" });
    };
    change({ concurrency: 1 }, { concurrency: 2 }, {
      nextText: "after\n",
      write: () => {
        durable = writeConfigFile(CONFIG_PATH(), "after\n", { syncDir });
      },
    });
    expect(durable).toBe(false);
    expect(readFileSync(CONFIG_PATH(), "utf8")).toBe("after\n");
    const [b] = listConfigBackups();
    expect(b).toMatchObject({ changes: [{ path: ["concurrency"], before: 1, after: 2 }] });
    expect(b!.pending).toBeUndefined();
  });

  it("keeps who, why and the values, in a file of mode 0600", () => {
    change({ concurrency: 1 }, { concurrency: 2 }, { meta: { by: "u1", reason: "  slower\nfake-stored-value ", redactor } });
    const [b] = listConfigBackups();
    expect(b).toMatchObject({ by: "u1", source: "settings", action: "change", reason: "slower [redacted]", changes: [{ path: ["concurrency"], before: 1, after: 2 }] });
    expect(b!.pending).toBeUndefined();
    expect(statSync(configBackupsPath()).mode & 0o777).toBe(0o600);
  });

  it("writes no entry without an effective change", () => {
    change({ a: 1 }, { a: 1 });
    expect(listConfigBackups()).toEqual([]);
  });

  it("never holds a secret: masked, stored, or inside an unchanged part of a changed list", () => {
    const watcher = { id: "w", every: "5m", agent_env: { X: "fake-unknown-value" } };
    change(
      { notify: { slack_webhook: "https://example.invalid/old" }, name: "a", watchers: [watcher] },
      { notify: { slack_webhook: "https://example.invalid/new" }, name: "fake-stored-value", watchers: [{ ...watcher, every: "10m" }] },
    );
    expect(file()).not.toContain("example.invalid");
    expect(file()).not.toContain("fake-stored-value");
    expect(file()).not.toContain("fake-unknown-value");
    const [b] = listConfigBackups();
    expect(b!.withheld).toBe(true);
    expect(b!.changes).toEqual([
      { path: ["name"], withheld: true },
      { path: ["notify", "slack_webhook"], withheld: true },
      { path: ["watchers"], withheld: true },
    ]);
  });

  it("keeps no entry when the write of config.yaml fails", () => {
    expect(() => change({ a: 1 }, { a: 2 }, { write: () => { throw new Error("full disk"); } })).toThrow("full disk");
    expect(shownConfigBackups()).toEqual([]);
    expect(JSON.parse(file()).backups).toEqual([]);
  });

  it("keeps the backup when what runs after the write throws", () => {
    expect(() => change({ a: 1 }, { a: 2 }, { afterWrite: () => { throw new Error("audit"); } })).toThrow("audit");
    expect(listConfigBackups()).toHaveLength(1);
  });

  it.each([
    ["a write with no effective change", () => change({ a: 2 }, { a: 2 })],
    ["a write by something else", () => writeFileSync(CONFIG_PATH(), "by hand\n")],
  ])("still lists a change whose completion failed, after %s", (_name, next) => {
    change({ a: 1 }, { a: 2 }, { write: () => { writeFileSync(CONFIG_PATH(), "new\n"); mkdirSync(`${configBackupsPath()}.tmp`); }, nextText: "new\n" });
    expect(JSON.parse(file()).backups[0].pending).toBe(true);
    rmSync(`${configBackupsPath()}.tmp`, { recursive: true });
    next();
    expect(listConfigBackups().map((b) => b.changes[0]!.after)).toEqual([2]);
  });

  /** Leaves the files as a process leaves them that dies in the write of config.yaml, before or after the file is replaced. */
  const dieInWrite = (nextText: string, replaced: boolean) => {
    let onDisk = "";
    expect(() => change({ a: 1 }, { a: 2 }, {
      nextText,
      write: () => {
        onDisk = file();
        throw new Error("killed");
      },
    })).toThrow("killed");
    writeFileSync(configBackupsPath(), onDisk);
    if (replaced) writeFileSync(CONFIG_PATH(), nextText);
  };

  it("never completes an interrupted save by a later save that gives the same text", () => {
    dieInWrite("a: 2\n", false);
    expect(shownConfigBackups()).toEqual([]);
    change({ a: 1 }, { a: 3 }, { nextText: "a: 3\n" });
    change({ a: 3 }, { a: 2 }, { nextText: "a: 2\n" });
    expect(listConfigBackups().map((b) => [b.changes[0]!.before, b.changes[0]!.after])).toEqual([[3, 2], [1, 3]]);
  });

  it("completes a save that was interrupted after config.yaml was replaced, and keeps it", () => {
    dieInWrite("a: 2\n", true);
    change({ a: 2 }, { a: 3 }, { nextText: "a: 3\n" });
    expect(listConfigBackups().map((b) => [b.changes[0]!.before, b.changes[0]!.after])).toEqual([[2, 3], [1, 2]]);
  });

  it("saves nothing when the backup cannot be written", () => {
    mkdirSync(`${configBackupsPath()}.tmp`);
    let caught: unknown;
    try {
      change({ a: 1 }, { a: 2 });
    } catch (e) {
      caught = e;
    }
    expect(isConfigBackupError(caught)).toBe(true);
    expect(readConfigText()).toBe("v0\n");
  });

  it("refuses a change built on a text that is no longer the file", () => {
    writeFileSync(CONFIG_PATH(), "newer\n");
    expect(() => change({ a: 1 }, { a: 2 }, { currentText: "v0\n" })).toThrow(ConfigMovedError);
    expect(readConfigText()).toBe("newer\n");
  });

  it("drops the oldest beyond the cap", () => {
    const old = Array.from({ length: CONFIG_BACKUPS_MAX }, (_, i) => backup({ id: `old${i}` }));
    writeFileSync(configBackupsPath(), JSON.stringify({ version: 1, backups: old }));
    change({ a: 1 }, { a: 2 });
    const all = listConfigBackups();
    expect(all).toHaveLength(CONFIG_BACKUPS_MAX);
    expect(all.at(-1)!.id).toBe("old1");
    expect(listConfigBackups(3)).toHaveLength(3);
  });
});

describe("planConfigUndo", () => {
  const added = backup({ changes: [{ path: ["usage", "prices", "m"], after: { in: 1 } }, { path: ["n", "v"], before: 5 }, { path: ["c"], before: 1, after: 2 }] });
  const now = { usage: { prices: { m: { in: 1 }, later: { in: 2 } } }, n: {}, c: 2 };

  it("sets the values back, removes what was added and keeps later additions", () => {
    expect(planConfigUndo(now, added, [added], {})).toEqual({ usage: { prices: { later: { in: 2 } } }, n: { v: 5 }, c: 1 });
    expect(now.c).toBe(2);
  });

  it("removes an added empty mapping", () => {
    expect(planConfigUndo({ e: {}, k: 1 }, backup({ changes: [{ path: ["e"], after: {} }] }), [], {})).toEqual({ k: 1 });
  });

  it("refuses a withheld, an undone and a stale change", () => {
    expect(() => planConfigUndo(now, backup({ withheld: true }), [], {})).toThrow("looks like a secret");
    const b = backup({ changes: [{ path: ["c"], before: 1, after: 2 }] });
    const undo = backup({ id: "u", action: "undo", undoOf: "b1", changes: [{ path: ["c"], before: 2, after: 1 }] });
    expect(() => planConfigUndo({ c: 1 }, b, [b, undo], {})).toThrow("this change was undone already");
    expect(() => planConfigUndo({ c: 3 }, b, [b], {})).toThrow("undo the newer change first");
  });
});

describe("keys removed from or added to the file", () => {
  /** A save that changes the text of the file from `from` to `to`. */
  const rewrite = (from: string, to: string, before: object, after: object = before) => {
    writeFileSync(CONFIG_PATH(), from);
    change(before, after, { action: "reset", nextText: to });
    return listConfigBackups()[0]!;
  };

  it("keeps a removed and an added key whose value stays", () => {
    expect(rewrite("concurrency: 2\nname: x\n", "name: x\n", { concurrency: 2 }).changes).toEqual([{ path: ["concurrency"], before: 2, stored: "removed" }]);
    expect(rewrite("", "c: 2\n", { c: 2 }).changes).toEqual([{ path: ["c"], after: 2, stored: "added" }]);
  });

  it("leaves out what an effective change covers", () => {
    expect(rewrite("a: 1\n", "", { a: 1 }, {}).changes).toEqual([{ path: ["a"], before: 1 }]);
    expect(rewrite("m:\n  h: x\n  p: 25\n", "", { m: { h: "x", p: 25 } }, { m: { p: 25 } }).changes).toEqual([
      { path: ["m", "h"], before: "x" },
      { path: ["m", "p"], before: 25, stored: "removed" },
    ]);
  });

  it("keeps no secret of a removed key", () => {
    const b = rewrite("name: fake-stored-value\n", "", { name: "fake-stored-value" });
    expect(b).toMatchObject({ withheld: true, changes: [{ path: ["name"], withheld: true, stored: "removed" }] });
    expect(file()).not.toContain("fake-stored-value");
  });

  it("writes only fields an older version reads, and keeps them through the next save", () => {
    rewrite("concurrency: 2\n", "", { concurrency: 2 });
    change({ a: 1 }, { a: 2 });
    const onDisk = JSON.parse(file()).backups as { changes: object[] }[];
    expect(onDisk[0]!.changes).toEqual([{ path: ["(stored-removed)", "concurrency"], before: 2 }]);
    expect(listConfigBackups()[1]!.changes).toEqual([{ path: ["concurrency"], before: 2, stored: "removed" }]);
  });

  it("plans the undo from the keys of the file", () => {
    const removed = backup({ changes: [{ path: ["c"], before: 2, stored: "removed" }] });
    const undone = backup({ id: "u", action: "undo", undoOf: "b1", changes: [{ path: ["c"], after: 2, stored: "added" }] });
    expect(planConfigUndo({ c: 2 }, removed, [removed], {})).toEqual({ c: 2 });
    expect(() => planConfigUndo({ c: 2 }, removed, [removed, undone], { c: 2 })).toThrow("this change was undone already");
    expect(() => planConfigUndo({ c: 2 }, removed, [removed], { c: 3 })).toThrow("undo the newer change first");
    expect(storedKeysOfUndo(removed)).toEqual({ put: [{ path: ["c"], value: 2 }], drop: [] });
    expect(storedKeysOfUndo(undone)).toEqual({ put: [], drop: [["c"]] });
  });
});
