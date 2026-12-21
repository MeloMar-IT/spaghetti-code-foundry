// The journal of the folder swap of an import and its recovery (#1674). Temporary folders only; no server, no process.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { switchTo } from "../src/data/import.js";
import {
  importHomes, importSwitchPending, readSwitchJournal, settleImportSwitch, settleInterruptedImports, switchJournalPath, writeSwitchJournal, type SwitchJournal,
} from "../src/data/import-switch.js";
import { acquireLock, lockPath, releaseLock } from "../src/home-migrate.js";
import { homePaths } from "../src/home.js";

let root: string;
let home: string;
let kept: string;
let staging: string;
const STAMP = "20260101T000000Z";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "import-switch-"));
  home = join(root, ".spaghetti-code-foundry");
  kept = `${home}.before-import-${STAMP}`;
  staging = `${home}.importing-4242`;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const put = (dir: string, text: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "f.txt"), text);
};
const text = (dir: string) => readFileSync(join(dir, "f.txt"), "utf8");
const journal = (o: Partial<SwitchJournal> = {}): SwitchJournal => {
  const st = existsSync(staging) ? lstatSync(staging) : undefined;
  return { version: 1, staging, stagingDev: st?.dev ?? 1, stagingIno: st?.ino ?? 1, was: "data", keptAs: kept, pid: 1, at: "2026-01-01T00:00:00.000Z", ...o };
};
const state = () => ({ home: existsSync(home), kept: existsSync(kept), staging: existsSync(staging), journal: existsSync(switchJournalPath(home)) });
const NOTHING = { home: false, kept: false, staging: false, journal: false };

/** A switch that was stopped after the old data was renamed away. */
function stopped() {
  put(home, "old");
  put(staging, "new");
  const rename = (() => {
    let n = 0;
    return (a: string, b: string) => {
      if (n++ > 0) throw new Error("stop");
      renameSync(a, b);
    };
  })();
  expect(() => switchTo(staging, home, "data", kept, { rename })).toThrow(/stop/);
}

