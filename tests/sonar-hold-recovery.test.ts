// Restart recovery of the release hold (#1620): the decision, left-over records, and a real stop in a child process.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addRepo, backfillSonarSwitch, getRepo, recoverSonarHold, reposPath, setRepoBudget, setRepoSettings } from "../src/auth/repos.js";
import { type PendingHold, settlePendingHold, sonarHoldPath, sonarHoldPendingPath, sonarOffPath } from "../src/auth/sonar-switch.js";
import { writeBundle } from "../src/data/bundle.js";
import { importBundle } from "../src/data/import.js";
import { DEFAULT_SELECTION } from "../src/data/selection.js";
import { readTar } from "../src/data/tar.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

/** Faults between the writes of one save. */
const hook = vi.hoisted(() => ({
  beforeWrite: undefined as ((path: string) => void) | undefined,
  /** Runs after a file was read: a concurrent writer can commit here. */
  afterRead: undefined as ((path: string) => void) | undefined,
  keepRecord: false,
}));
vi.mock("../src/auth/store.js", async (importOriginal) => {
  const store = await importOriginal<typeof import("../src/auth/store.js")>();
  return {
    ...store,
    writeJsonFile: (...args: Parameters<typeof store.writeJsonFile>) => {
      hook.beforeWrite?.(args[0]);
      store.writeJsonFile(...args);
    },
    readJsonFile: (...args: Parameters<typeof store.readJsonFile>) => {
      const value = store.readJsonFile(...args);
      hook.afterRead?.(args[0]);
      return value;
    },
  };
});
vi.mock("../src/auth/sonar-switch.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/auth/sonar-switch.js")>();
  return {
    ...real,
    clearSonarHoldPendingLocked: () => {
      if (hook.keepRecord) throw new Error("the record cannot be removed");
      real.clearSonarHoldPendingLocked();
    },
  };
});

const ANN = "11111111-1111-4111-8111-111111111111";
const OK = { ownerOk: () => true };

