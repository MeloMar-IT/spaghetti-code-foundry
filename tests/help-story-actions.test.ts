import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { localRepoName } from "../src/auth/local-name.js";
import { addRepo } from "../src/auth/repos.js";
import type { User } from "../src/auth/users.js";
import { ConfigSchema, type WatcherConfig } from "../src/config.js";
import { ACTIONS, type Reply } from "../src/help/contract.js";
import { getConversation } from "../src/help/store.js";
import { actionProblems } from "../src/server/help-evals.js";
import { stateSources } from "../src/server/help-evidence.js";
import { helpTools } from "../src/server/help-tools.js";
import { repoGhIdentity } from "../src/queue/gh-identity.js";
import { WatcherManager } from "../src/queue/watchers.js";
import { ActionRefused } from "../src/server/help-actions.js";
import { confirmAnyAction, prepareAnyAction, storyAboutOf, storyWatcherFor } from "../src/server/help-story-actions.js";
import type { LocalStore } from "../src/stories/local-store.js";
import { storeFor } from "../src/stories/store.js";
import { fakeGithub, type FakeIssue } from "./helpers/fake-github.js";
import { makeEnv, makeUsers, plantConversation, plantRun, plantStoryConversation, type Env, type Users } from "./helpers/help-actions.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

type Action = "restart-story" | "go-story";
const FAILED = "factory:failed";
const INFO = "factory:needs-info";
const TOKEN = `github_pat_${"s".repeat(40)}`;