describe("switchTo", () => {
  it("puts the new folder in place, keeps the old data aside and leaves no journal", () => {
    put(home, "old");
    put(staging, "new");
    switchTo(staging, home, "data", kept);
    expect([text(home), text(kept)]).toEqual(["new", "old"]);
    expect(state()).toEqual({ home: true, kept: true, staging: false, journal: false });
    expect(readdirSync(root).filter((n) => n.includes("lock") || n.endsWith(".tmp"))).toEqual([]);
  });

  it("is rolled back by itself when one rename fails, and leaves no journal", () => {
    put(home, "old");
    put(staging, "new");
    let n = 0;
    const rename = (a: string, b: string) => {
      if (++n === 2) throw new Error("once");
      renameSync(a, b);
    };
    expect(() => switchTo(staging, home, "data", kept, { rename })).toThrow(/once/);
    expect(text(home)).toBe("old");
    expect(state()).toEqual({ home: true, kept: false, staging: true, journal: false });
  });

  it("leaves the journal and the new folder when it is stopped, and the recovery puts the old data back", () => {
    stopped();
    expect(state()).toEqual({ home: false, kept: true, staging: true, journal: true });
    const r = settleImportSwitch(home);
    expect(r.outcome).toBe("undone");
    expect(text(home)).toBe("old");
    expect(state()).toEqual({ home: true, kept: false, staging: false, journal: false });
    expect(settleImportSwitch(home).outcome).toBe("none");
  });

  it("changes nothing when the journal cannot be flushed", () => {
    put(home, "old");
    put(staging, "new");
    const sync = () => {
      throw new Error("flush");
    };
    expect(() => switchTo(staging, home, "data", kept, { sync })).toThrow(/flush/);
    expect(text(home)).toBe("old");
    expect(state()).toEqual({ home: true, kept: false, staging: true, journal: false });
    expect(readdirSync(root).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("changes nothing when the journal cannot be written", () => {
    put(home, "old");
    put(staging, "new");
    mkdirSync(`${switchJournalPath(home)}.tmp`); // a folder where the temporary file goes
    expect(() => switchTo(staging, home, "data", kept)).toThrow();
    expect(text(home)).toBe("old");
    expect(existsSync(switchJournalPath(home))).toBe(false);
  });
});

describe("the recovery of an interrupted switch", () => {
  it("accepts a finished swap that only lost its last step", () => {
    put(staging, "new");
    put(kept, "old");
    const j = journal();
    renameSync(staging, home);
    writeSwitchJournal(home, j);
    expect(settleImportSwitch(home).outcome).toBe("finished");
    expect([text(home), state().journal]).toEqual(["new", false]);
  });

  it("touches nothing when the data folder was made by someone else", () => {
    put(staging, "new");
    put(kept, "old");
    writeSwitchJournal(home, journal());
    // made while the staging folder still exists: a freed inode number could be handed to the new folder
    put(home, "someone else");
    rmSync(staging, { recursive: true });
    const r = settleImportSwitch(home);
    expect(r.outcome).toBe("stuck");
    expect(r.message).toContain(home);
    expect(r.message).toContain(kept);
    expect([text(home), text(kept), state().journal]).toEqual(["someone else", "old", true]);
  });

  it("removes the new folder when nothing was renamed", () => {
    put(home, "old");
    put(staging, "new");
    writeSwitchJournal(home, journal({ was: "empty", keptAs: undefined }));
    expect(settleImportSwitch(home).outcome).toBe("undone");
    expect([text(home), state().staging, state().journal]).toEqual(["old", false, false]);
  });

  it("makes an empty data folder again", () => {
    put(staging, "new");
    writeSwitchJournal(home, journal({ was: "empty", keptAs: undefined }));
    expect(settleImportSwitch(home).outcome).toBe("undone");
    expect(readdirSync(home)).toEqual([]);
    expect(state()).toEqual({ home: true, kept: false, staging: false, journal: false });
  });

  it("keeps a missing data folder missing", () => {
    put(staging, "new");
    writeSwitchJournal(home, journal({ was: "missing", keptAs: undefined }));
    expect(settleImportSwitch(home).outcome).toBe("undone");
    expect(state()).toEqual(NOTHING);
  });

  it("renames the old data back when the new folder is gone", () => {
    put(kept, "old");
    writeSwitchJournal(home, journal());
    expect(settleImportSwitch(home).outcome).toBe("undone");
    expect(text(home)).toBe("old");
    expect(state().journal).toBe(false);
  });

  it("is stuck, touching nothing, when the old data is gone", () => {
    put(staging, "new");
    writeSwitchJournal(home, journal());
    const r = settleImportSwitch(home);
    expect(r.outcome).toBe("stuck");
    expect(r.message).toContain(staging);
    expect(r.message).toContain(home);
    expect(state()).toEqual({ home: false, kept: false, staging: true, journal: true });
  });

  it("is stuck when a new data folder was made after the stop", () => {
    put(home, "new data");
    put(staging, "new");
    put(kept, "old");
    writeSwitchJournal(home, journal());
    expect(settleImportSwitch(home).outcome).toBe("stuck");
    expect(state()).toEqual({ home: true, kept: true, staging: true, journal: true });
  });

  it("can be run again after each of its steps", () => {
    // the data folder is back, the new folder is still there
    put(home, "old");
    put(staging, "new");
    writeSwitchJournal(home, journal({ was: "empty", keptAs: undefined }));
    // the new folder is gone, the journal is still there (the recovery marked its progress first)
    writeSwitchJournal(home, journal({ undone: true }));
    rmSync(staging, { recursive: true });
    const keptBack = { ...state() };
    expect(keptBack.journal).toBe(true);
    expect(settleImportSwitch(home).outcome).toBe("undone");
    expect(text(home)).toBe("old");
    expect(state()).toEqual({ home: true, kept: false, staging: false, journal: false });
    expect(settleImportSwitch(home).outcome).toBe("none");
  });

  it("finishes the recovery after a stop between removing the new folder and removing the journal (#1674)", () => {
    // what the recovery leaves when it stops after the staging folder is gone: old data back, journal marked undone
    put(home, "old");
    writeSwitchJournal(home, journal({ was: "empty", keptAs: undefined, undone: true }));
    expect(state().staging).toBe(false);
    expect(settleImportSwitch(home).outcome).toBe("undone");
    expect([text(home), state().journal]).toEqual(["old", false]);
  });

  it("is not blocked by a lock of a dead process, and is busy under a live one", () => {
    stopped();
    mkdirSync(lockPath(home));
    writeFileSync(join(lockPath(home), "pid"), "2147483646");
    expect(settleImportSwitch(home).outcome).toBe("undone");
    stopped2();
    expect(acquireLock(lockPath(home))).toBe(true);
    try {
      expect(settleImportSwitch(home, { lockWaitMs: 0 }).outcome).toBe("busy");
    } finally {
      releaseLock(lockPath(home));
    }
    expect(state().journal).toBe(true);
  });

  it.each([
    ["not JSON", () => "{nope"],
    ["a folder outside the data folder", () => JSON.stringify(journal({ staging: "/etc" }))],
    ["an old-data folder with another name", () => JSON.stringify(journal({ keptAs: join(root, "elsewhere") }))],
    ["data without a folder for it", () => JSON.stringify(journal({ keptAs: undefined }))],
  ])("touches nothing for a broken journal: %s", (_name, make) => {
    put(kept, "old");
    put(staging, "new");
    writeFileSync(switchJournalPath(home), make());
    expect(readSwitchJournal(home)).toBe("broken");
    const r = settleImportSwitch(home);
    expect(r.outcome).toBe("stuck");
    expect(r.message).toContain(switchJournalPath(home));
    expect(state()).toEqual({ home: false, kept: true, staging: true, journal: true });
  });

  it("does nothing, and takes no lock, when there is no journal", () => {
    expect(settleImportSwitch(home).outcome).toBe("none");
    expect(existsSync(lockPath(home))).toBe(false);
  });

  /** The same stop as `stopped()`, for a second time in one test. */
  function stopped2() {
    rmSync(home, { recursive: true, force: true });
    stopped();
  }
});

describe("the check at start", () => {
  it("reports a journal without changing anything", () => {
    expect(importSwitchPending([home])).toBeUndefined();
    stopped();
    expect(importSwitchPending([home])).toContain(home);
    expect(state()).toEqual({ home: false, kept: true, staging: true, journal: true });
  });

  it("puts an interrupted import right, tells so once, and throws when it is not clear", () => {
    const notes: string[] = [];
    const log = (m: string) => void notes.push(m);
    expect(settleInterruptedImports({ homes: [home], log })).toBe(false);
    expect(notes).toEqual([]);
    stopped();
    expect(settleInterruptedImports({ homes: [home], log })).toBe(true);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^note: .*stopped/);
    expect(text(home)).toBe("old");
    put(staging, "new");
    writeSwitchJournal(home, journal({ keptAs: kept }));
    rmSync(home, { recursive: true });
    expect(() => settleInterruptedImports({ homes: [home], log })).toThrow(/cannot be put right by itself/);
  });

  it("chooses the explicit data folder, or both default ones", () => {
    expect(importHomes({ SCF_HOME: root })).toEqual([root]);
    expect(importHomes({})).toEqual([homePaths().newHome, homePaths().oldHome]);
  });

  it("restores the old data through the start wiring, before anything reads the folder", () => {
    stopped();
    const notes: string[] = [];
    expect(settleInterruptedImports({ env: { SCF_HOME: home }, log: (m) => void notes.push(m) })).toBe(true);
    expect(text(home)).toBe("old");
    expect(notes).toHaveLength(1);
  });
});
