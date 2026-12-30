import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { localRepoName } from "../src/auth/local-name.js";
import { addRepo } from "../src/auth/repos.js";
import { ConfigSchema, type WatcherConfig } from "../src/config.js";
import type { RunSummary } from "../src/engine/state.js";
import "../src/help/store.js"; // loads before the guard: the store, the guard and the credentials import each other
import { parseFlow } from "../src/flow/load.js";
import { alonePath } from "../src/help/alone.js";
import { actsPath, readActStore } from "../src/help/self-heal-acts.js";
import { healPath, readStore } from "../src/help/self-heal.js";
import { inOrder } from "../src/queue/release-trigger.js";
import { RetryAsks, retryAsksFile } from "../src/queue/retry-asks.js";
import { Watcher } from "../src/queue/watcher.js";
import { SelfHeal } from "../src/server/help-self-heal.js";
import { LocalStore } from "../src/stories/local-store.js";
import { storeFor } from "../src/stories/store.js";
import type { ClaudeRunResult } from "../src/steps/claude.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { makeEnv, makeUsers, plantRun, type Env, type Users } from "./helpers/help-actions.js";

const FLOW = parseFlow(`name: issue-gitflow
workspace: empty
steps:
  - {id: a, type: shell, run: "true"}
`);
const WORKING = "factory:working";
const QUEUED = "factory:waiting";
const DONE = "factory:done";
const FAILED = "factory:failed";

