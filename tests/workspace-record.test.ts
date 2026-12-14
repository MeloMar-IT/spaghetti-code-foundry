// The workspace record of a run in a run container (#1473): what the server writes during the run, and how it reads it back.
// The git of the container is a fake that answers by arguments, so the capture, the publication and the readers run without a process.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FINAL_CAPTURE, recordWorkspace, type RecordDeps } from "../src/containers/workspace-record.js";
import { cutUtf8, ranInContainer, readWorkspaceRecord, recordedBase, recordedCommitPatch, recordedHead, recordedRunDiff, WORKSPACE_RECORD_FILE } from "../src/containers/workspace-record-read.js";
import { runDiff, runDiffAsync, type PathsGit } from "../src/engine/diff.js";
import type { GitOutcome } from "../src/engine/local-git.js";
import type { RunSummary } from "../src/engine/state.js";

const HEAD = "a".repeat(40);
const HEAD2 = "c".repeat(40);
const BASE = "b".repeat(40);

interface World {
  head?: string;
  ref: string;
  staged: string;
  unstaged: string;
  untracked: string;
  log?: string;
  stat: string;
  patch: string;
  commits?: string;
  /** Calls that fail, by their first argument ("log", "ls-files", ...). */
  fail: Set<string>;
  calls: string[];
  inFlight: number;
  maxInFlight: number;
}

const world = (over: Partial<World> = {}): World => ({
  head: HEAD,
  ref: "refs/heads/main",
  staged: "",
  unstaged: "M\0a.txt\0",
  untracked: "new.txt\0",
  log: `abc1234\x1f2026-01-01T00:00:00+00:00\x1fone\x1e\n`,
  stat: " a.txt | 1 +\n",
  patch: "diff --git a/a.txt b/a.txt\n+x\n",
  commits: "diff --git a/c.txt b/c.txt\n+committed\n",
  fail: new Set(),
  calls: [],
  inFlight: 0,
  maxInFlight: 0,
  ...over,
});

const outcome = (stdout: string, code = 0): GitOutcome => ({ code, stdout: Buffer.from(stdout), stderr: "", timedOut: false, tooLarge: false });

/** Counts the calls running at once, so a test can see whether two captures overlap. */
async function counted<T>(w: World, work: () => T): Promise<T> {
  w.inFlight++;
  w.maxInFlight = Math.max(w.maxInFlight, w.inFlight);
  await new Promise((r) => setImmediate(r));
  try {
    return work();
  } finally {
    w.inFlight--;
  }
}

function fakes(w: World): RecordDeps {
  const git: NonNullable<RecordDeps["git"]> = (args) =>
    counted(w, () => {
      w.calls.push(args.join(" "));
      if (w.fail.has(args[0] ?? "")) return outcome("", 128);
      const [a0, a1] = args;
      if (a0 === "rev-parse" && args.includes("HEAD^{commit}")) return w.head ? outcome(`${w.head}\n`) : outcome("", 1);
      if (a0 === "rev-parse") return outcome(`${w.ref}\n`);
      if (a0 === "ls-files") return outcome(args.includes("--others") ? w.untracked : w.staged);
      if (a0 === "log") return w.log === undefined ? outcome("", 128) : outcome(w.log);
      if (a0 === "diff" && args.includes("--cached")) return outcome(w.staged);
      if (a0 === "diff" && args.includes("--name-status")) return outcome(w.unstaged);
      if (a0 === "diff" && a1 === "--no-ext-diff") return w.commits === undefined ? outcome("", 128) : outcome(w.commits);
      return outcome("", 129);
    });
  const via: PathsGit = {
    make: () => (_cwd, args) =>
      counted(w, () => {
        w.calls.push(`via ${args.join(" ")}`);
        if (w.fail.has("via")) throw new Error("git failed");
        if (args[0] === "rev-parse" && args[1] === "HEAD") return `${w.head ?? ""}\n`;
        if (args.includes("--git-path")) return ".git/objects\n";
        if (args.includes("--show-object-format")) return "sha1\n";
        if (args[0] === "diff" && args.includes("--stat")) return w.stat;
        if (args[0] === "diff") return w.patch;
        return "";
      }),
    privateFolder: async () => ({ env: { GIT_DIR: "/tmp/scf-git-fake" }, remove: async () => undefined }),
  };
  return { git, via };
}

let tmp: string;
let runDir: string;
let workdir: string;
const NOW = "2026-01-01T00:00:00.000Z";

const summary = (over: Partial<RunSummary> = {}): RunSummary =>
  ({ runId: "r1", runDir, workdir, flowDef: { workspace: "empty" }, pathsTracked: true, pathsBaseSha: BASE, containerStarts: [{ at: NOW, ms: 5 }], ...over }) as RunSummary;
