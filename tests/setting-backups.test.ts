import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withAuthLock, writeJsonFile } from "../src/auth/store.js";
import { BLOCKED, emptyRedactor, makeRedactor } from "../src/credentials/redact.js";
import {
  BACKUPS_MAX, cleanReason, committedMarkPath, digestOf, entryKey, holdsSecret, listSettingBackups, planUndo, settingBackupsPath, withBackupLocked, type BackupDraft, type BackupMeta, type SettingBackup,
} from "../src/repos/setting-backups.js";
import {
  addRepoWatcher, listRepoWatchers, moveRepoWatchers, removeRepoWatcher, repoWatchersPath, storedEntryOf, undoProblems, undoWatcherChange, updateRepoWatcher,
} from "../src/repos/watchers.js";

// A fake secret: the redactor is given it, so no real credential store or Keychain is read.
const SECRET = "fake-secret-value-for-tests-0001";
const repo = randomUUID();
const other = randomUUID();
let home: string;
let saved: string | undefined;
const meta = (o: Partial<BackupMeta> = {}): BackupMeta => ({ by: "u1", redactor: emptyRedactor, ...o });
const fileText = () => readFileSync(settingBackupsPath(), "utf8");
const watchersText = () => readFileSync(repoWatchersPath(), "utf8");
const refused = (fn: () => unknown, code: string) => expect(fn).toThrow(expect.objectContaining({ name: "SettingBackupError", code }));
const listed = (filter = {}) => listSettingBackups(filter, storedEntryOf());
const lastBackup = (): SettingBackup => listed()[0]!;
const noWatchers = () => undefined;

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "setting-backups-"));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("a change keeps a backup", () => {
  it("records who, when, why and the whole entry before and after, in a file only the owner can read", () => {
    addRepoWatcher(repo, { id: "w1", vars: { a: "1" } }, { repoName: "Org/Repo" });
    expect(existsSync(settingBackupsPath())).toBe(false);
    const before = listRepoWatchers()[0]!;
    updateRepoWatcher(repo, "w1", { every: "10m" }, { backup: meta({ reason: "  slower\n please " }) });
    const b = lastBackup();
    expect(b).toMatchObject({ by: "u1", actor: "person", reason: "slower  please", kind: "watcher", action: "change", repoId: repo, watcherId: "w1" });
    expect(b.pending).toBeUndefined();
    expect(b.pendingDigest).toBeUndefined();
    expect(b.before).toEqual(before);
    expect(b.after).toEqual(listRepoWatchers()[0]);
    expect(Number.isNaN(Date.parse(b.at))).toBe(false);
    expect(statSync(settingBackupsPath()).mode & 0o777).toBe(0o600);
  });

  it("records an add (before null) and a delete (after null)", () => {
    addRepoWatcher(repo, { id: "w1" }, { backup: meta() });
    expect(lastBackup()).toMatchObject({ action: "add", before: null, after: { id: "w1", repoId: repo } });
    removeRepoWatcher(repo, "w1", meta());
    expect(lastBackup()).toMatchObject({ action: "remove", after: null, before: { id: "w1" } });
    expect(listed()).toHaveLength(2);
  });

  it("writes no backup for a save that changes nothing, and none without backup data", () => {
    addRepoWatcher(repo, { id: "w1" });
    updateRepoWatcher(repo, "w1", { every: "5m" }, { backup: meta() });
    removeRepoWatcher(repo, "w1");
    expect(existsSync(settingBackupsPath())).toBe(false);
    expect(listed()).toEqual([]);
  });

  it("keeps the backups as they were when the watcher write fails", () => {
    addRepoWatcher(repo, { id: "w1" }, { backup: meta() });
    const text = fileText();
    expect(() => withAuthLock(() => withBackupLocked({ meta: meta(), action: "change", repoId: repo, watcherId: "w1", before: {}, after: { x: 1 }, entryOf: noWatchers }, () => {
      throw new Error("disk full");
    }))).toThrow("disk full");
    expect(fileText()).toBe(text);
    expect(listed()).toHaveLength(1);
    expect(readdirSync(home).filter((f) => f.endsWith(".done"))).toEqual([]);
  });

  it("keeps no backup of a first change whose watcher write fails", () => {
    expect(() => withAuthLock(() => withBackupLocked({ meta: meta(), action: "add", repoId: repo, watcherId: "w1", before: null, after: { id: "w1" }, entryOf: noWatchers }, () => {
      throw new Error("disk full");
    }))).toThrow("disk full");
    expect(listed()).toEqual([]);
    expect(existsSync(repoWatchersPath())).toBe(false);
  });

  it("refuses to run outside the auth lock", () => {
    expect(() => withBackupLocked({ meta: meta(), action: "add", repoId: repo, watcherId: "w1", before: null, after: {}, entryOf: noWatchers }, () => 1)).toThrow("inside withAuthLock");
  });

  it("keeps at most BACKUPS_MAX, the oldest dropped first, and a failed change drops nothing", () => {
    const draft = (i: number) => ({ meta: meta(), action: "change" as const, repoId: repo, watcherId: `w${i}`, before: null, after: null, entryOf: noWatchers });
    let first = "";
    withAuthLock(() => {
      for (let i = 0; i <= BACKUPS_MAX; i++) {
        const { backup } = withBackupLocked(draft(i), () => undefined);
        if (i === 0) first = backup.id;
      }
    });
    const all = listed();
    expect(all).toHaveLength(BACKUPS_MAX);
    expect(all.some((b) => b.id === first)).toBe(false);
    expect(all[0]!.watcherId).toBe(`w${BACKUPS_MAX}`);
    const oldest = all.at(-1)!.id;
    expect(() => withAuthLock(() => withBackupLocked(draft(999), () => {
      throw new Error("no");
    }))).toThrow("no");
    expect(listed().at(-1)!.id).toBe(oldest);
  });
});

