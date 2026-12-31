import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resetIssueListReads } from "../../src/queue/issue-list.js";

export const claudeBin = resolve("tests/fixtures/fake-claude.mjs");

/** An issue as the fake gh stores it (the REST shape). */
export interface FakeIssue {
  number: number;
  /** The capitalised forms are for tests of a store that answers in upper case (#2085). */
  state: "open" | "closed" | "OPEN" | "Open";
  state_reason: string | null;
  title: string;
  body: string;
  labels: { name: string }[];
  html_url: string;
  created_at: string;
  closed_at: string | null;
  updated_at?: string;
  /** Set to make the "issue" a pull request. */
  pull_request?: unknown;
}

/** A review thread as the fake gh prints it (the shape the store reads). */
export interface FakeThread {
  id: string; isResolved: boolean; isOutdated: boolean; path: string; line: number; comments: number; author: string; body: string; reviewId: number; mine?: boolean;
  /** The feedback fields of #1737, as the store's jq prints them (all optional). */
  resolvedBy?: string; minimized?: boolean; up?: string[]; down?: string[]; replies?: { author: string; body: string }[];
}

/** A planted thread: one comment by `foundry-owner` in review 1, unresolved, unless `o` says otherwise. */
export function fakeThread(id: string, o: Partial<FakeThread> = {}): FakeThread {
  return { id, isResolved: false, isOutdated: false, path: "src/app.js", line: 2, comments: 1, author: "foundry-owner", body: `Comment of ${id}`, reviewId: 1, ...o };
}

/** A release as the fake gh stores it (the REST shape). */
export interface FakeRelease {
  id: number;
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  created_at: string;
  body: string;
  html_url: string;
  upload_url: string;
  name?: string;
  target_commitish?: string;
  assets: { id: number; name: string; size: number; text?: string }[];
}

/** A planted release (a published one when `draft` is false); the URLs are made from the id. */
export function fakeRelease(id: number, tag: string, o: Partial<FakeRelease> = {}): FakeRelease {
  return {
    id, tag_name: tag, draft: true, prerelease: true, created_at: "2025-01-01T00:00:00Z", body: "", name: tag, assets: [],
    html_url: `https://github.com/acme/app/releases/tag/${o.draft === false ? tag : `untagged-${id}`}`,
    upload_url: `https://uploads.github.com/repos/acme/app/releases/${id}/assets{?name,label}`,
    ...o,
  };
}

/** One call of the fake gh as the auth log has it ("-" when a token was not set). */
export interface AuthRow {
  token: string;
  githubToken: string;
  enterpriseToken: string;
  /** "host" when GH_CONFIG_DIR was not set, else the number of entries in that folder. */
  configDir: string;
  args: string;
}

/**
 * Puts a `git` wrapper next to the fake `gh`: the https address `url` is the fake remote, and every call logs the
 * GIT_ALLOW_PROTOCOL it got. Call it after fakeGithub(); that one's restore() undoes it. Only blocks that clone or push need it.
 */
export function fakeGit(gh: { tmp: string }, url = "https://github.com/acme/app") {
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const log = join(gh.tmp, "git.log");
  writeFileSync(log, "");
  copyFileSync(resolve("tests/fixtures/fake-git.sh"), join(gh.tmp, "bin", "git"));
  chmodSync(join(gh.tmp, "bin", "git"), 0o755);
  Object.assign(process.env, { FAKE_GIT_REAL: real, FAKE_GIT_LOG: log, FAKE_GIT_URL: url });
  return { log: () => readFileSync(log, "utf8") };
}

/**
 * Puts a fake `ssh` next to the fake `gh` (see tests/fixtures/fake-ssh.sh): it serves the fake remote over ssh and logs every call.
 * Call it after fakeGithub(); that one's restore() undoes it.
 */