let home: string;
let saved: string | undefined;
let kc: FakeKeychain;

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "sonar-hold-recovery-"));
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
});
afterEach(() => {
  vi.restoreAllMocks();
  hook.beforeWrite = undefined;
  hook.afterRead = undefined;
  hook.keepRecord = false;
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const add = (name = "acme/widgets") => addRepo(ANN, name, OK).id;
/** The records kept aside, each under its own name. */
const unresolved = () => readdirSync(home).filter((n) => /^sonar-hold\.unresolved\.[0-9a-f-]{36}\.json$/.test(n));
const unresolvedTexts = () => unresolved().map((n) => readFileSync(join(home, n), "utf8"));
const holdFile = () => (JSON.parse(readFileSync(sonarHoldPath(), "utf8")) as { on: string[] }).on;
const blockWrite = (path: string) => mkdirSync(join(`${path}.tmp`, "x"), { recursive: true });
const unblockWrite = (path: string) => rmSync(`${path}.tmp`, { recursive: true });

/** A save that turns the hold on together with another setting, stopped before `repos.json`: both writes of the undo fail. */
function cutOffEnable(id: string): void {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  blockWrite(reposPath());
  hook.beforeWrite = (path) => {
    if (path === reposPath()) blockWrite(sonarHoldPath());
  };
  expect(() => setRepoSettings(id, { sonar_draft: "on", mainBranch: "dev" })).toThrow(/repos\.json/);
  hook.beforeWrite = undefined;
  unblockWrite(reposPath());
  unblockWrite(sonarHoldPath());
}

describe("what a left-over record means", () => {
  const sha = (c: string) => c.repeat(64);
  const record: PendingHold = { version: 1, before: ["a"], union: ["a", "b"], after: ["b"], reposBefore: sha("1"), reposAfter: sha("2"), reposFileBefore: "old", reposFileAfter: "new" };
  const before = { sha: sha("1"), file: "old" };
  const after = { sha: sha("2"), file: "new" };
  const other = { sha: sha("3"), file: "other" };

  it.each([
    ["the records were written", ["a", "b"], after, "completed", ["b"]],
    ["the records were not written", ["a", "b"], before, "undone", ["a"]],
    ["the records were changed by something else", ["a", "b"], other, "left", ["a", "b"]],
    ["the old text was written again by something else", ["a", "b"], { ...before, file: "other" }, "left", ["a", "b"]],
    ["the new text was written again by something else", ["a", "b"], { ...after, file: "other" }, "left", ["a", "b"]],
    ["the records cannot be read", ["a", "b"], undefined, "waiting", ["a", "b"]],
    ["the last write happened", ["b"], other, "completed", ["b"]],
    ["nothing was written, or it was rolled back", ["a"], before, "undone", ["a"]],
    ["the hold file holds something else", ["c"], after, "left", ["c"]],
  ])("%s", (_name, current, repos, outcome, ids) => {
    const r = settlePendingHold(record, new Set(current), repos);
    expect({ outcome: r.outcome, ids: [...(r.ids ?? [])] }).toEqual({ outcome, ids });
  });

  it("changes nothing for an unreadable hold file, and undoes to nothing when the file was unreadable before", () => {
    expect(settlePendingHold(record, undefined, after)).toEqual({ outcome: "left", ids: undefined });
    expect(settlePendingHold({ ...record, before: null }, new Set(["a", "b"]), before)).toEqual({ outcome: "undone", ids: new Set() });
  });
});

describe("a save and its record", () => {
  it("makes no record when the hold does not change, or only the hold changes", () => {
    const id = add();
    const written: string[] = [];
    hook.beforeWrite = (path) => void written.push(path);
    setRepoBudget(id, 5);
    setRepoSettings(id, { sonar_draft: "on" });
    expect(written).toContain(sonarHoldPath());
    expect(written).not.toContain(sonarHoldPendingPath());
    expect(written.filter((p) => p === reposPath())).toHaveLength(1); // the budget only
  });

  it("removes its record at the end", () => {
    const id = add();
    const written: string[] = [];
    hook.beforeWrite = (path) => void written.push(path);
    setRepoSettings(id, { sonar_draft: "on", mainBranch: "main" });
    expect(written).toContain(sonarHoldPendingPath());
    expect(existsSync(sonarHoldPendingPath())).toBe(false);
  });

  it("changes nothing when the record cannot be written", () => {
    const id = add();
    const before = readFileSync(reposPath(), "utf8");
    blockWrite(sonarHoldPendingPath());
    expect(() => setRepoSettings(id, { sonar_draft: "on", mainBranch: "main" })).toThrow(/sonar-hold\.pending\.json/);
    expect(readFileSync(reposPath(), "utf8")).toBe(before);
    expect(getRepo(id)?.settings).toBeUndefined();
  });

  it("keeps a finished change when its record cannot be removed, and settles it later", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const id = add();
    hook.keepRecord = true;
    setRepoSettings(id, { sonar_draft: "on", mainBranch: "main" });
    expect(getRepo(id)?.settings).toEqual({ sonar_draft: "on", mainBranch: "main" });
    expect(existsSync(sonarHoldPendingPath())).toBe(true);
    hook.keepRecord = false;
    expect(recoverSonarHold()).toBe("completed");
    expect(recoverSonarHold()).toBe("none");
    expect(holdFile()).toEqual([id]);
  });

  it("is recovered by an unchanged settings update, which saves nothing itself", () => {
    const id = add();
    cutOffEnable(id);
    setRepoSettings(id, {});
    expect(holdFile()).toEqual([]);
    expect(existsSync(sonarHoldPendingPath())).toBe(false);
  });

  it("shows no half change while the recovery cannot be written, and finishes it on a later try", () => {
    const id = add();
    cutOffEnable(id);
    blockWrite(sonarHoldPath());
    expect(getRepo(id)?.settings).toBeUndefined();
    expect(() => recoverSonarHold()).toThrow(/sonar-hold\.json/);
    expect(existsSync(sonarHoldPendingPath())).toBe(true);
    unblockWrite(sonarHoldPath());
    expect(recoverSonarHold()).toBe("undone");
    expect(holdFile()).toEqual([]);
  });

  it("shows no half change while another process holds the lock, and writes nothing then", () => {
    const id = add();
    cutOffEnable(id);
    const lock = join(home, "auth.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), String(process.ppid));
    expect(getRepo(id)?.settings).toBeUndefined();
    expect(holdFile()).toEqual([id]);
    expect(existsSync(sonarHoldPendingPath())).toBe(true);
    rmSync(lock, { recursive: true });
  });

  it("is settled before the start-up backfill rewrites repos.json", () => {
    const id = add();
    const other = add("acme/b");
    hook.keepRecord = true;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    setRepoSettings(id, { sonar_draft: "on", mainBranch: "main" });
    hook.keepRecord = false;
    writeFileSync(sonarOffPath(), JSON.stringify({ version: 1, off: [other] }));
    expect(backfillSonarSwitch()).toBe(true);
    expect(existsSync(sonarHoldPendingPath())).toBe(false);
    expect(unresolved()).toEqual([]);
    expect(holdFile()).toEqual([id]);
  });

  it("keeps the hold and the record aside when repos.json was changed after the stop (an older version)", () => {
    const id = add();
    cutOffEnable(id);
    writeFileSync(reposPath(), `${readFileSync(reposPath(), "utf8")}\n`);
    expect(recoverSonarHold()).toBe("left");
    expect(holdFile()).toEqual([id]);
    expect(existsSync(sonarHoldPendingPath())).toBe(false);
    expect(unresolved()).toHaveLength(1);
  });

  it("keeps every unresolved record, and leaves one of an older version alone", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    writeFileSync(join(home, "sonar-hold.unresolved.json"), "old");
    for (const text of ["{", "[1]"]) {
      writeFileSync(sonarHoldPendingPath(), text);
      expect(recoverSonarHold()).toBe("left");
    }
    expect(unresolvedTexts().sort((a, b) => (a < b ? -1 : 1))).toEqual(["[1]", "{"]);
    expect(readFileSync(join(home, "sonar-hold.unresolved.json"), "utf8")).toBe("old");
  });

  it("keeps two unresolved changes in a row", () => {
    const first = add();
    const second = add("acme/b");
    for (const id of [first, second]) {
      cutOffEnable(id);
      writeFileSync(reposPath(), `${readFileSync(reposPath(), "utf8")}\n`);
      expect(recoverSonarHold()).toBe("left");
    }
    const afters = unresolvedTexts().map((t) => (JSON.parse(t) as PendingHold).after);
    // the first repository stays held, so the second change ends with both
    expect(afters.sort((a, b) => a.length - b.length)).toEqual([[first], [first, second].sort((a, b) => (a < b ? -1 : 1))]);
  });

  /** What a build without the record does: writes the same files again, each through a temporary file and a rename. */
  function olderVersionRewrites(path: string, text: string): void {
    writeFileSync(`${path}.tmp`, text);
    renameSync(`${path}.tmp`, path);
  }

  it("keeps a hold an older version turned off and on again, with repos.json back at its old text", () => {
    const id = add();
    cutOffEnable(id);
    const repos = readFileSync(reposPath(), "utf8");
    for (const on of [[], [id]]) {
      olderVersionRewrites(reposPath(), repos);
      olderVersionRewrites(sonarHoldPath(), JSON.stringify({ version: 1, on }));
    }
    expect(recoverSonarHold()).toBe("left");
    expect(holdFile()).toEqual([id]);
    expect(getRepo(id)?.settings).toEqual({ sonar_draft: "on" });
  });

  it("keeps a hold an older version turned on again after a cut-off disable wrote repos.json", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const id = add();
    setRepoSettings(id, { sonar_draft: "on" });
    // repos.json is written, the last hold write fails and the record stays
    hook.keepRecord = true;
    hook.beforeWrite = (path) => {
      if (path === reposPath()) blockWrite(sonarHoldPath());
    };
    expect(() => setRepoSettings(id, { mainBranch: "main" })).toThrow(/sonar-hold\.json/);
    hook.beforeWrite = undefined;
    hook.keepRecord = false;
    unblockWrite(sonarHoldPath());
    olderVersionRewrites(reposPath(), readFileSync(reposPath(), "utf8"));
    expect(recoverSonarHold()).toBe("left");
    expect(holdFile()).toEqual([id]);
    expect(getRepo(id)?.settings).toEqual({ sonar_draft: "on", mainBranch: "main" });
  });

  /** Exports the data folder as another folder than the running one, so the export settles nothing, and imports it. */
  async function exportAndImport(): Promise<string> {
    const root = mkdtempSync(join(tmpdir(), "sonar-hold-copy-"));
    const target = join(root, ".spaghetti-code-foundry");
    const out = join(root, "bundle.tar");
    process.env.FACTORY_HOME = join(root, "elsewhere");
    try {
      await writeBundle({ home, out, selection: DEFAULT_SELECTION, stateIncluded: true, now: Date.now(), foundry: { version: "1.2.3", commit: null }, host: "box" });
      await importBundle({ bundle: out, home: target, userHome: root, version: "1.2.3" });
    } finally {
      process.env.FACTORY_HOME = home;
    }
    return target;
  }
  const inFolder = (folder: string) => ({
    on: (JSON.parse(readFileSync(join(folder, "sonar-hold.json"), "utf8")) as { on: string[] }).on,
    pending: existsSync(join(folder, "sonar-hold.pending.json")),
    aside: readdirSync(folder).filter((n) => n.startsWith("sonar-hold.unresolved.")).length,
  });

  it("undoes a cut-off change through an export and an import, while repos.json is the save's own file", async () => {
    cutOffEnable(add());
    const target = await exportAndImport();
    expect(inFolder(target)).toEqual({ on: [], pending: false, aside: 0 });
    rmSync(join(target, ".."), { recursive: true, force: true });
  });

  it("keeps the hold through an export and an import when an older version wrote the same repos.json again", async () => {
    const id = add();
    cutOffEnable(id);
    olderVersionRewrites(reposPath(), readFileSync(reposPath(), "utf8"));
    const target = await exportAndImport();
    expect(inFolder(target)).toEqual({ on: [id], pending: false, aside: 1 });
    rmSync(join(target, ".."), { recursive: true, force: true });
  });

  it("keeps the record while repos.json cannot be read", () => {
    const id = add();
    cutOffEnable(id);
    chmodSync(reposPath(), 0o000);
    expect(recoverSonarHold()).toBe("waiting");
    expect(existsSync(sonarHoldPendingPath())).toBe(true);
    expect(holdFile()).toEqual([id]);
  });

  it("does not mix a save that commits between the repository read and the recovery check", () => {
    const id = add();
    // a save of another process is half done: the hold file already lists the repository, repos.json has the old text
    const oldText = readFileSync(reposPath(), "utf8");
    setRepoSettings(id, { sonar_draft: "on" });
    const newText = JSON.stringify({ version: 2, repos: JSON.parse(oldText).repos.map((r: Record<string, unknown>) => ({ ...r, settings: { mainBranch: "main" } })) }, null, 2) + "\n";
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    const stamp = (path: string) => {
      const s = statSync(path);
      return `${s.ino}:${s.size}:${s.mtimeMs}`;
    };
    writeFileSync(`${reposPath()}.tmp`, newText);
    const record = { version: 1, before: [], union: [id], after: [id], reposBefore: sha(oldText), reposAfter: sha(newText), reposFileBefore: stamp(reposPath()), reposFileAfter: stamp(`${reposPath()}.tmp`) };
    writeFileSync(sonarHoldPendingPath(), JSON.stringify(record));
    // the lock is held by another process, so the read cannot take it and must be stable without it
    const lock = join(home, "auth.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), String(process.ppid));
    // the writer commits after the first read of repos.json, before the hold's recovery check reads it again
    let committed = false;
    hook.afterRead = (path) => {
      if (path !== reposPath() || committed) return;
      committed = true;
      renameSync(`${reposPath()}.tmp`, reposPath());
    };
    try {
      // a mix (new hold check, old settings) would show the hold on without mainBranch: the read must show one state
      expect(getRepo(id)?.settings).toEqual({ sonar_draft: "on", mainBranch: "main" });
      expect(committed).toBe(true);
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  });

  it("ignores a broken record in reads, and keeps it aside", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const id = add();
    writeFileSync(sonarHoldPendingPath(), "{");
    expect(getRepo(id)?.settings).toBeUndefined();
    expect(logged).toHaveBeenCalledWith(`sonar: sonar-hold.pending.json was broken and is kept as ${unresolved()[0]}`);
    expect(recoverSonarHold()).toBe("none");
    expect(unresolvedTexts()).toEqual(["{"]);
  });

  it("is settled before an export, also one without state", async () => {
    const id = add();
    cutOffEnable(id);
    const out = join(home, "..", `${id}.tar`);
    try {
      await writeBundle({ home, out, selection: { ...DEFAULT_SELECTION, state: false }, stateIncluded: false, now: Date.now(), foundry: { version: "1.2.3", commit: null }, host: "box" });
      const files = new Map<string, string>();
      for await (const m of readTar(createReadStream(out), { keep: () => true })) files.set(m.path, m.content!.toString("utf8"));
      expect(JSON.parse(files.get("data/sonar-hold.json")!)).toEqual({ version: 1, on: [] });
      expect([...files.keys()]).not.toContain("data/sonar-hold.pending.json");
    } finally {
      rmSync(out, { force: true });
    }
  });
});

/** Runs the save in a child that stops itself; resolves with the signal and what it printed. Never waits for ever. */
async function stopDuring(id: string, fileName: string, settings: Record<string, unknown>): Promise<{ signal: NodeJS.Signals | null; output: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", resolve("tests/fixtures/sonar-hold-stop.ts"), id, fileName, "1", JSON.stringify(settings)], {
    env: { ...process.env, FACTORY_HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise((done, fail) => {
      timer = setTimeout(() => fail(new Error(`the child did not stop in time: ${output}`)), 30_000);
      child.once("error", fail);
      child.once("close", (_code, signal) => done({ signal, output }));
    });
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
  }
}

describe("a process stopped between the writes", () => {
  it("before repos.json: the hold is undone after the restart", async () => {
    const id = add();
    expect(await stopDuring(id, "sonar-hold.json", { sonar_draft: "on", mainBranch: "dev" })).toEqual({ signal: "SIGKILL", output: "" });
    expect(holdFile()).toEqual([id]);
    expect(existsSync(sonarHoldPendingPath())).toBe(true);
    expect(recoverSonarHold()).toBe("undone");
    expect(holdFile()).toEqual([]);
    expect(existsSync(sonarHoldPendingPath())).toBe(false);
    expect(getRepo(id)?.settings).toBeUndefined();
    setRepoSettings(id, { mainBranch: "dev" });
    expect(getRepo(id)?.settings).toEqual({ mainBranch: "dev" });
  }, 40_000);

  it("after repos.json: the first read finishes turning the hold off", async () => {
    const id = add();
    setRepoSettings(id, { sonar_draft: "on" });
    expect(await stopDuring(id, "repos.json", { mainBranch: "main" })).toEqual({ signal: "SIGKILL", output: "" });
    expect(holdFile()).toEqual([id]);
    expect(getRepo(id)?.settings).toEqual({ mainBranch: "main" });
    expect(holdFile()).toEqual([]);
    expect(existsSync(sonarHoldPendingPath())).toBe(false);
  }, 40_000);
});
