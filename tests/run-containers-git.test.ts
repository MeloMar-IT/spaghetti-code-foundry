// Run containers 10a (#1469): the git that the engine runs on a run's workspace goes through the run container.
// The container is the real step runner in this process with a stand-in for the service; the git is the real git.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundContainerGit, containerGit, containerHeadCommit, containerPathsGit, containerRemoveScratch, readResultFile } from "../src/containers/run-git.js";
import type { StepKeeper } from "../src/containers/kept-steps.js";
import { BlobNotLoaded, headCommitAsync, openRepositoryAt, openRepositoryAtAsync } from "../src/context/repository.js";
import { readCommitFacts, readCommitFactsAsync } from "../src/delivery/git-facts.js";
import { changedPaths, hostPathsGit } from "../src/engine/diff.js";
import type { AsyncGitCall } from "../src/engine/local-git.js";
import { carryDepsInContainer, planCheckPaths } from "../src/engine/plan-carry.js";
import { skillDepsInContainer } from "../src/engine/skill-lock.js";
import type { RunSummary } from "../src/engine/state.js";
import { ConfigSchema } from "../src/config.js";
import { readProjectPins, readProjectPinsAsync } from "../src/skills/project-pins.js";
import { type GitBox, startGitBox } from "./containers-git-box.js";

let base: string;
let box: GitBox;

const git = (args: string[], cwd = box.workspace): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "scf-run-git-")));
  box = startGitBox(base);
  git(["init", "-q", "-b", "main"]);
});
afterEach(async () => {
  await box.stop();
  rmSync(base, { recursive: true, force: true });
});

const commit = (file: string, text: string | Buffer): string => {
  writeFileSync(join(box.workspace, file), text);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", file]);
  return git(["rev-parse", "HEAD"]).trim();
};
const resultFolders = (): string[] => readdirSync(box.container.resultsDir).filter((e) => /^[0-9a-f]{32}$/.test(e));
const scratch = (): string[] => readdirSync("/tmp").filter((e) => e.startsWith("scf-git-"));

