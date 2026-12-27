import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileIo, runCli } from "../tools/next-version.mjs";

const TOOL = fileURLToPath(new URL("../tools/next-version.mjs", import.meta.url));

// The writes of the version tool on a real disk (#1915): the real file I/O (temporary file, then rename) on real temporary folders,
// with a file system that stops after N operations, runs out of space halfway through a file, or refuses a rename.
const PKG = (v: string) => `{\n  "name": "x",\n  "version": "${v}",\n  "type": "module"\n}\n`;
const LOCK = (v: string) => `{\n  "name": "x",\n  "version": "${v}",\n  "lockfileVersion": 3,\n  "packages": {\n    "": {\n      "name": "x",\n      "version": "${v}"\n    }\n  }\n}\n`;
const CHANGELOG = "# Changelog\n\nIntro.\n\n## Unreleased\n\n- Added (#1): a thing\n- Fixed (#2): a bug\n\n## 0.4.0 — 2026-01-01\n\n- Added (#0): old\n";
const RAISED = "VERSION: raised 0.4.0 → 0.5.0 (minor)";

type Faults = {
  stopAfter?: number; // every write, rename and remove after the N-th one throws, as if the process had been stopped there
  failWrite?: { path: string; times: number; partial?: boolean }; // a full disk on the temporary file of this path (partial: after a first part of the bytes)
  failRename?: { path: string; times: number }; // a rename into this path fails
};

let dir: string;
const state = () => join(dir, "state");
const FILES = () => ({ pkg: join(dir, "package.json"), lock: join(dir, "package-lock.json"), log: join(dir, "docs", "CHANGELOG.md") });
const ORIGINAL = { pkg: PKG("0.4.0"), lock: LOCK("0.4.0"), log: CHANGELOG };
type Texts = { pkg: string; lock: string; log: string };

const seed = () => {
  mkdirSync(join(dir, "docs"), { recursive: true });
  const f = FILES();
  writeFileSync(f.pkg, ORIGINAL.pkg);
  writeFileSync(f.lock, ORIGINAL.lock);
  writeFileSync(f.log, ORIGINAL.log);
  writeFileSync(join(dir, "main-package.json"), PKG("0.4.0"));
};
const snapshot = (): Texts => {
  const f = FILES();
  return { pkg: readFileSync(f.pkg, "utf8"), lock: readFileSync(f.lock, "utf8"), log: readFileSync(f.log, "utf8") };
};

/** The real node:fs functions; the write, rename and remove ones are counted and can fail. */
const faultFs = (faults: Faults) => {
  let ops = 0;
  let writeFails = 0;
  let renameFails = 0;
  const step = () => {
    ops++;
    if (faults.stopAfter !== undefined && ops > faults.stopAfter) throw new Error("stopped");
  };
  return {
    count: () => ops,
    fs: {
      statSync,
      readFileSync,
      mkdirSync,
      writeFileSync: (path: string, text: string) => {
        step();
        const fw = faults.failWrite;
        if (fw && path.startsWith(`${fw.path}.tmp-`) && writeFails < fw.times) {
          writeFails++;
          if (fw.partial === true) writeFileSync(path, text.slice(0, Math.floor(text.length / 2)));
          throw new Error("ENOSPC: no space left on device");
        }
        writeFileSync(path, text);
      },
      renameSync: (from: string, to: string) => {
        step();
        const fr = faults.failRename;
        if (fr && to === fr.path && renameFails < fr.times) {
          renameFails++;
          throw new Error("EIO: rename failed");
        }
        renameSync(from, to);
      },
      rmSync: (path: string, opts: { force: boolean }) => {
        step();
        rmSync(path, opts);
      },
    },
  };
};

const run = (faults: Faults) => {
  const f = faultFs(faults);
  const lines: string[] = [];
  const code = runCli(["bump", join(dir, "main-package.json"), "--dir", dir, "--date", "2026-12-22", "--state", state()], { env: {}, out: (l: string) => lines.push(l), ...fileIo(f.fs) });
  return { code, out: lines.join("\n"), count: f.count };
};
const names = (d: string) => (existsSync(d) ? readdirSync(d) : []);
const tmpFiles = () => [...names(dir), ...names(join(dir, "docs")), ...names(state())].filter((n) => n.includes(".tmp-"));
const journalFiles = () => names(state()).filter((n) => n === "journal.json" || n.endsWith(".orig"));
const KEYS = ["pkg", "lock", "log"] as const;

