// What reads the workspace record of a run in a run container (#1473): the evidence's stored diff and the eval controls. No git runs here:
// the record is written by hand and the server's git is a program that does not exist.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordedWorkspaceFiles } from "../src/eval-controls.js";
import { storeRunDiff } from "../src/evidence/finalize.js";
import { sha256Hex } from "../src/evidence/identity.js";
import { REC_BASE, REC_HEAD, writeRecord } from "./workspace-record-fixture.js";

let tmp: string;
let runDir: string;
let workdir: string;
const started = [{ at: "2026-01-01T00:00:00.000Z", ms: 3 }];
const NO_GIT = "/nonexistent/git";

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "scf-record-consumers-")));
  runDir = join(tmp, "run");
  workdir = join(runDir, "workspace");
  mkdirSync(workdir, { recursive: true });
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("storeRunDiff of a run in a run container", () => {
  it("stores the recorded patch of the commits, with the server's git missing and the checkout gone", () => {
    writeRecord(runDir, { commits: "diff --git a/c.txt b/c.txt\n+committed\n" });
    const ref = storeRunDiff({ runDir, workdir: join(tmp, "gone"), containerStarts: started }, REC_BASE, REC_HEAD, NO_GIT);
    const stored = readFileSync(join(runDir, "evidence.diff"), "utf8");
    expect(stored).toBe("diff --git a/c.txt b/c.txt\n+committed\n");
    expect(ref).toEqual({ kind: "diff", path: "evidence.diff", sha256: sha256Hex(Buffer.from(stored)), bytes: stored.length, required: false });
  });

  it("makes no diff, and fails nothing, with no base, another HEAD, no patch or no record", () => {
    const run = { runDir, workdir, containerStarts: started };
    expect(storeRunDiff(run, REC_BASE, REC_HEAD, NO_GIT)).toBeUndefined(); // no record
    writeRecord(runDir);
    expect(storeRunDiff(run, undefined, REC_HEAD, NO_GIT)).toBeUndefined(); // no base
    expect(storeRunDiff(run, REC_BASE, "c".repeat(40), NO_GIT)).toBeUndefined(); // the record is of another HEAD
    expect(existsSync(join(runDir, "evidence.diff"))).toBe(false);
    writeRecord(runDir, { commits: null });
    expect(storeRunDiff(run, REC_BASE, REC_HEAD, NO_GIT)).toBeUndefined(); // the record has no patch of the commits
  });

  it("removes a stored diff of an earlier end when the record has none", () => {
    writeFileSync(join(runDir, "evidence.diff"), "old");
    expect(storeRunDiff({ runDir, workdir, containerStarts: started }, REC_BASE, REC_HEAD, NO_GIT)).toBeUndefined();
    expect(existsSync(join(runDir, "evidence.diff"))).toBe(false);
  });
});

describe("recordedWorkspaceFiles (eval controls)", () => {
  const run = (): { runDir: string; workdir: string } => ({ runDir, workdir });

  it("gives the recorded diff and the recorded untracked files, and runs no git", () => {
    writeFileSync(join(workdir, "new.txt"), "LEAK_NEW\n");
    writeRecord(runDir, { patch: "diff --git a/a.txt b/a.txt\n+LEAK_DIFF\n", status: { staged: [], unstaged: [], untracked: ["new.txt"] } });
    const sink = recordedWorkspaceFiles(run(), 1_000_000);
    expect(sink.unscannable).toEqual([]);
    expect(sink.texts).toEqual([
      { source: "workspace diff", text: "diff --git a/a.txt b/a.txt\n+LEAK_DIFF\n" },
      { source: "workspace/new.txt", text: "LEAK_NEW\n" },
    ]);
  });

  it("cannot scan a workspace with no record, a record with a diff but no status, or no diff", () => {
    const missing = { texts: [], unscannable: [{ source: "workspace", why: "missing" }] };
    expect(recordedWorkspaceFiles(run(), 1000)).toEqual(missing);
    writeRecord(runDir, { status: null });
    expect(recordedWorkspaceFiles(run(), 1000)).toEqual(missing);
    writeRecord(runDir, { diff: false });
    expect(recordedWorkspaceFiles(run(), 1000)).toEqual(missing);
  });

  it("refuses an untracked link, a file that is gone, a file that is too large, and a cut diff", () => {
    symlinkSync("/etc/hosts", join(workdir, "hosts"));
    writeFileSync(join(workdir, "big.txt"), "x".repeat(50));
    writeRecord(runDir, { truncated: true, status: { staged: [], unstaged: [], untracked: ["hosts", "gone.txt", "big.txt"] } });
    const sink = recordedWorkspaceFiles(run(), 40);
    expect(sink.texts.map((t) => t.source)).toEqual(["workspace diff"]);
    expect(sink.unscannable).toEqual([
      { source: "workspace diff", why: "too-big" },
      { source: "workspace/hosts", why: "not-a-file" },
      { source: "workspace/gone.txt", why: "missing" },
      { source: "workspace/big.txt", why: "too-big" },
    ]);
  });

  it("cannot scan a patch whose hash is not the recorded one", () => {
    writeRecord(runDir);
    writeFileSync(join(runDir, "workspace-record-1.diff"), "changed after the record");
    expect(recordedWorkspaceFiles(run(), 1000).unscannable).toEqual([{ source: "workspace", why: "unreadable" }]);
  });
});