describe("containerGit", () => {
  it("gives the exit code, the commit, and a code that is not 0 for a bad revision", async () => {
    const head = commit("a.txt", "one\n");
    const ok = await containerGit(box.container, ["rev-parse", "HEAD"], { cwd: box.workspace });
    expect(ok.code).toBe(0);
    expect(ok.stdout.toString("utf8").trim()).toBe(head);
    expect(box.execs).toHaveLength(1);
    const bad = await containerGit(box.container, ["rev-parse", "--verify", "nope^{commit}"], { cwd: box.workspace });
    expect(bad.code).not.toBe(0);
    expect(bad.failed).toBeUndefined();
  });

  it("passes input, and returns the exact bytes of a binary blob", async () => {
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    commit("bun.lockb", bytes);
    const blob = git(["rev-parse", "HEAD:bun.lockb"]).trim();
    const checked = await containerGit(box.container, ["cat-file", "--batch-check"], { cwd: box.workspace, stdin: `${blob}\n` });
    expect(checked.stdout.toString("utf8")).toBe(`${blob} blob 256\n`);
    const got = await containerGit(box.container, ["cat-file", "blob", blob], { cwd: box.workspace });
    expect(got.stdout.equals(bytes)).toBe(true);
  });

  it("removes the result folder of each call", async () => {
    commit("a.txt", "one\n");
    await containerGit(box.container, ["rev-parse", "HEAD"], { cwd: box.workspace });
    expect(resultFolders()).toEqual([]);
  });

  it("gives tooLarge for more than maxBytes, also while git runs", async () => {
    commit("a.txt", "x".repeat(5000));
    const small = await containerGit(box.container, ["cat-file", "-p", "HEAD:a.txt"], { cwd: box.workspace, maxBytes: 10 });
    expect(small.tooLarge).toBe(true);
    expect(small.stdout).toHaveLength(0);
    // a command that never ends and prints without stopping is aborted by the poll
    const big = commit("b.txt", "y".repeat(200_000));
    expect(big).toMatch(/^[0-9a-f]{40}$/);
    const endless = await containerGit(box.container, ["-c", "alias.spin=!yes", "spin"], { cwd: box.workspace, maxBytes: 100_000, timeoutMs: 20_000 });
    expect(endless.tooLarge).toBe(true);
    expect(resultFolders()).toEqual([]);
  });

  it("fails, and does not reject, for a folder outside the workspace", async () => {
    const r = await containerGit(box.container, ["status"], { cwd: tmpdir() });
    expect(r.failed).toMatch(/outside the workspace/);
    expect(r.code).toBeNull();
  });

  it("does not read a result folder that was replaced by a link", async () => {
    commit("a.txt", "one\n");
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "stdout"), "not from git\n");
    const results = box.container.resultsDir;
    // swap the folder of the step for a link as soon as the step has ended
    const swap = setInterval(() => {
      for (const id of resultFolders()) {
        if (!existsSync(join(results, id, "exit.json"))) continue;
        rmSync(join(results, id), { recursive: true, force: true });
        symlinkSync(outside, join(results, id));
      }
    }, 1);
    const r = await containerGit(box.container, ["rev-parse", "HEAD"], { cwd: box.workspace });
    clearInterval(swap);
    expect(r.stdout.toString("utf8")).not.toContain("not from git");
    expect(r.failed).toBeDefined();
  });

  it("refuses output that the runner masked, and never reads it as a fact", async () => {
    const value = "fake-credential-value-0001";
    await box.stop();
    const held = join(base, "held");
    box = startGitBox(held, { credentialRefs: new Map([[value, "c1"]]) }, [{ id: "c1", value }]);
    git(["init", "-q", "-b", "main"]);
    commit("a.txt", `${value}\n`);
    const r = await containerGit(box.container, ["cat-file", "-p", "HEAD:a.txt"], { cwd: box.workspace });
    expect(r.failed).toBe("output was masked");
    expect(r.stdout).toHaveLength(0);
  });

  it("reads a literal *** that is not a credential as a fact: the runner says what it hid, not the text", async () => {
    const value = "fake-credential-value-0003";
    await box.stop();
    box = startGitBox(join(base, "held"), { credentialRefs: new Map([[value, "c1"]]) }, [{ id: "c1", value }]);
    git(["init", "-q", "-b", "main"]);
    commit("a.txt", "a *** b\n");
    const r = await containerGit(box.container, ["cat-file", "-p", "HEAD:a.txt"], { cwd: box.workspace });
    expect(r.failed).toBeUndefined();
    expect(r.code).toBe(0);
    expect(r.stdout.toString("utf8")).toBe("a *** b\n");
  });

  it("never takes the kept step of the run", async () => {
    commit("a.txt", "one\n");
    let taken = 0;
    const keeper = { take: () => (taken++, undefined), kept: () => false, keeps: () => false } as unknown as StepKeeper;
    const r = await containerGit({ ...box.container, restart: keeper }, ["rev-parse", "HEAD"], { cwd: box.workspace });
    expect(r.code).toBe(0);
    expect(taken).toBe(0);
  });

  it("answers an abort with a result, not a rejection", async () => {
    commit("a.txt", "one\n");
    const controller = new AbortController();
    controller.abort();
    const r = await containerGit(box.container, ["rev-parse", "HEAD"], { cwd: box.workspace, signal: controller.signal });
    expect(r.failed).toBe("cancelled");
    expect(resultFolders()).toEqual([]);
  });

  it("gives the commit of a checkout, and nothing without one", async () => {
    expect(await containerHeadCommit(box.container, box.workspace)).toBeUndefined(); // an unborn HEAD
    const head = commit("a.txt", "one\n");
    expect(await containerHeadCommit(box.container, box.workspace)).toBe(head);
    const bound = boundContainerGit(box.container, box.workspace);
    expect((await bound(["rev-parse", "HEAD"])).stdout.toString("utf8").trim()).toBe(head);
    rmSync(join(box.workspace, ".git"), { recursive: true });
    expect(await containerHeadCommit(box.container, box.workspace)).toBeUndefined();
  });

  it("removes only a private folder of the right name", async () => {
    const keep = join(base, "scf-git-" + "a".repeat(32));
    mkdirSync(keep);
    await containerRemoveScratch(box.container, keep);
    expect(existsSync(keep)).toBe(true);
    await containerRemoveScratch(box.container, "/tmp/scf-git-" + "b".repeat(32) + "/../x");
    expect(existsSync(keep)).toBe(true);
  });
});