const engineOf = (s: RunSummary, over: { lost?: () => boolean; signal?: AbortSignal } = {}) => ({ summary: s, ...over });
const files = (): string[] => readdirSync(runDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "scf-ws-record-")));
  runDir = join(tmp, "run");
  workdir = join(runDir, "workspace");
  mkdirSync(join(workdir, ".git"), { recursive: true });
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("recordWorkspace", () => {
  it("records HEAD, branch, the run diff, the status, the log and the commits' patch", async () => {
    const w = world({ staged: "A\0s.txt\0" });
    await recordWorkspace(engineOf(summary()), "build", fakes(w));
    const rec = readWorkspaceRecord(runDir);
    expect(rec).toMatchObject({ version: 1, step: "build", head: HEAD, branch: "main" });
    expect(rec?.status).toEqual({ staged: [{ status: "A", path: "s.txt" }], unstaged: [{ status: "M", path: "a.txt" }], untracked: ["new.txt"] });
    expect(rec?.log).toEqual([{ sha: "abc1234", date: "2026-01-01T00:00:00+00:00", subject: "one" }]);
    expect(recordedRunDiff(runDir)).toEqual({ base: BASE, stat: w.stat, patch: w.patch, truncated: false });
    expect(recordedHead(runDir)).toBe(HEAD);
    expect(recordedCommitPatch(runDir, BASE, HEAD)).toBe(w.commits);
    expect(recordedCommitPatch(runDir, BASE, HEAD2)).toBeUndefined();
    expect(recordedCommitPatch(runDir, HEAD2, HEAD)).toBeUndefined();
    expect(statSync(join(runDir, WORKSPACE_RECORD_FILE)).mode & 0o777).toBe(0o600);
    expect(files().filter((n) => n.startsWith("workspace-record")).length).toBe(3);
  });

  it("serves the record through runDiffAsync and runDiff of a container run, and the live diff only when asked for the container's git", async () => {
    const w = world();
    const s = summary({ workdir: join(tmp, "gone") });
    await recordWorkspace(engineOf(summary()), "build", fakes(w));
    // the workspace is not there and the server's git would fail: the answer is the record
    expect(await runDiffAsync(s, { gitBin: "/nonexistent/git" })).toEqual({ base: BASE, stat: w.stat, patch: w.patch, truncated: false });
    expect(runDiff(s, { gitBin: "/nonexistent/git" }).patch).toBe(w.patch);
    expect((await runDiffAsync(s, { select: (p) => p.slice(0, 5) })).patch).toBe(w.patch.slice(0, 5));
    const live = await runDiffAsync(summary(), { via: fakes(world({ patch: "live\n" })).via! });
    expect(live.patch).toBe("live\n");
  });

  it("gives an empty diff for a container run without a record", async () => {
    expect(await runDiffAsync(summary())).toEqual({ stat: "", patch: "", truncated: false });
    expect(runDiff(summary())).toEqual({ stat: "", patch: "", truncated: false });
  });

  it("moves forward: a new generation replaces the old one, and the old patch file goes after the new record is published", async () => {
    const w = world();
    const e = engineOf(summary());
    await recordWorkspace(e, "one", fakes(w));
    const first = readWorkspaceRecord(runDir)?.diff?.file;
    w.patch = "diff --git a/b.txt b/b.txt\n+y\n";
    w.head = HEAD2;
    w.commits = "diff --git a/d.txt b/d.txt\n+more\n";
    await recordWorkspace(e, "two", fakes(w));
    const rec = readWorkspaceRecord(runDir);
    expect(rec?.step).toBe("two");
    expect(rec?.head).toBe(HEAD2);
    expect(rec?.diff?.file).not.toBe(first);
    expect(recordedRunDiff(runDir).patch).toBe(w.patch);
    expect(recordedCommitPatch(runDir, BASE, HEAD2)).toBe(w.commits);
    // the JSON and the two patch files of this generation only
    expect(files().filter((n) => n.startsWith("workspace-record"))).toHaveLength(3);
    expect(files()).not.toContain(first);
  });

  it("keeps a patch of many multibyte characters within the byte limit, cut at a character, and the reader still gives it", async () => {
    // 1.1 million 'ü' is 2.2 million UTF-8 bytes but only 1.1 million characters: the byte limit is the one that applies
    const big = `diff --git a/u.txt b/u.txt\n+${"ü".repeat(1_100_000)}\n`;
    await recordWorkspace(engineOf(summary()), "one", fakes(world({ patch: big })));
    const rec = readWorkspaceRecord(runDir);
    expect(rec?.diff?.truncated).toBe(true);
    const d = recordedRunDiff(runDir);
    expect(d.patch.startsWith("diff --git a/u.txt")).toBe(true);
    expect(Buffer.byteLength(d.patch, "utf8")).toBeLessThanOrEqual(2_000_000);
    expect(d.patch.includes("�")).toBe(false);
    expect(d.truncated).toBe(true);
    expect(d.patch.length).toBeGreaterThan(900_000);
  });

  it("reuses the patch of the commits while the base and HEAD stay", async () => {
    const w = world();
    const e = engineOf(summary());
    await recordWorkspace(e, "one", fakes(w));
    await recordWorkspace(e, "two", fakes(w));
    expect(w.calls.filter((c) => c.startsWith("diff --no-ext-diff --no-textconv --no-color"))).toHaveLength(1);
    expect(recordedCommitPatch(runDir, BASE, HEAD)).toBe(w.commits);
  });

  it("makes no patch of the commits without a base, and says nothing of a diff then", async () => {
    await recordWorkspace(engineOf(summary({ pathsBaseSha: undefined })), "one", fakes(world()));
    const rec = readWorkspaceRecord(runDir);
    expect(rec?.head).toBe(HEAD);
    expect(rec?.diff).toBeUndefined();
    expect(rec?.commits).toBeUndefined();
    expect(recordedRunDiff(runDir)).toEqual({ stat: "", patch: "", truncated: false });
    expect(recordedCommitPatch(runDir, undefined, HEAD)).toBeUndefined();
  });

  it("never lets two captures of a run run at once", async () => {
    const w = world();
    const e = engineOf(summary());
    const deps = fakes(w);
    await Promise.all([recordWorkspace(e, "a", deps), recordWorkspace(e, "b", deps), recordWorkspace(e, "c", deps)]);
    expect(w.maxInFlight).toBe(1);
    expect(readWorkspaceRecord(runDir)?.step).toBe("c");
  });

  it("leaves out a part that cannot be read, and does not keep the one of an earlier capture", async () => {
    const w = world();
    const e = engineOf(summary());
    await recordWorkspace(e, "one", fakes(w));
    expect(readWorkspaceRecord(runDir)?.log).toHaveLength(1);
    w.fail = new Set(["log", "via"]);
    await recordWorkspace(e, "two", fakes(w));
    const rec = readWorkspaceRecord(runDir);
    expect(rec?.step).toBe("two");
    expect(rec?.log).toBeUndefined();
    expect(rec?.diff).toBeUndefined();
    expect(rec?.status).toBeDefined();
    expect(rec?.head).toBe(HEAD);
    expect(files().filter((n) => /^workspace-record-\d+\.diff$/.test(n))).toEqual([]);
    w.fail = new Set(["ls-files"]);
    await recordWorkspace(e, "three", fakes(w));
    expect(readWorkspaceRecord(runDir)?.status).toBeUndefined();
  });

  it("removes the old record when the new one cannot be written", async () => {
    const w = world();
    const e = engineOf(summary());
    await recordWorkspace(e, "one", fakes(w));
    expect(readWorkspaceRecord(runDir)).toBeDefined();
    w.log = `abc1234\x1f2026-01-01T00:00:00+00:00\x1f${"x".repeat(5000)}\x1e`; // a subject over the limit of the record
    await recordWorkspace(e, "two", fakes(w));
    expect(readWorkspaceRecord(runDir)).toBeUndefined();
    expect(files().filter((n) => n.startsWith("workspace-record"))).toEqual([]);
  });

  it("sweeps a patch file that no record names, and goes on after its generation number", async () => {
    writeFileSync(join(runDir, "workspace-record-9.diff"), "left over from an interrupted write");
    writeFileSync(join(runDir, "workspace-record-9.diff.tmp-ab"), "x");
    await recordWorkspace(engineOf(summary()), "one", fakes(world()));
    expect(readWorkspaceRecord(runDir)?.diff?.file).toBe("workspace-record-10.diff");
    expect(files()).not.toContain("workspace-record-9.diff");
    expect(files()).not.toContain("workspace-record-9.diff.tmp-ab");
  });

  it("writes nothing for a run that has another owner, and keeps the record it has", async () => {
    const w = world();
    await recordWorkspace(engineOf(summary()), "one", fakes(w));
    await recordWorkspace(engineOf(summary(), { lost: () => true }), "two", fakes(w));
    expect(readWorkspaceRecord(runDir)?.step).toBe("one");
    // lost while the git calls were running
    let calls = 0;
    const deps = fakes(w);
    await recordWorkspace(engineOf(summary(), { lost: () => ++calls > 1 }), "three", deps);
    expect(readWorkspaceRecord(runDir)?.step).toBe("one");
  });

  it("writes nothing for a step that ends in a cancelled run, but the last capture does", async () => {
    const w = world();
    const cancelled = new AbortController();
    cancelled.abort();
    await recordWorkspace(engineOf(summary(), { signal: cancelled.signal }), "one", fakes(w));
    expect(readWorkspaceRecord(runDir)).toBeUndefined();
    await recordWorkspace(engineOf(summary(), { signal: cancelled.signal }), FINAL_CAPTURE, fakes(w));
    expect(readWorkspaceRecord(runDir)?.step).toBe(FINAL_CAPTURE);
  });

  it("records a workspace with no repository yet as a record with no part in it", async () => {
    rmSync(join(workdir, ".git"), { recursive: true });
    const w = world();
    await recordWorkspace(engineOf(summary()), "one", fakes(w));
    const rec = readWorkspaceRecord(runDir);
    expect(rec).toMatchObject({ version: 1, step: "one" });
    expect(rec?.head).toBeUndefined();
    expect(rec?.status).toBeUndefined();
    expect(w.calls).toEqual([]);
  });

  it("records an empty list of commits for a repository with no commit yet", async () => {
    await recordWorkspace(engineOf(summary()), "one", fakes(world({ head: undefined, staged: "x.txt\0" })));
    const rec = readWorkspaceRecord(runDir);
    expect(rec?.head).toBeUndefined();
    expect(rec?.log).toEqual([]);
    expect(rec?.status?.staged).toEqual([{ status: "A", path: "x.txt" }]);
  });
});