describe("undo", () => {
  it("puts a changed watcher back exactly, and keeps the original backup as it was", () => {
    addRepoWatcher(repo, { id: "w1", vars: { a: "1" }, task: "x" }, { repoName: "Org/Repo" });
    const before = listRepoWatchers();
    updateRepoWatcher(repo, "w1", { every: "10m", vars: { a: "2" } }, { backup: meta() });
    const b = lastBackup();
    const text = fileText();
    const r = undoWatcherChange(b.id, meta({ reason: "back" }));
    expect(listRepoWatchers()).toEqual(before);
    expect(r.undo).toMatchObject({ action: "undo", undoOf: b.id, reason: "back" });
    expect(listed().find((x) => x.id === b.id)).toEqual(b);
    expect(JSON.parse(text).backups[0]).toEqual(b);
  });

  it("removes a watcher that was added, and adds a deleted one back with its repoName", () => {
    addRepoWatcher(repo, { id: "w1", vars: { a: "1" } }, { repoName: "Org/Repo", backup: meta() });
    const entry = listRepoWatchers()[0]!;
    undoWatcherChange(lastBackup().id, meta());
    expect(listRepoWatchers()).toEqual([]);
    undoWatcherChange(lastBackup().id, meta()); // the undo of the add: a redo
    expect(listRepoWatchers()).toEqual([entry]);
    removeRepoWatcher(repo, "w1", meta());
    undoWatcherChange(lastBackup().id, meta());
    expect(listRepoWatchers()).toEqual([entry]);
    expect(entry.repoName).toBe("Org/Repo");
  });

  it("refuses a second undo; undoing the undo restores the changed value", () => {
    addRepoWatcher(repo, { id: "w1" });
    updateRepoWatcher(repo, "w1", { every: "10m" }, { backup: meta() });
    const change = lastBackup();
    const { undo } = undoWatcherChange(change.id, meta());
    const text = watchersText();
    refused(() => undoWatcherChange(change.id, meta()), "undone");
    expect(watchersText()).toBe(text);
    undoWatcherChange(undo.id, meta());
    expect(listRepoWatchers()[0]!.every).toBe("10m");
    // the change counts as undone again only while an undo of it matches the watcher
    refused(() => undoWatcherChange(undo.id, meta()), "undone");
    undoWatcherChange(change.id, meta());
    expect(listRepoWatchers()[0]!.every).toBe("5m");
  });

  it("refuses an undo of an older change when the watcher changed since, and writes nothing", () => {
    addRepoWatcher(repo, { id: "w1" });
    updateRepoWatcher(repo, "w1", { every: "10m" }, { backup: meta() });
    const older = lastBackup();
    updateRepoWatcher(repo, "w1", { every: "20m" }, { backup: meta() });
    const text = watchersText();
    const backups = fileText();
    refused(() => undoWatcherChange(older.id, meta()), "stale");
    expect(watchersText()).toBe(text);
    expect(fileText()).toBe(backups);
    expect(undoProblems()(older)).toMatch(/changed after this change/);
    expect(undoProblems()(lastBackup())).toBeUndefined();
  });

  it("refuses an unknown backup", () => {
    refused(() => undoWatcherChange(randomUUID(), meta()), "not-found");
  });

  it("refuses to add a deleted watcher back when its id is taken now", () => {
    addRepoWatcher(repo, { id: "w1" });
    removeRepoWatcher(repo, "w1", meta());
    const gone = lastBackup();
    addRepoWatcher(other, { id: "w1" });
    refused(() => undoWatcherChange(gone.id, meta()), "duplicate");
    removeRepoWatcher(other, "w1");
    refused(() => undoWatcherChange(gone.id, meta(), ["w1"]), "duplicate");
    undoWatcherChange(gone.id, meta());
    expect(listRepoWatchers()).toHaveLength(1);
  });

  it("refuses an old value that does not parse any more", () => {
    const b = { id: "b", at: "", by: "u", actor: "person", kind: "watcher", action: "change", repoId: repo, watcherId: "w1", before: { repoId: repo, id: "w1", every: "never" }, after: { repoId: repo, id: "w1" } } as SettingBackup;
    const all = [{ id: "w1", repoId: repo }];
    refused(() => planUndo(all, b, [b], () => undefined, []), "invalid");
  });
});