describe("the paths fact through the container", () => {
  it("makes a private git folder in /tmp that reads the workspace's objects, and removes it", async () => {
    const head = commit("a.txt", "one\n");
    writeFileSync(join(box.workspace, "new.txt"), "n\n");
    const before = scratch();
    const via = containerPathsGit(box.container);
    const run = via.make(20_000);
    const objects = (await run(box.workspace, ["rev-parse", "--git-path", "objects"])).trim();
    const priv = await via.privateFolder(run, box.workspace, objects, "sha1");
    expect(priv.env.GIT_DIR).toMatch(/^\/tmp\/scf-git-[0-9a-f]{32}$/);
    expect(scratch()).toHaveLength(before.length + 1);
    await run(box.workspace, ["read-tree", head], priv.env);
    await run(box.workspace, ["add", "-A"], priv.env);
    expect((await run(box.workspace, ["ls-files"], priv.env)).split("\n").filter(Boolean)).toEqual(["a.txt", "new.txt"]);
    expect(readFileSync(join(box.workspace, ".git", "index")).length).toBeGreaterThan(0);
    await priv.remove();
    expect(scratch()).toEqual(before);
    // a failed call rejects with an Error, and an aborted one with "cancelled"
    await expect(run(box.workspace, ["rev-parse", "--verify", "nope^{commit}"])).rejects.toThrow(/ended with/);
    const controller = new AbortController();
    controller.abort();
    await expect(via.make(20_000, controller.signal)(box.workspace, ["status"])).rejects.toThrow("cancelled");
  });

  it("lists the same files as on the host, leaves the index as it was and no private folder behind", async () => {
    const first = commit("a.txt", "one\n");
    commit("b.txt", "two\n");
    commit("gone.txt", "bye\n");
    writeFileSync(join(box.workspace, "a.txt"), "changed\n"); // unstaged
    writeFileSync(join(box.workspace, "staged.txt"), "s\n");
    git(["add", "staged.txt"]);
    writeFileSync(join(box.workspace, "new.txt"), "n\n"); // not added
    rmSync(join(box.workspace, "gone.txt")); // deleted
    const indexBefore = readFileSync(join(box.workspace, ".git", "index"));
    const before = scratch();
    const host = await changedPaths(box.workspace, first, { via: hostPathsGit() });
    const inBox = await changedPaths(box.workspace, first, { via: containerPathsGit(box.container) });
    expect(host).toEqual(["a.txt", "b.txt", "gone.txt", "new.txt", "staged.txt"]);
    expect(inBox).toEqual(host);
    expect(readFileSync(join(box.workspace, ".git", "index")).equals(indexBefore)).toBe(true);
    expect(scratch()).toEqual(before);
    expect(box.execs.length).toBeGreaterThan(5);
  });
});

describe("the result reader and the object lookup (#1469 review)", () => {
  const ID = "a".repeat(32);

  it("refuses a FIFO in place of the output without opening it, so it cannot block the server", () => {
    // a FIFO with no writer would block an open; the reader must answer at once, from the file type alone
    const results = join(base, "results");
    mkdirSync(join(results, ID), { recursive: true });
    execFileSync("mkfifo", [join(results, ID, "stdout")]);
    const r = readResultFile(results, ID, "stdout", 100);
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.why).toMatch(/not a plain file/);
  });

  it("reads a plain output file as it was written", () => {
    const results = join(base, "results2");
    mkdirSync(join(results, ID), { recursive: true });
    writeFileSync(join(results, ID, "stdout"), "text\n");
    const r = readResultFile(results, ID, "stdout", 100);
    expect(r).toMatchObject({ ok: true, tooLarge: false });
    expect(r.ok && r.bytes.toString("utf8")).toBe("text\n");
  });

  it("reads blobs with replacement refs off, as the host does", async () => {
    writeFileSync(join(box.workspace, "other.txt"), "other\n");
    const other = git(["hash-object", "-w", join(box.workspace, "other.txt")]).trim();
    commit("package-lock.json", "{}\n");
    const mine = git(["rev-parse", "HEAD:package-lock.json"]).trim();
    git(["replace", mine, other]); // a replacement ref: the host reads the original bytes, and so must the container
    const host = readCommitFacts(box.workspace);
    const inBox = await readCommitFactsAsync(boundContainerGit(box.container, box.workspace));
    expect(inBox).toEqual(host);
    expect(inBox.dependencyLocks[0]?.sha256).toBe(createHash("sha256").update("{}\n").digest("hex"));
  });
});