describe("cutUtf8", () => {
  it("cuts at a byte limit without splitting a character, and keeps a text within the limit whole", () => {
    expect(cutUtf8("abc", 3)).toEqual({ text: "abc", cut: false });
    // "é" is two bytes: a cut after one byte of it must give back the whole text before it
    expect(cutUtf8("aé", 2)).toEqual({ text: "a", cut: true });
    expect(cutUtf8("aé", 3)).toEqual({ text: "aé", cut: false });
    // a four-byte character (an emoji) cut in the middle goes back to where it starts
    expect(cutUtf8("x😀", 3)).toEqual({ text: "x", cut: true });
    expect(cutUtf8("😀", 0)).toEqual({ text: "", cut: true });
  });
});

describe("recordedBase", () => {
  it("gives the base only when the record was made from it", async () => {
    await recordWorkspace(engineOf(summary()), "one", fakes(world()));
    expect(recordedBase(runDir, BASE)).toBe(BASE);
    expect(recordedBase(runDir, HEAD2)).toBeUndefined();
    expect(recordedBase(runDir, undefined)).toBeUndefined();
  });
});

describe("reading the record", () => {
  it("gives nothing for a record that is not JSON, has another version, a wrong shape or a file name that leaves the folder", async () => {
    await recordWorkspace(engineOf(summary()), "one", fakes(world()));
    const good = JSON.parse(readFileSync(join(runDir, WORKSPACE_RECORD_FILE), "utf8"));
    const write = (v: unknown): void => writeFileSync(join(runDir, WORKSPACE_RECORD_FILE), typeof v === "string" ? v : JSON.stringify(v));
    write("{not json");
    expect(readWorkspaceRecord(runDir)).toBeUndefined();
    write({ ...good, version: 2 });
    expect(readWorkspaceRecord(runDir)).toBeUndefined();
    write({ ...good, extra: true });
    expect(readWorkspaceRecord(runDir)).toBeUndefined();
    write({ ...good, diff: { ...good.diff, file: "../x.diff" } });
    expect(readWorkspaceRecord(runDir)).toBeUndefined();
    write(good);
    expect(readWorkspaceRecord(runDir)?.step).toBe("one");
    expect(recordedRunDiff(join(tmp, "nowhere"))).toEqual({ stat: "", patch: "", truncated: false });
  });

  it("gives no patch when the file's hash is not the recorded one", async () => {
    await recordWorkspace(engineOf(summary()), "one", fakes(world()));
    const rec = readWorkspaceRecord(runDir);
    writeFileSync(join(runDir, rec!.diff!.file), "diff --git a/evil b/evil\n");
    writeFileSync(join(runDir, rec!.commits!.file), "diff --git a/evil b/evil\n");
    expect(recordedRunDiff(runDir).patch).toBe("");
    expect(recordedCommitPatch(runDir, BASE, HEAD)).toBeUndefined();
  });

  it("does not follow a link in the run folder", async () => {
    await recordWorkspace(engineOf(summary()), "one", fakes(world()));
    const rec = readWorkspaceRecord(runDir);
    const outside = join(tmp, "outside.diff");
    writeFileSync(outside, "outside");
    rmSync(join(runDir, rec!.diff!.file));
    // a link in place of the patch file: its target is outside the run folder
    symlinkSync(outside, join(runDir, rec!.diff!.file));
    expect(recordedRunDiff(runDir).patch).toBe("");
  });

  it("knows a container run by its starts, not by a setting", () => {
    expect(ranInContainer({ containerStarts: [{ at: NOW, ms: 1 }] })).toBe(true);
    expect(ranInContainer({ containerStarts: [] })).toBe(false);
    expect(ranInContainer({})).toBe(false);
  });
});