describe("a change written in two steps", () => {
  // A backup as the store writes it in its first step: pending, expecting the watcher to have `after`.
  const pendingFor = (before: Record<string, unknown>, after: Record<string, unknown>): SettingBackup => ({
    id: randomUUID(), at: new Date().toISOString(), by: "u1", actor: "person", kind: "watcher", action: "change",
    repoId: repo, watcherId: "w1", before, after, pending: true, pendingKey: entryKey(repo, "w1"), pendingDigest: digestOf(after),
  });
  const writeBackups = (backups: SettingBackup[]) => withAuthLock(() => writeJsonFile(settingBackupsPath(), { version: 1, backups }));
  const writeWatchers = (watchers: unknown[]) => withAuthLock(() => writeJsonFile(repoWatchersPath(), { version: 1, watchers }));
  const blocker = () => `${settingBackupsPath()}.tmp`;
  // The real chain: a real backup write, a real watcher write, and a completion write that fails because a folder sits where
  // its temporary file goes. What is left is what a process that stopped before the completion leaves.
  const interrupted = (draft: Omit<BackupDraft, "entryOf">, entries: unknown[]) => {
    withAuthLock(() => withBackupLocked({ ...draft, entryOf: storedEntryOf() }, () => {
      writeJsonFile(repoWatchersPath(), { version: 1, watchers: entries });
      mkdirSync(join(blocker(), "block"), { recursive: true });
    }));
    rmSync(blocker(), { recursive: true, force: true });
  };

  it("keeps a completed change whose watcher id was redacted, when only the completion write was lost", () => {
    const id = `id-${SECRET}`;
    addRepoWatcher(repo, { id });
    const entry = listRepoWatchers()[0]!;
    removeRepoWatcher(repo, id);
    interrupted({ meta: meta({ redactor: makeRedactor([SECRET]) }), action: "add", repoId: repo, watcherId: id, before: null, after: entry }, [entry]);
    expect(JSON.parse(fileText()).backups[0]).toMatchObject({ pending: true, withheld: true, watcherId: "[redacted]" });
    expect(fileText()).not.toContain(SECRET);
    writeWatchers([]); // an older version removes it again, so only the mark tells that the add happened
    const [b] = listed();
    expect(b).toMatchObject({ withheld: true, watcherId: "[redacted]" });
    expect(b!.pending).toBeUndefined();
    addRepoWatcher(other, { id: "other-w" }, { backup: meta() }); // a later change settles the file
    expect(listed().map((x) => x.id)).toContain(b!.id);
    expect(fileText()).not.toContain(SECRET);
  });

  it("settles an interrupted backup before another kind of write changes the watcher", () => {
    addRepoWatcher(repo, { id: "w1", every: "5m" });
    const before = listRepoWatchers()[0]!;
    interrupted({ meta: meta(), action: "change", repoId: repo, watcherId: "w1", before, after: { ...before, every: "10m" } }, [{ ...before, every: "10m" }]);
    expect(JSON.parse(fileText()).backups[0].pending).toBe(true);
    moveRepoWatchers(repo, other); // a repository move writes no backup of its own
    expect(JSON.parse(fileText()).backups[0].pending).toBeUndefined();
    expect(listed({ repoId: repo })).toHaveLength(1);
    expect(listRepoWatchers()[0]!.repoId).toBe(other);
  });

  it("keeps, hidden, a pending backup whose watcher was changed again by a writer that did not settle", () => {
    addRepoWatcher(repo, { id: "w1", every: "5m" });
    const current = listRepoWatchers()[0]!;
    const odd = pendingFor(current, { ...current, every: "10m" });
    writeBackups([odd]);
    writeWatchers([{ ...current, every: "20m" }]); // an older version, or a hand edit
    expect(listed()).toEqual([]);
    updateRepoWatcher(repo, "w1", { every: "30m" }, { backup: meta() });
    expect(listed()).toHaveLength(1);
    expect(JSON.parse(fileText()).backups.map((b: SettingBackup) => b.id)).toContain(odd.id);
  });

  it("hides a backup whose watcher write never happened, and does not delete it", () => {
    addRepoWatcher(repo, { id: "w1", every: "5m" });
    const current = listRepoWatchers()[0]!;
    // the process stopped after the backup was written and before the watcher file was
    const phantom = pendingFor(current, { ...current, every: "10m" });
    writeBackups([phantom]);
    expect(listed()).toEqual([]);
    refused(() => undoWatcherChange(phantom.id, meta()), "not-found");
    updateRepoWatcher(repo, "w1", { every: "9m" }, { backup: meta() });
    expect(JSON.parse(fileText()).backups.map((b: SettingBackup) => b.id)).toContain(phantom.id); // hidden, not deleted
    expect(listed()).toHaveLength(1);
    expect(listed()[0]!.action).toBe("change");
    expect(listed()[0]!.id).not.toBe(phantom.id);
    expect(listRepoWatchers()[0]!.every).toBe("9m");
  });

  // a change of w1 from 5m to 10m whose completion write was lost
  const interruptedChange = (m: Partial<BackupMeta> = {}) => {
    addRepoWatcher(repo, { id: "w1", every: "5m" });
    const a = listRepoWatchers()[0]!;
    interrupted({ meta: meta(m), action: "change", repoId: repo, watcherId: "w1", before: a, after: { ...a, every: "10m" } }, [{ ...a, every: "10m" }]);
    const id = JSON.parse(fileText()).backups[0].id as string;
    expect(JSON.parse(fileText()).backups[0].pending).toBe(true);
    return { a, id };
  };

  it("keeps a completed change listed when an older writer then restores the old value", () => {
    const { a, id } = interruptedChange();
    writeWatchers([a]); // an older version puts the first value back, without settling and without a backup
    expect(listed().map((b) => b.id)).toEqual([id]);
    updateRepoWatcher(repo, "w1", { every: "9m" }, { backup: meta() });
    expect(JSON.parse(fileText()).backups[0]).toMatchObject({ id });
    expect(JSON.parse(fileText()).backups[0].pending).toBeUndefined();
    expect(listed()).toHaveLength(2);
    expect(existsSync(committedMarkPath(id))).toBe(false);
  });

  it("refuses further changes while an interrupted backup cannot be completed", () => {
    const { a, id } = interruptedChange();
    mkdirSync(join(blocker(), "block"), { recursive: true });
    const text = watchersText();
    expect(() => updateRepoWatcher(repo, "w1", { every: "5m" })).toThrow(expect.objectContaining({ name: "StoreError" }));
    expect(() => removeRepoWatcher(repo, "w1")).toThrow(expect.objectContaining({ name: "StoreError" }));
    expect(watchersText()).toBe(text);
    expect(existsSync(committedMarkPath(id))).toBe(true);
    rmSync(blocker(), { recursive: true, force: true });
    updateRepoWatcher(repo, "w1", { every: "5m" }); // back to the old value, without a backup
    expect(listRepoWatchers()[0]).toEqual(a);
    expect(listed().map((b) => b.id)).toEqual([id]);
  });

  it("keeps a completed change recorded while the credential store could not be read", () => {
    const { a, id } = interruptedChange({ redactor: BLOCKED });
    expect(JSON.parse(fileText()).backups[0]).toMatchObject({ withheld: true, watcherId: "[redacted]", before: null, after: null });
    writeWatchers([a]);
    updateRepoWatcher(repo, "w1", { every: "9m" }, { backup: meta() });
    expect(listed().find((b) => b.id === id)).toMatchObject({ withheld: true, watcherId: "[redacted]" });
  });

  it("never drops an unconfirmed backup at the cap", () => {
    addRepoWatcher(repo, { id: "w1" });
    const current = listRepoWatchers()[0]!;
    const unsure = pendingFor(current, { ...current, every: "10m" });
    writeBackups([unsure]);
    withAuthLock(() => {
      for (let i = 0; i <= BACKUPS_MAX; i++) {
        withBackupLocked({ meta: meta(), action: "change", repoId: repo, watcherId: `w${i}`, before: null, after: null, entryOf: storedEntryOf() }, () => undefined);
      }
    });
    expect(listed()).toHaveLength(BACKUPS_MAX);
    expect(JSON.parse(fileText()).backups.map((b: SettingBackup) => b.id)).toContain(unsure.id);
  });

  it("does not change the watchers when the backups cannot be settled", () => {
    addRepoWatcher(repo, { id: "w1" });
    writeFileSync(settingBackupsPath(), "{ not json");
    const text = watchersText();
    expect(() => moveRepoWatchers(repo, other)).toThrow(expect.objectContaining({ name: "StoreError" }));
    expect(() => removeRepoWatcher(repo, "w1")).toThrow(expect.objectContaining({ name: "StoreError" }));
    expect(watchersText()).toBe(text);
  });

  it("completes a backup whose watcher write did happen, so the change is listed and can be undone", () => {
    addRepoWatcher(repo, { id: "w1", every: "5m" });
    const current = listRepoWatchers()[0]!;
    const after = { ...current, every: "10m" };
    updateRepoWatcher(repo, "w1", { every: "10m" }); // the watcher write happened, the backup completion did not
    writeBackups([pendingFor(current, after)]);
    expect(listed()).toHaveLength(1);
    expect(listed()[0]!.pending).toBeUndefined();
    undoWatcherChange(listed()[0]!.id, meta());
    expect(listRepoWatchers()[0]!.every).toBe("5m");
  });
});