export function fakeSsh(gh: { tmp: string }) {
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const log = join(gh.tmp, "ssh.log");
  writeFileSync(log, "");
  copyFileSync(resolve("tests/fixtures/fake-ssh.sh"), join(gh.tmp, "bin", "ssh"));
  chmodSync(join(gh.tmp, "bin", "ssh"), 0o755);
  Object.assign(process.env, { FAKE_GIT_REAL: real, FAKE_SSH_LOG: log });
  delete process.env.FAKE_SSH_FAIL;
  return { log: () => readFileSync(log, "utf8") };
}

/**
 * A temp dir with a bare git remote (one commit on main) and a fake `gh` on PATH that
 * clones that remote and logs every call. Call restore() when done.
 */
export function fakeGithub() {
  const env = { ...process.env };
  const tmp = mkdtempSync(join(tmpdir(), "factory-gh-"));
  const seed = join(tmp, "seed");
  const remote = join(tmp, "remote.git");
  mkdirSync(seed);
  const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe", encoding: "utf8" });
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "README.md"), "hi\n");
  git(seed, "add", ".");
  git(seed, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  git(tmp, "clone", "-q", "--bare", seed, remote);
  // A status comment has its marker on the last line; a comment that only quotes the marker is not one.
  const STATUS_END = /<!-- (?:claude-factory|spaghetti-code-foundry) status -->$/;
  const logged = () =>
    [...readFileSync(join(tmp, "gh.log"), "utf8").matchAll(/^--- comment on #(\d+):\n([\s\S]*?)\n--- end comment$/gm)].map((m) => ({ issue: Number(m[1]), body: m[2]!.trimEnd() }));

  // Retired flows (no longer shipped) are test material: make them repo flows of the test repository.
  const flowsDir = join(tmp, ".claude-factory", "flows");
  mkdirSync(flowsDir, { recursive: true });
  for (const f of readdirSync(resolve("tests/fixtures/flows"))) copyFileSync(resolve("tests/fixtures/flows", f), join(flowsDir, f));

  const bin = join(tmp, "bin");
  mkdirSync(bin);
  symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(bin, "gh"));
  const ghLog = join(tmp, "gh.log");
  writeFileSync(ghLog, "");
  const issuesFile = `${ghLog}.issues.json`;
  const labelsFile = `${ghLog}.labels`;
  const releasesFile = `${ghLog}.releases.json`;
  // The status comments the Foundry remembers must not leak from one test into the next.
  rmSync(join(process.env.FACTORY_HOME ?? tmp, "status-comments.json"), { force: true });
  rmSync(join(process.env.FACTORY_HOME ?? tmp, "issue-states"), { recursive: true, force: true });
  rmSync(join(process.env.FACTORY_HOME ?? tmp, "issue-lists"), { recursive: true, force: true });
  resetIssueListReads();
  Object.assign(process.env, {
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_GH_LOG: ghLog,
    FAKE_GH_REMOTE: remote,
    FAKE_GH_CI_SETTLE: "0",
    FACTORY_VAR_CI_SETTLE_SEC: "0",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  });

  return {
    tmp,
    remote,
    ghLog: () => readFileSync(ghLog, "utf8"),
    /** Every comment the fake gh logged (up to its hidden marker), the status comments left out. */
    comments: () => logged().filter((c) => !STATUS_END.test(c.body)),
    /** The status comments that were created. */
    statusComments: () => logged().filter((c) => STATUS_END.test(c.body)),
    /** The status comments that were edited (the id and the new text). */
    statusEdits: () =>
      [...readFileSync(ghLog, "utf8").matchAll(/^--- comment edit (\d+):\n([\s\S]*?<!-- claude-factory status -->)/gm)].map((m) => ({ id: m[1]!, body: m[2]! })),
    /** The ids of the comments that were deleted. */
    statusDeletes: () => [...readFileSync(ghLog, "utf8").matchAll(/^--- comment delete (\d+)$/gm)].map((m) => m[1]!),
    /** The issues the fake gh made through the REST API (oldest first). */
    bugIssues: (): FakeIssue[] => (existsSync(issuesFile) ? (JSON.parse(readFileSync(issuesFile, "utf8")) as FakeIssue[]) : []),
    /** Replaces them (close, reopen, set state_reason and closed_at, remove a label, add an issue). */
    setBugIssues: (list: FakeIssue[]) => writeFileSync(issuesFile, JSON.stringify(list)),
    /** The pull requests the fake gh knows (`api repos/…/pulls/<n>`); a number that is not here is a 404. */
    setPulls: (list: { number: number; state: "open" | "closed"; merged?: boolean }[]) => writeFileSync(`${ghLog}.pulls.json`, JSON.stringify(list)),
    /** The pull request `pr view` answers for the pr-review flow (`gh pr view --json number,state,title,body,baseRefName,headRefOid`); without it the view fails. */
    setPrView: (v: { number: number; state: string; title: string; body: string; baseRefName: string; headRefOid: string }) => writeFileSync(`${ghLog}.pr-view.json`, JSON.stringify(v)),
    /** The reviews of the pull request: planted by a test, and kept by the fake review POST. */
    prReviews: (): { body: string; commitId: string; login: string; id?: number }[] => (existsSync(`${ghLog}.pr-reviews.json`) ? (JSON.parse(readFileSync(`${ghLog}.pr-reviews.json`, "utf8")) as { body: string; commitId: string; login: string; id?: number }[]) : []),
    setPrReviews: (list: { body: string; commitId: string; login: string; id?: number | string | null }[]) => writeFileSync(`${ghLog}.pr-reviews.json`, JSON.stringify(list)),
    /** The review threads of the pull request (flat, as the fake gh prints them): planted by a test, and changed by the fake resolve. */
    prThreads: (): FakeThread[] => (existsSync(`${ghLog}.pr-threads.json`) ? (JSON.parse(readFileSync(`${ghLog}.pr-threads.json`, "utf8")) as FakeThread[]) : []),
    setPrThreads: (list: FakeThread[]) => {
      writeFileSync(`${ghLog}.pr-threads.json`, JSON.stringify(list));
      rmSync(`${ghLog}.resolves`, { force: true });
    },
    /** The ids of the threads the fake gh was asked to resolve, in order. */
    resolvedThreads: (): string[] => [...readFileSync(ghLog, "utf8").matchAll(/^--- resolve thread (\S+)$/gm)].map((m) => m[1]!),
    /** The review payloads the fake gh was asked to post (as sent on stdin). */
    postedReviews: (): { commit_id: string; body: string; event: string; comments: { path: string; line: number; side: string; body: string }[] }[] =>
      [...readFileSync(ghLog, "utf8").matchAll(/^--- pr review:\n([\s\S]*?)\n--- end pr review$/gm)].map((m) => JSON.parse(m[1]!)),
    /** The commit statuses the fake gh was asked to set (as sent on stdin), oldest first. */
    commitStatuses: (): { sha: string; state: string; context: string; description: string; target_url?: string }[] =>
      [...readFileSync(ghLog, "utf8").matchAll(/^--- commit status ([0-9a-f]+):\n([\s\S]*?)\n--- end commit status$/gm)].map((m) => ({ sha: m[1]!, ...JSON.parse(m[2]!) })),
    /** The releases the fake gh holds (see the header of fake-gh.sh), and a way to plant some before a run. */
    releases: (): FakeRelease[] => (existsSync(releasesFile) ? (JSON.parse(readFileSync(releasesFile, "utf8")) as FakeRelease[]) : []),
    setReleases: (list: FakeRelease[]) => writeFileSync(releasesFile, JSON.stringify(list)),
    releasesFile,
    /** The title and text of every issue the fake gh was asked to make through the REST API, as sent on stdin. */
    createdBodies: (): { title: string; body: string; labels: string[] }[] =>
      [...readFileSync(ghLog, "utf8").matchAll(/^--- created issue \(api\):\n([\s\S]*?)\n--- end issue$/gm)].map((m) => JSON.parse(m[1]!)),
    /** The number, title and text of every issue the fake gh was asked to change through the REST API (PATCH), as sent on stdin. */
    updatedBodies: (): { issue: number; title?: string; body: string }[] =>
      [...readFileSync(ghLog, "utf8").matchAll(/^--- updated issue (\d+) \(api\):\n([\s\S]*?)\n--- end issue$/gm)].map((m) => ({ issue: Number(m[1]), ...JSON.parse(m[2]!) })),
    /** The number and the JSON of every issue the fake gh was asked to close or reopen through the REST API (PATCH with a state). */
    closedIssues: (): { issue: number; state: string; state_reason?: string }[] =>
      [...readFileSync(ghLog, "utf8").matchAll(/^--- closed issue (\d+) \(api\):\n([\s\S]*?)\n--- end issue$/gm)].map((m) => ({ issue: Number(m[1]), ...JSON.parse(m[2]!) })),
    /** The names of the labels that exist in the fake repository. */
    labels: (): string[] => (existsSync(labelsFile) ? readFileSync(labelsFile, "utf8").split("\n").filter(Boolean) : []),
    setLabels: (list: string[]) => writeFileSync(labelsFile, list.map((l) => `${l}\n`).join("")),
    /**
     * Makes the calls that contain `on` (all when empty) wait until the returned function is called. The name "hold" is the first hold;
     * any other name is the second one, so a test can release one call and keep another.
     */
    hold: (on = "", name = "hold"): (() => void) => {
      const file = join(tmp, name);
      writeFileSync(file, "");
      const key = name === "hold" ? "FAKE_GH_HOLD" : "FAKE_GH_HOLD2";
      process.env[key] = file;
      process.env[`${key}_ON`] = on;
      return () => rmSync(file, { force: true });
    },
    /**
     * Turns on the auth log of the fake gh: one row per call with the tokens it was called with, the settings folder
     * ("host" when none, else the number of entries) and the arguments.
     */
    authLog: () => {
      const file = join(tmp, "auth.log");
      writeFileSync(file, "");
      process.env.FAKE_GH_AUTH_LOG = file;
      return {
        rows: (): AuthRow[] =>
          readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => {
            const [token, githubToken, enterpriseToken, configDir, args] = l.split("\t") as [string, string, string, string, string];
            return { token, githubToken, enterpriseToken, configDir, args };
          }),
        clear: () => writeFileSync(file, ""),
      };
    },
    remoteGit: (...a: string[]) => git(remote, ...a),
    restore: () => {
      process.env = { ...env };
      // a late fake gh call may still write into the folder: try again instead of failing the suite
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

/** The last two non-empty lines of a comment: its closing sentence and its hidden marker. */
export const closing = (body: string) => body.split("\n").filter((l) => l.trim()).slice(-2);

/** The first non-empty line of a comment. */
export const first = (body: string) => body.split("\n").find((l) => l.trim()) ?? "";

/** A flow's file: shipped in flows/, or (retired, kept as test material) in tests/fixtures/flows/. */
export function flowPath(name: string): string {
  const shipped = join("flows", `${name}.yaml`);
  return existsSync(shipped) ? shipped : join("tests", "fixtures", "flows", `${name}.yaml`);
}

/** The flow each watcher source ran before the defaults changed (retired flows, kept for the tests). */
export const OLD_DEFAULT_FLOW: Record<string, string> = { issues: "github-issue", "pr-feedback": "pr-feedback", "ci-failures": "ci-fix", schedule: "chore" };
export const oldFlowFor = (over: { source?: string; flow?: string } = {}) => over.flow ?? OLD_DEFAULT_FLOW[over.source ?? "issues"]!;