let saved: string | undefined;
let tmp: string;
let users: Users;
let env: Env;
let local: string;
let config: WatcherConfig;
let watcher: Watcher;

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "help-heal-label-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  users = await makeUsers();
  const dir = join(tmp, "my-app");
  mkdirSync(dir);
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "T");
  git("config", "user.email", "t@example.invalid");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "README.md"), "hello\n");
  git("add", ".");
  git("commit", "-qm", "init");
  const rec = addRepo(users.admin.id, { url: dir, method: "local" });
  local = localRepoName(rec);
  const base = ConfigSchema.parse({ watchers: [{ id: "w-local", github_repo: "acme/app", every: "24h" }] }).watchers[0]!;
  config = { ...base, github_repo: local, flow: "issue-gitflow", label: "go", repoId: rec.id, ownerId: users.admin.id, status_comment: false };
});
afterAll(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

beforeEach(() => {
  env = makeEnv(users, { act_alone: true, self_heal: { enabled: true } }, { concurrency: 0 });
  env.config.watchers = [config];
  watcher = new Watcher(config, { scheduler: env.scheduler, runsDir: env.runsDir, repo: process.cwd(), log: () => {} });
  Object.assign(env.ctx, {
    opts: { repo: process.cwd() },
    watchers: {
      tracked: () => [],
      identityOf: () => undefined,
      kickRepo: () => {},
      correctStatusLabel: (_id: string, issue: number, runId: string, o: Parameters<Watcher["correctStatusLabel"]>[2]) => watcher.correctStatusLabel(issue, runId, o),
    },
  });
});
afterEach(() => {
  env.close();
  for (const f of [healPath(), actsPath(), alonePath()]) rmSync(f, { force: true });
});

const store = () => storeFor(local) as LocalStore;
const labelsOf = async (n: number) => [...(await store().storyOf(n))!.labels].sort((a, b) => a.localeCompare(b));

/** A story with the labels and its failed run. */
async function storyRun(id: string, labels: string[]): Promise<number> {
  const n = (await store().create({ title: "Export a report", body: "Please.", labels })).number;
  plantRun(env, id, {
    status: "failed",
    flowDef: FLOW,
    extra: { flow: "issue-gitflow", vars: { github_repo: local, issue: String(n) }, finishedAt: new Date().toISOString(), history: [{ id: "a", type: "shell", visit: 1, ok: false, error: `zorp ${id} broke`, output: "" }] } as Partial<RunSummary>,
  });
  return n;
}

const heal = () =>
  new SelfHeal(env.ctx, {
    flows: () => true,
    tools: async () => ({ note: "read", sources: [] }),
    run: async () => ({ ok: true, output: JSON.stringify({ cause: "The label is wrong.", confirmed: true, action: "correct-label" }), costUsd: 0.5 }) as ClaudeRunResult,
  }).check();

describe("correcting a status label", () => {
  it.each([WORKING, QUEUED])("turns a wrong %s label into the failed label and starts no run", async (label) => {
    const n = await storyRun(`fix-${label.slice(8)}`, ["go", label]);
    await heal();
    expect(await labelsOf(n)).toEqual([FAILED, "go"]);
    expect(readActStore()).toEqual([expect.objectContaining({ name: "correct-label", result: "done" })]);
    expect(env.scheduler.queue()).toMatchObject({ pending: [], active: [] });
  });

  it.each([
    ["no status label", ["go"]],
    ["mixed labels", ["go", WORKING, "factory:needs-info"]],
    ["the done label", ["go", DONE]],
    ["the failed label", ["go", FAILED]],
  ])("writes nothing and asks with %s", async (name, labels) => {
    const n = await storyRun(`keep-${name.replaceAll(" ", "-")}`, labels);
    const before = await labelsOf(n);
    await heal();
    expect(await labelsOf(n)).toEqual(before);
    expect(readActStore()).toEqual([]);
    expect(readStore().entries[0]).toMatchObject({ result: "asked" });
  });

  it("refuses when the story gained another status label while the write waited for the lock", async () => {
    const n = await storyRun("lock-1", ["go", WORKING]);
    vi.spyOn(LocalStore.prototype, "setLabels").mockImplementationOnce(async function (this: LocalStore, issue, _add, _remove, _ms, guard) {
      // another write got in first: the story now says it needs information
      const facts = (await this.storyOf(issue))!;
      guard?.({ ...facts, labels: [...facts.labels, "factory:needs-info"] });
      throw new Error("the guard did not stop the write");
    });
    expect(await watcher.correctStatusLabel(n, "lock-1", { may })).toBe("refused");
    expect(await labelsOf(n)).toEqual([WORKING, "go"]);
  });

  const may = () => true;

  it("leaves a story with a job that waits", async () => {
    const n = await storyRun("busy-1", ["go", WORKING]);
    env.scheduler.submit({ kind: "resume", runId: "busy-1" });
    expect(await watcher.correctStatusLabel(n, "busy-1", { may })).toBe("not-needed");
    expect(await labelsOf(n)).toContain(WORKING);
  });

  it("leaves a retry asked for by removing the failed label (#2063)", async () => {
    const n = await storyRun("retry-1", ["go", QUEUED]);
    expect(new RetryAsks(retryAsksFile(env.runsDir, config.id), local).remember(n, "retry-1", new Date().toISOString())).toBe(true);
    expect(await watcher.correctStatusLabel(n, "retry-1", { may })).toBe("not-needed");
    expect(await labelsOf(n)).toEqual([QUEUED, "go"]);
  });

  it("leaves a closed story, an older run and a refused write", async () => {
    const n = await storyRun("closed-1", ["go", WORKING]);
    expect(await watcher.correctStatusLabel(n, "other-run", { may })).toBe("not-needed");
    expect(await watcher.correctStatusLabel(n, "closed-1", { may: () => false })).toBe("refused");
    await store().close(n, "completed");
    expect(await watcher.correctStatusLabel(n, "closed-1", { may })).toBe("not-needed");
    expect(await labelsOf(n)).toContain(WORKING);
  });
});

describe("correcting a status label on GitHub", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let github: Watcher;
  beforeAll(() => {
    gh = fakeGithub();
  });
  afterAll(() => gh.restore());

  /** An open GitHub story with a working label, its failed run and its watcher. Returns how to relabel it. */
  function githubStory(n: number) {
    const relabel = (...labels: string[]) =>
      gh.setBugIssues([{ number: n, state: "open", state_reason: null, title: "Export a report", body: "Please.", labels: labels.map((name) => ({ name })), html_url: `https://github.com/acme/app/issues/${n}`, created_at: "2025-01-01T00:00:00Z", closed_at: null }]);
    relabel("go", WORKING);
    plantRun(env, `gh-${n}`, {
      status: "failed",
      flowDef: FLOW,
      extra: { flow: "issue-gitflow", vars: { github_repo: "acme/app", issue: String(n) }, finishedAt: new Date().toISOString() } as Partial<RunSummary>,
    });
    github = new Watcher({ ...config, github_repo: "acme/app", repoId: undefined, ownerId: undefined }, { scheduler: env.scheduler, runsDir: env.runsDir, repo: process.cwd(), log: () => {} });
    return relabel;
  }
  const worn = () => gh.bugIssues()[0]!.labels.map((l) => l.name).sort((a, b) => a.localeCompare(b));

  it("writes the failed label", async () => {
    githubStory(7);
    expect(await github.correctStatusLabel(7, "gh-7", { may: () => true })).toBe("done");
    expect(worn()).toEqual([FAILED, "go"]);
  });

  it("writes nothing when the labels change while the correction waits for the label order", async () => {
    const relabel = githubStory(8);
    const order = github as unknown as { labelKey(n: number): string };
    const key = order.labelKey(8);
    let release!: () => void;
    const blocker = inOrder(key, () => new Promise<void>((resolve) => (release = resolve)));
    const queued = new Promise<void>((resolve) => vi.spyOn(order, "labelKey").mockImplementation(() => (resolve(), key)));
    const result = github.correctStatusLabel(8, "gh-8", { may: () => true });
    await queued;
    relabel("go", WORKING, "factory:needs-info");
    release();
    expect(await result).toBe("refused");
    await blocker;
    expect(worn()).toEqual(["factory:needs-info", WORKING, "go"]);
  });
});