describe("no secret in a backup", () => {
  const redactor = makeRedactor([SECRET]);
  const text = () => fileText();

  it("withholds the values of a change whose value holds a stored secret, and keeps only the paths", () => {
    addRepoWatcher(repo, { id: "w1", vars: { test_cmd: "make" } });
    updateRepoWatcher(repo, "w1", { vars: { test_cmd: `run ${SECRET}` } }, { backup: meta({ redactor }) });
    const b = lastBackup();
    expect(text()).not.toContain(SECRET);
    expect(b).toMatchObject({ withheld: true, before: null, after: null, paths: ["vars.test_cmd"] });
    const stored = watchersText();
    refused(() => undoWatcherChange(b.id, meta({ redactor })), "withheld");
    expect(watchersText()).toBe(stored);
    expect(undoProblems()(b)).toMatch(/looks like a secret/);
  });

  it("withholds a secret that is an object key, a task, or the watcher id, and never writes it", () => {
    addRepoWatcher(repo, { id: "w1" }, { backup: meta({ redactor }) });
    updateRepoWatcher(repo, "w1", { vars: { [SECRET]: "x" } }, { backup: meta({ redactor }) });
    updateRepoWatcher(repo, "w1", { task: `do ${SECRET}` }, { backup: meta({ redactor }) });
    addRepoWatcher(repo, { id: `id-${SECRET}` }, { backup: meta({ redactor }) });
    expect(listed().every((b) => b.withheld || b.action === "add")).toBe(true);
    expect(listed().filter((b) => b.withheld)).toHaveLength(3);
    expect(text()).not.toContain(SECRET);
    expect(text()).toContain("[redacted]");
  });

  it("withholds a value under a credential-named key even when no store knows the value", () => {
    expect(holdsSecret({ vars: { password: "fake-value-for-tests" } }, emptyRedactor)).toBe(true);
    expect(holdsSecret({ agent_env: { CLIENT_SECRET: "fake-client-value" } }, emptyRedactor)).toBe(true);
    expect(holdsSecret({ vars: { password: "" } }, emptyRedactor)).toBe(false);
    expect(holdsSecret({ vars: { test_cmd: "make" } }, emptyRedactor)).toBe(false);
    addRepoWatcher(repo, { id: "w1", vars: { test_cmd: "make" } });
    updateRepoWatcher(repo, "w1", { vars: { test_cmd: "make", password: "fake-value-for-tests" } }, { backup: meta() });
    const b = lastBackup();
    expect(b).toMatchObject({ withheld: true, paths: ["vars.password"] });
    expect(text()).not.toContain("fake-value-for-tests");
    expect(text()).not.toContain("make");
  });

  it("withholds when the credential store cannot be read, but not for a plain connection endpoint", () => {
    expect(holdsSecret({ vars: { url: "postgres://db.internal/x" } }, emptyRedactor)).toBe(false);
    expect(holdsSecret({ vars: { a: "x" } }, BLOCKED)).toBe(true);
    expect(holdsSecret({ [SECRET]: 1 }, redactor)).toBe(true);
    expect(holdsSecret({ n: 1, ok: true, list: ["a", { b: "c" }] }, redactor)).toBe(false);
    addRepoWatcher(repo, { id: "w1" });
    updateRepoWatcher(repo, "w1", { vars: { url: "postgres://db.internal/x" } }, { backup: meta() });
    expect(lastBackup().withheld).toBeUndefined();
    updateRepoWatcher(repo, "w1", { every: "9m" }, { backup: meta({ redactor: BLOCKED }) });
    expect(lastBackup().withheld).toBe(true);
  });

  it("replaces a secret in the reason, and cleans control characters", () => {
    expect(cleanReason(`why ${SECRET}!`, redactor)).toBe("why [redacted]!");
    expect(cleanReason("a\u0007b\tc ", emptyRedactor)).toBe("a b c");
    expect(cleanReason("   ", emptyRedactor)).toBeUndefined();
    expect(cleanReason(undefined, emptyRedactor)).toBeUndefined();
    addRepoWatcher(repo, { id: "w1" });
    updateRepoWatcher(repo, "w1", { every: "9m" }, { backup: meta({ redactor, reason: `because ${SECRET}` }) });
    expect(lastBackup().reason).toBe("because [redacted]");
    expect(text()).not.toContain(SECRET);
  });
});