describe("the version tool on a real disk", () => {
  let reference: Texts;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "scf-next-version-disk-"));
    seed();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // the files of an undisturbed run, made once in a folder of their own
  const makeReference = (): { texts: Texts; ops: number } => {
    const r = run({});
    expect(r.out).toBe(RAISED);
    return { texts: snapshot(), ops: r.count() };
  };

  it("changes exactly the three files and leaves no journal and no temporary file", () => {
    const { texts, ops } = makeReference();
    expect(ops).toBeGreaterThan(10);
    expect(JSON.parse(texts.pkg).version).toBe("0.5.0");
    expect(texts.log.match(/^## 0\.5\.0 — /gm)).toHaveLength(1);
    expect(tmpFiles()).toEqual([]);
    expect(journalFiles()).toEqual([]);
    expect(statSync(join(dir, "package.json")).isFile()).toBe(true);
  });

  it("a stop after any file operation, then a run, ends with the reference files and a clean journal folder", () => {
    const { texts: ref, ops } = makeReference();
    reference = ref;
    for (let n = 0; n <= ops; n++) {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      seed();
      run({ stopAfter: n });
      // never a partly written file: each is its original or its finished version
      const after = snapshot();
      for (const k of KEYS) expect([n, k, after[k] === ORIGINAL[k] || after[k] === reference[k]]).toEqual([n, k, true]);
      const again = run({});
      expect([n, again.code]).toEqual([n, 0]);
      expect([n, again.out === RAISED || again.out.startsWith("VERSION: unchanged")]).toEqual([n, true]);
      expect([n, snapshot()]).toEqual([n, reference]);
      expect([n, journalFiles()]).toEqual([n, []]);
      expect(JSON.parse(snapshot().pkg).version).toBe("0.5.0");
      expect(snapshot().log).not.toContain("## 0.4.1");
    }
  });

  for (const key of KEYS) {
    for (const partial of [false, true]) {
      it(`a full disk on the temporary file of ${key}${partial ? " after part of the bytes" : ""}: put back, no temporary file, the next run raises`, () => {
        reference = makeReference().texts;
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        seed();
        const r = run({ failWrite: { path: FILES()[key], times: 1, partial } });
        expect(r.code).toBe(1);
        expect(r.out).toContain("put back");
        expect(snapshot()).toEqual(ORIGINAL);
        expect(tmpFiles()).toEqual([]);
        const next = run({});
        expect([next.code, next.out]).toEqual([0, RAISED]);
        expect(snapshot()).toEqual(reference);
      });
    }

    it(`a rename into ${key} that fails: put back, no temporary file, the next run raises`, () => {
      reference = makeReference().texts;
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      seed();
      const r = run({ failRename: { path: FILES()[key], times: 1 } });
      expect(r.code).toBe(1);
      expect(r.out).toContain("put back");
      expect(snapshot()).toEqual(ORIGINAL);
      expect(tmpFiles()).toEqual([]);
      const next = run({});
      expect([next.code, next.out]).toEqual([0, RAISED]);
      expect(snapshot()).toEqual(reference);
    });
  }

  it("a full disk on the journal changes none of the three files, and the next run raises", () => {
    reference = makeReference().texts;
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    seed();
    const r = run({ failWrite: { path: join(state(), "journal.json"), times: 1, partial: true } });
    expect(r.code).toBe(1);
    expect(r.out).toContain("the journal could not be written");
    expect(snapshot()).toEqual(ORIGINAL);
    expect(tmpFiles()).toEqual([]);
    const next = run({});
    expect([next.code, next.out]).toEqual([0, RAISED]);
    expect(snapshot()).toEqual(reference);
    expect(journalFiles()).toEqual([]);
  });

  it("a write and its put-back both fail: the journal is kept, and the next run restores the files and raises", () => {
    reference = makeReference().texts;
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    seed();
    const r = run({ failRename: { path: FILES().log, times: 2 } });
    expect(r.code).toBe(1);
    expect(r.out).toContain("the journal is kept");
    expect(existsSync(join(state(), "journal.json"))).toBe(true);
    expect(snapshot()).toEqual(ORIGINAL);
    const next = run({});
    expect([next.code, next.out]).toEqual([0, RAISED]);
    expect(snapshot()).toEqual(reference);
    expect(journalFiles()).toEqual([]);
  });
});

// A real process that is killed between two replacements (no cleanup code runs), then a fresh process that is the real CLI.
describe("the version tool across a real process kill", () => {
  // the child: the real I/O, but the process exits just before the second of the three files is renamed into place
  const CHILD = `
    import { statSync, readFileSync, writeFileSync, renameSync, rmSync, mkdirSync } from "node:fs";
    const { runCli, fileIo } = await import(process.env.TOOL_URL);
    const targets = [process.env.LOG, process.env.LOCK, process.env.PKG];
    let seen = 0;
    const fs = { statSync, readFileSync, writeFileSync, rmSync, mkdirSync, renameSync: (from, to) => {
      if (targets.includes(to) && ++seen === 2) process.exit(7);
      renameSync(from, to);
    } };
    process.exitCode = runCli(JSON.parse(process.env.BUMP_ARGS), { env: {}, out: (l) => console.log(l), ...fileIo(fs) });
  `;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "scf-next-version-kill-"));
    seed();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("a process killed between two replacements leaves the log new and the rest original; a fresh process restores and raises", () => {
    // the reference: an undisturbed run in this same folder, then the originals again
    const ref = run({});
    expect(ref.out).toBe(RAISED);
    const reference = snapshot();
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    seed();
    const main = join(dir, "main-package.json");
    const args = ["bump", main, "--dir", dir, "--date", "2026-12-22", "--state", state()];
    const f = FILES();
    const killed = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD], {
      env: { ...process.env, TOOL_URL: pathToFileURL(TOOL).href, BUMP_ARGS: JSON.stringify(args), LOG: f.log, LOCK: f.lock, PKG: f.pkg },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(killed.error).toBeUndefined();
    expect(killed.status).toBe(7);
    // the checkpoint: the log is replaced, the lock and package.json are not, the journal is kept, and the lock's temporary file is left by that process
    expect(snapshot()).toEqual({ pkg: ORIGINAL.pkg, lock: ORIGINAL.lock, log: reference.log });
    expect(existsSync(join(state(), "journal.json"))).toBe(true);
    expect(names(dir).some((n) => n.startsWith("package-lock.json.tmp-"))).toBe(true);
    // a fresh process (the real CLI) puts the originals back and raises
    const recovered = spawnSync(process.execPath, [TOOL, ...args], { env: { ...process.env }, encoding: "utf8", timeout: 30_000 });
    expect(recovered.error).toBeUndefined();
    expect(recovered.status).toBe(0);
    expect(recovered.stdout.trim()).toBe(RAISED);
    expect(snapshot()).toEqual(reference);
    expect(journalFiles()).toEqual([]);
  });
});