let saved: string | undefined;
let tmp: string;
let kc: FakeKeychain;
let gh: ReturnType<typeof fakeGithub>;
let users: Users;
let env: Env;
let dir: string;
let local: string;
let localRepoId: string;
let appRepoId: string;
let kicked: string[];
let tracked: { watcher: WatcherConfig; issues: { issue: number }[]; status: Record<string, unknown> }[];
let identities: boolean;

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  gh = fakeGithub();
  tmp = mkdtempSync(join(tmpdir(), "help-story-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  kc = fakeKeychain();
  users = await makeUsers();
  dir = join(tmp, "my-app");
  mkdirSync(dir);
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "T");
  git("config", "user.email", "t@example.invalid");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "README.md"), "hello\n");
  git("add", ".");
  git("commit", "-qm", "init");
  const rec = addRepo(users.ann.id, { url: dir, method: "local" });
  localRepoId = rec.id;
  local = localRepoName(rec);
  appRepoId = addRepo(users.ann.id, { url: "acme/app", method: "github-token", token: TOKEN }).id;
});
afterAll(() => {
  kc.remove();
  gh.restore();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function watcher(id: string, repo: string, over: Partial<WatcherConfig> = {}): WatcherConfig {
  const base = ConfigSchema.parse({ watchers: [{ id, github_repo: "acme/app", every: "24h" }] }).watchers[0]!;
  return { ...base, github_repo: repo, label: "go", repoId: localRepoId, ownerId: users.ann.id, ...over };
}

beforeEach(() => {
  env = makeEnv(users, {}, { concurrency: 0 });
  kicked = [];
  tracked = [];
  identities = true;
  env.config.watchers = [watcher("w-local", local), watcher("w-app", "acme/app", { repoId: appRepoId, label: "claude-factory" })];
  Object.assign(env.ctx, {
    watchers: {
      tracked: () => tracked,
      identityOf: (cfg: WatcherConfig) => (identities && cfg.repoId && cfg.github_repo.includes("/") ? repoGhIdentity(cfg.repoId, { config: () => env.config }) : undefined),
      kickRepo: (repo: string) => void kicked.push(repo),
    },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  env.close();
});

const store = () => storeFor(local) as LocalStore;
const story = async (labels: string[], body = "Please.") => (await store().create({ title: "Export a report", body, labels })).number;
const facts = async (n: number) => (await store().storyOf(n))!;
const labelsOf = async (n: number) => [...(await facts(n)).labels].sort();
const fileOf = (n: number) => join(dir, ".scf/stories", readdirSync(join(dir, ".scf/stories")).find((f) => Number.parseInt(f, 10) === n)!);
const makeEpic = (n: number) => writeFileSync(fileOf(n), readFileSync(fileOf(n), "utf8").replace("kind: story", "kind: epic"));

const setup = (action: Action, issue: number, repo = local, owner: User = users.ann) => ({ ...plantStoryConversation(owner.id, action, repo, issue), owner });
type S = ReturnType<typeof setup>;
const prep = (s: S) => prepareAnyAction(env.ctx, s.owner, s.conversation, { message: s.message, index: 0 }, env.deps());
const confirm = (s: S, token: string | undefined) => confirmAnyAction(env.ctx, s.owner, s.conversation, async () => ({ token, message: s.message, index: 0 }), env.deps());
const refusal = async (p: Promise<unknown>): Promise<ActionRefused> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ActionRefused) return e;
    throw e;
  }
  throw new Error("not refused");
};
/** A story each action fits. */
const fitting = (action: Action) => story(action === "restart-story" ? [FAILED] : []);
const BOTH: Action[] = ["restart-story", "go-story"];

describe("restart-story", () => {
  it("names both labels, removes them, reads back, audits, stores and works once", async () => {
    const n = await story([FAILED, INFO, "bug"]);
    const s = setup("restart-story", n);
    const p = await prep(s);
    expect(p.preview.about).toEqual({ kind: "story", repo: local, issue: n });
    expect(p.preview.now).toContain(`"${FAILED}" and "${INFO}"`);
    expect(await labelsOf(n)).toContain(FAILED);
    const r = await confirm(s, p.token);
    expect(r).toMatchObject({ stored: true, outcome: { result: "done", seen: "open" } });
    expect(r.outcome.words).toContain(`"${FAILED}" and "${INFO}"`);
    expect(r.outcome.words).toContain(`${local}#${n}`);
    expect(await labelsOf(n)).toEqual(["bug"]);
    expect(getConversation(users.ann.id, s.conversation).messages.at(-1)!.outcomes).toEqual([r.outcome]);
    expect(env.audit.at(-1)!.e).toMatchObject({ result: "ok", detail: `restart-story; story ${local}#${n}; done` });
    expect(kicked).toEqual([local]);
    expect((await refusal(confirm(s, p.token))).code).toBe("token");
  });

  it("refuses a closed story and one without a label that stopped it", async () => {
    const closed = await story([FAILED]);
    await store().close(closed, "completed");
    expect(await refusal(prep(setup("restart-story", closed)))).toMatchObject({ status: 409, message: "the story is closed" });
    expect((await refusal(prep(setup("restart-story", await story(["bug"]))))).code).toBe("not-applies");
  });

  it("reads back partly, not-done, and done after a saved but uncommitted write", async () => {
    const s0 = store();
    const real = s0.setLabels.bind(s0);
    const run = async (write: (n: number, remove: string[]) => Promise<void>) => {
      const n = await story([FAILED, INFO]);
      const s = setup("restart-story", n);
      const p = await prep(s);
      const spy = vi.spyOn(s0, "setLabels").mockImplementation((i, _add, remove) => write(i, remove));
      const r = await confirm(s, p.token);
      spy.mockRestore();
      return r.outcome;
    };
    const partly = await run((n) => real(n, undefined, [FAILED]));
    expect(partly.result).toBe("partly");
    expect(partly.words).toContain(`Changed: "${FAILED}". Still to change: "${INFO}".`);
    expect((await run(async () => Promise.reject(new Error("no")))).result).toBe("not-done");
    const uncommitted = await run(async (n, remove) => {
      await real(n, undefined, remove);
      throw new Error("could not commit");
    });
    expect(uncommitted.result).toBe("done");
  });

  it("says unconfirmed when the read after the write fails", async () => {
    const n = await story([FAILED]);
    const s = setup("restart-story", n);
    const real = store().storyOf.bind(store());
    let calls = 0;
    const spy = vi.spyOn(store(), "storyOf").mockImplementation((i) => (++calls === 3 ? Promise.reject(new Error("broken")) : real(i)));
    const p = await prep(s);
    const r = await confirm(s, p.token);
    spy.mockRestore();
    expect(r.outcome).toMatchObject({ result: "unconfirmed", seen: "unknown" });
    expect(await labelsOf(n)).toEqual([]);
    expect(getConversation(users.ann.id, s.conversation).messages.at(-1)!.outcomes![0]!.result).toBe("unconfirmed");
  });
});

describe("go-story", () => {
  it("gives the story the go and reads it back", async () => {
    const n = await story([]);
    const s = setup("go-story", n);
    const p = await prep(s);
    expect(p.preview.changes).toBe('The label "go" is added to the story.');
    const r = await confirm(s, p.token);
    expect(r.outcome).toMatchObject({ result: "done", action: "go-story" });
    expect(r.outcome.words).toContain('"go"');
    expect(await labelsOf(n)).toEqual(["go"]);
    expect((await refusal(prep(setup("go-story", n)))).code).toBe("not-applies");
  });

  it("refuses every kind of epic in the preview", async () => {
    const byKind = await story([]);
    makeEpic(byKind);
    const child = await story([]);
    for (const n of [byKind, await story(["epic"]), await story([], `## Stories\n\n- [ ] #${child}\n`)]) {
      expect(await refusal(prep(setup("go-story", n))), String(n)).toMatchObject({ status: 409, message: expect.stringContaining("epic") });
    }
  });

  it("refuses an epic that appears after the preview, with nothing changed", async () => {
    const n = await story([]);
    const s = setup("go-story", n);
    const p = await prep(s);
    makeEpic(n);
    expect((await refusal(confirm(s, p.token))).code).toBe("stale");
    expect(await labelsOf(n)).toEqual([]);
  });
});

describe.each(BOTH)("%s: stale", (action) => {
  it("refuses when a label was added or the story closed after the preview", async () => {
    for (const change of [(n: number) => store().setLabels(n, "bug", []), (n: number) => store().close(n, "completed").then(() => undefined)]) {
      const n = await fitting(action);
      const s = setup(action, n);
      const p = await prep(s);
      await change(n);
      const before = readFileSync(fileOf(n), "utf8");
      expect(await refusal(confirm(s, p.token))).toMatchObject({ status: 409, code: "stale" });
      expect(readFileSync(fileOf(n), "utf8")).toBe(before);
      expect(env.audit.at(-1)!.e).toMatchObject({ result: "failed", detail: `${action}; story ${local}#${n}; refused: stale` });
    }
  });

  it("checks again under the lock, so a write that gets in first is refused", async () => {
    const n = await fitting(action);
    const s = setup(action, n);
    const p = await prep(s);
    const s0 = store();
    const real = s0.setLabels.bind(s0);
    let competing = "";
    vi.spyOn(s0, "setLabels").mockImplementation(async (i, add, remove, t, guard) => {
      if (action === "go-story") makeEpic(i);
      else await real(i, "bug", []);
      competing = readFileSync(fileOf(i), "utf8");
      return real(i, add, remove, t, guard);
    });
    expect((await refusal(confirm(s, p.token))).code).toBe("stale");
    expect(readFileSync(fileOf(n), "utf8")).toBe(competing);
  });
});

describe.each(BOTH)("%s: whose story", (action) => {
  it("answers 404 for another user's story, and lets an administrator act", async () => {
    const n = await fitting(action);
    expect(await refusal(prep(setup(action, n, local, users.bob)))).toMatchObject({ status: 404, message: "story not found" });
    const s = setup(action, n, local, users.admin);
    expect((await confirm(s, (await prep(s)).token)).outcome.result).toBe("done");
  });

  it("answers 404 at the confirm when the ownership went after the preview", async () => {
    const n = await fitting(action);
    const s = setup(action, n);
    const p = await prep(s);
    const before = await labelsOf(n);
    env.config.watchers[0]!.ownerId = users.bob.id;
    expect(await refusal(confirm(s, p.token))).toMatchObject({ status: 404, message: "story not found" });
    expect(await labelsOf(n)).toEqual(before);
  });
});

describe("the watcher of a story", () => {
  const about = (repo = local, issue = 1) => ({ kind: "story" as const, repo, issue });

  it("is never replaced by another one", () => {
    env.config.watchers = [watcher("mine", local), watcher("theirs", local, { ownerId: users.bob.id })];
    tracked = env.config.watchers.map((w) => ({ watcher: w, issues: [{ issue: 1 }], status: {} }));
    expect(() => storyWatcherFor(env.ctx, users.ann, about())).toThrow("story not found");
    expect(() => storyWatcherFor(env.ctx, users.admin, about())).toThrow("more than one watcher");
    tracked = [tracked[1]!];
    expect(() => storyWatcherFor(env.ctx, users.ann, about())).toThrow("story not found");
    expect(storyAboutOf(env.ctx, { id: users.ann.id, role: "user" }, { repo: local, issue: "1" })).toBeUndefined();
    expect(() => storyWatcherFor(env.ctx, users.ann, about("acme/none"))).toThrow("story not found");
  });

  it("stays a candidate when it is switched off and synced away", async () => {
    const n = await story([]);
    env.config.watchers = [watcher("a", local), watcher("b", local)];
    const manager = new WatcherManager({ config: () => env.config, scheduler: env.scheduler, runsDir: env.runsDir, repo: tmp, log: () => {} });
    try {
      manager.sync();
      env.config.watchers[0]!.enabled = false;
      manager.sync();
      (env.ctx as { watchers: unknown }).watchers = manager;
      expect(manager.tracked().map((t) => t.watcher.id)).toEqual(["b"]);
      expect(await refusal(prep(setup("go-story", n)))).toMatchObject({ status: 409, code: "not-applies" });
      env.config.watchers = [env.config.watchers[0]!];
      expect(await refusal(prep(setup("go-story", n)))).toMatchObject({ status: 409, message: "the watcher of this story is switched off" });
    } finally {
      manager.stopAll();
    }
  });
});

describe("a story on GitHub", () => {
  const issue = (over: Partial<FakeIssue> = {}): FakeIssue => ({ number: 12, state: "open", state_reason: null, title: "T", body: "B", labels: [{ name: FAILED }], html_url: "https://github.com/acme/app/issues/12", created_at: "2026-01-01T00:00:00Z", closed_at: null, ...over });

  it("reads and writes with the watcher's own sign-in only", async () => {
    gh.setBugIssues([issue()]);
    const log = gh.authLog();
    const s = setup("restart-story", 12, "acme/app");
    const r = await confirm(s, (await prep(s)).token);
    expect(r.outcome.result).toBe("done");
    expect(gh.bugIssues()[0]!.labels).toEqual([]);
    expect(log.rows().length).toBeGreaterThan(2);
    expect(log.rows().every((x) => x.token === TOKEN)).toBe(true);
  });

  it("is refused without that sign-in: gh is not called", async () => {
    gh.setBugIssues([issue()]);
    const log = gh.authLog();
    identities = false;
    expect(await refusal(prep(setup("restart-story", 12, "acme/app")))).toMatchObject({ status: 404 });
    expect(await refusal(prep(setup("restart-story", 12, "acme/app", users.admin)))).toMatchObject({ status: 409 });
    expect(log.rows()).toEqual([]);
  });

  it("refuses a pull request", async () => {
    gh.setBugIssues([issue({ pull_request: {} })]);
    expect(await refusal(prep(setup("restart-story", 12, "acme/app")))).toMatchObject({ status: 409, message: expect.stringContaining("pull request") });
  });
});

describe("the sources that are linked to a story", () => {
  const asker = (u: User) => ({ id: u.id, role: u.role === "admin" ? ("admin" as const) : ("user" as const) });

  it("links show_run to the run and its story, and the facts of the issue look-up only", async () => {
    const n = await story([FAILED]);
    await store().comment(n, "A comment.");
    plantRun(env, "r-9", { status: "failed", owner: users.ann.id, extra: { vars: { github_repo: local, issue: String(n) } } });
    const tools = helpTools(env.ctx);
    const about = { kind: "story", repo: local, issue: n };
    const run = await tools(asker(users.ann), { tool: "show_run", args: { id: "r-9" } });
    expect(run.sources[0]!.about).toEqual([{ kind: "run", id: "r-9" }, about]);
    const found = await tools(asker(users.ann), { tool: "issue", args: { repo: local, number: n } });
    expect(found.sources.length).toBeGreaterThan(1);
    expect(found.sources.map((s) => s.about)).toEqual([about, ...found.sources.slice(1).map(() => undefined)]);
    env.config.watchers[0]!.ownerId = users.bob.id;
    const other = await tools(asker(users.ann), { tool: "issue", args: { repo: local, number: n } });
    expect(other.sources.every((s) => s.about === undefined)).toBe(true);
    // an action passes the check of the evaluations against a source with two bindings
    const reply = { actions: [{ id: "restart-story", title: "t", impact: ACTIONS.find((a) => a.id === "restart-story")!.effect, source: "S1", about }], evidence: [{ id: "S1" }] } as unknown as Reply;
    const ready = { offered: [{ id: "S1", kind: "state" }], uncertain: [], targets: { S1: run.sources[0]!.about! } } as unknown as Parameters<typeof actionProblems>[1];
    expect(actionProblems(reply, ready, "user")).toEqual([]);
  });

  it("binds a snapshot to its story unless it is old or the sources disagree", () => {
    const about = { kind: "story" as const, repo: local, issue: 3 };
    const snap = { kind: "run" as const, id: "r1", label: "a run", observedAt: "2026-03-01T10:00:00.000Z", fields: {}, omitted: [], redacted: [], unavailable: [], stale: [] as string[] };
    expect(stateSources([snap], () => true, false, () => about)[0]!.about).toEqual([{ kind: "run", id: "r1" }, about]);
    expect(stateSources([snap], () => false, false, () => about)[0]!.about).toEqual(about);
    expect(stateSources([snap], () => true, true, () => about)[0]!.about).toBeUndefined();
    expect(stateSources([{ ...snap, stale: ["status"] }], () => true, false, () => about)[0]!.about).toBeUndefined();
    expect(storyAboutOf(env.ctx, asker(users.ann), { repo: "[removed]", issue: 3 })).toBeUndefined();
  });
});

describe("a run action through the same calls", () => {
  it("works as before", async () => {
    plantRun(env, "r-1", { status: "stopped", owner: users.ann.id });
    const c = plantConversation(users.ann.id, "r-1", "cancel-run");
    const s = { ...c, owner: users.ann };
    const r = await confirm(s, (await prep(s)).token);
    expect(r.outcome).toMatchObject({ result: "done", about: { kind: "run", id: "r-1" } });
  });
});