describe("the other git readers through the container", () => {
  it("reads the commit facts as the host does, with a binary lock file", async () => {
    mkdirSync(join(box.workspace, ".github", "workflows"), { recursive: true });
    writeFileSync(join(box.workspace, "package-lock.json"), "{}\n");
    writeFileSync(join(box.workspace, ".github", "workflows", "ci.yml"), "name: ci\n");
    commit("bun.lockb", Buffer.from(Array.from({ length: 256 }, (_, i) => i)));
    const host = readCommitFacts(box.workspace);
    const inBox = await readCommitFactsAsync(boundContainerGit(box.container, box.workspace));
    expect(inBox).toEqual(host);
    expect(inBox.dependencyLocks.map((l) => l.path)).toContain("bun.lockb");
  });

  it("fails the facts with the call's fault when the output is masked", async () => {
    const value = "fake-credential-value-0002";
    await box.stop();
    box = startGitBox(join(base, "held"), { credentialRefs: new Map([[value, "c1"]]) }, [{ id: "c1", value }]);
    git(["init", "-q", "-b", "main"]);
    writeFileSync(join(box.workspace, "yarn.lock"), `${value}\n`);
    commit("a.txt", "x\n");
    await expect(readCommitFactsAsync(boundContainerGit(box.container, box.workspace))).rejects.toMatchObject({ fault: "missing" });
  });

  it("opens the repository like the host and loads the files in one call", async () => {
    commit("a.txt", "one\n");
    const head = commit("b.txt", Buffer.from([0, 1, 2, 255]));
    const call = boundContainerGit(box.container, box.workspace);
    expect(await headCommitAsync(call, Date.now() + 20_000)).toBe(head);
    const host = openRepositoryAt(box.workspace, head);
    const snap = await openRepositoryAtAsync(call, head);
    expect(snap.entries).toEqual(host.entries);
    expect(() => snap.read("a.txt")).toThrow(BlobNotLoaded);
    const before = box.execs.length;
    await snap.load(["a.txt", "b.txt"]);
    expect(box.execs.length).toBe(before + 1);
    expect(Buffer.from(snap.read("b.txt")).equals(Buffer.from(host.read("b.txt")))).toBe(true);
    expect(Buffer.from(snap.read("a.txt")).toString("utf8")).toBe("one\n");
  });

  it("gives the skill session the commit and, for exclusive capabilities, the pins; nothing without a container or with skills off", async () => {
    const head = commit("a.txt", "one\n");
    const flowDef = { skills: { mode: "planned" } };
    const engine = (over: Record<string, unknown>) => ({ summary: { workdir: box.workspace, flowDef, vars: {} }, config: ConfigSchema.parse({}), container: box.container, ...over }) as unknown as Parameters<typeof skillDepsInContainer>[0];
    const deps = await skillDepsInContainer(engine({}));
    expect(deps.commitOf?.(box.workspace)).toBe(head);
    expect(deps.canonical).toBeUndefined(); // no exclusive capability
    expect(await skillDepsInContainer(engine({ container: undefined }))).toEqual({});
    expect(await skillDepsInContainer(engine({ summary: { workdir: box.workspace, flowDef: { skills: { mode: "off" } }, vars: {} } }))).toEqual({});
    const before = box.execs.length;
    const exclusive = await skillDepsInContainer(engine({ config: ConfigSchema.parse({ skills: { selection: { exclusive: ["testing"] } } }) }));
    expect(exclusive.canonical).toBeDefined();
    expect(box.execs.length).toBeGreaterThan(before + 1); // the head and the pins
  });

  it("gives plan carry both git hooks for post_plan, from the container", async () => {
    const head = commit("a.txt", "one\n");
    const run = { workdir: box.workspace, history: [], vars: {} } as unknown as RunSummary;
    const deps = await carryDepsInContainer(run, "post_plan", box.container);
    expect(deps.commitOf?.(box.workspace)).toBe(head);
    expect(typeof deps.pathsChanged).toBe("function");
    // no record to compare with: nothing was asked, and the answer is "changed"
    expect(planCheckPaths(run)).toBeUndefined();
    expect(deps.pathsChanged?.(box.workspace, head, ["a.txt"])).toBe(true);
  });

  it("gives timeout without a call when the deadline is past, and read-failed for a size that does not match the listing", async () => {
    const seen: string[][] = [];
    const never: AsyncGitCall = async (args) => (seen.push([...args]), { code: 0, stdout: Buffer.alloc(0), stderr: "", timedOut: false, tooLarge: false });
    await expect(headCommitAsync(never, Date.now() - 1)).rejects.toMatchObject({ code: "timeout" });
    expect(seen).toEqual([]);
    const head = commit("a.txt", "one\n");
    const real = boundContainerGit(box.container, box.workspace);
    const lying: AsyncGitCall = async (args, o) => {
      const r = await real(args, o);
      return args[0] === "cat-file" ? { ...r, stdout: Buffer.from(r.stdout.toString("latin1").replace(" 4\n", " 5\n"), "latin1") } : r;
    };
    const snap = await openRepositoryAtAsync(lying, head);
    await expect(snap.load(["a.txt"])).rejects.toMatchObject({ code: "read-failed" });
    expect(() => snap.read("a.txt")).toThrow(BlobNotLoaded);
  });

  it("reads the project pins as the host does: no default branch, then none", async () => {
    commit("a.txt", "one\n");
    const call = boundContainerGit(box.container, box.workspace);
    expect(await readProjectPinsAsync(call)).toEqual(readProjectPins(box.workspace));
    git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    const inBox = await readProjectPinsAsync(call);
    expect(inBox).toEqual(readProjectPins(box.workspace));
    expect(inBox.state).toBe("none");
  });
});
