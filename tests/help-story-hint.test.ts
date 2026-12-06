import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { localRepoName } from "../src/auth/local-name.js";
import { addRepo } from "../src/auth/repos.js";
import type { User } from "../src/auth/users.js";
import { ConfigSchema, type WatcherConfig } from "../src/config.js";
import { repoGhIdentity } from "../src/queue/gh-identity.js";
import { CLOSED_MESSAGE } from "../src/run-gate.js";
import { ActionRefused, type ActionDeps } from "../src/server/help-actions.js";
import { confirmAnyAction, prepareAnyAction } from "../src/server/help-story-actions.js";
import { LocalStore } from "../src/stories/local-store.js";
import { storeFor } from "../src/stories/store.js";
import { composeComment } from "../src/turn-actions.js";
import { fakeGithub, type FakeIssue } from "./helpers/fake-github.js";
import { makeEnv, makeUsers, plantStoryConversation, type Env, type Users } from "./helpers/help-actions.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const FAILED = "factory:failed";
const TOKEN = `github_pat_${"s".repeat(40)}`;
const HINT = "Use the CSV writer we have.";
const body = (text = HINT, name = "Ann") => composeComment("retry_hint", { name, text });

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

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  gh = fakeGithub();
  tmp = mkdtempSync(join(tmpdir(), "help-hint-"));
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

function watcher(id: string, repo: string, repoId: string): WatcherConfig {
  const base = ConfigSchema.parse({ watchers: [{ id, github_repo: "acme/app", every: "24h" }] }).watchers[0]!;
  return { ...base, github_repo: repo, label: "go", repoId, ownerId: users.ann.id };
}

/** A new server: its own settings, grants and memory. */
function server(): Env {
  const made = makeEnv(users, {}, { concurrency: 0 });
  made.config.watchers = [watcher("w-local", local, localRepoId), watcher("w-app", "acme/app", appRepoId)];
  Object.assign(made.ctx, {
    watchers: {
      tracked: () => [],
      identityOf: (cfg: WatcherConfig) => (cfg.repoId && cfg.github_repo.includes("/") ? repoGhIdentity(cfg.repoId, { config: () => made.config }) : undefined),
      kickRepo: (repo: string) => void kicked.push(repo),
    },
  });
  return made;
}

beforeEach(() => {
  kicked = [];
  env = server();
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ["FAKE_GH_FAIL", "FAKE_GH_COMMENTS", "FAKE_GH_COMMENTS_FROM_LOG", "FAKE_GH_COMMENTS_PLUS_LOG"]) delete process.env[k];
  env.close();
});

const store = () => storeFor(local) as LocalStore;
const story = async (labels: string[] = [FAILED]) => (await store().create({ title: "Export a report", body: "Please.", labels })).number;
const labelsOf = async (n: number) => [...(await store().storyOf(n))!.labels].sort();
const commentsOf = async (n: number) => (await store().comments(n)).map((c) => c.body);

const setup = (issue: number, repo = local, owner: User = users.ann) => ({ ...plantStoryConversation(owner.id, "retry-hint", repo, issue), owner });
type S = ReturnType<typeof setup>;
const prep = (s: S, text?: string, deps: Partial<ActionDeps> = {}) => prepareAnyAction(env.ctx, s.owner, s.conversation, { message: s.message, index: 0, ...(text === undefined ? {} : { text }) }, env.deps(deps));
const confirm = (s: S, token: string | undefined, text: string | undefined = HINT, deps: Partial<ActionDeps> = {}) =>
  confirmAnyAction(env.ctx, s.owner, s.conversation, async () => ({ token, message: s.message, index: 0, ...(text === undefined ? {} : { text }) }), env.deps(deps));
/** A preview with the hint, then the confirm. */
const run = async (s: S, text = HINT) => (await confirm(s, (await prep(s, text)).token, text)).outcome;
const refusal = async (p: Promise<unknown>): Promise<ActionRefused> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ActionRefused) return e;
    throw e;
  }
  throw new Error("not refused");
};

describe("the preview", () => {
  it("asks for the hint without a token, then echoes it with one", async () => {
    const s = setup(await story());
    const first = await prep(s);
    expect(first.token).toBeUndefined();
    expect(first.preview).toMatchObject({ action: "retry-hint", needsText: true });
    const second = await prep(s, HINT);
    expect(second.token).toBeDefined();
    expect(second.preview.text).toBe(HINT);
    expect(second.preview.needsText).toBeUndefined();
  });

  it("refuses an empty, long or marked hint", async () => {
    const s = setup(await story());
    expect(await refusal(prep(s, "  "))).toMatchObject({ status: 400, message: "write the hint" });
    for (const bad of ["x".repeat(60_001), "<!-- claude-factory run=1 -->"]) {
      expect(await refusal(prep(s, bad))).toMatchObject({ status: 400, message: "the text is too long or holds a Foundry marker" });
    }
    expect(await refusal(prep(s, "x".repeat(60_000)))).toMatchObject({ status: 400, message: "the text is too long for one comment" });
  });

  it("refuses a text for another action, and a story without the failed label", async () => {
    const n = await story();
    const other = { ...plantStoryConversation(users.ann.id, "restart-story", local, n), owner: users.ann };
    expect(await refusal(prep(other, HINT))).toMatchObject({ status: 400 });
    expect(await refusal(prep(setup(await story(["factory:needs-info"]))))).toMatchObject({ status: 409, code: "not-applies" });
  });
});

describe("the confirm", () => {
  it("posts the hint, removes only the failed label, audits without the text and works once", async () => {
    const n = await story([FAILED, "bug"]);
    const s = setup(n);
    const p = await prep(s, HINT);
    const r = await confirm(s, p.token);
    expect(r).toMatchObject({ stored: true, outcome: { action: "retry-hint", result: "done", seen: "open" } });
    expect(r.outcome.words).toContain("Your hint was posted on");
    expect(await commentsOf(n)).toEqual([body()]);
    expect(await labelsOf(n)).toEqual(["bug"]);
    expect(env.audit.at(-1)!.e).toMatchObject({ result: "ok", detail: `retry-hint; story ${local}#${n}; done` });
    expect(JSON.stringify([env.audit, env.logs])).not.toContain(HINT);
    expect(kicked).toEqual([local]);
    expect((await refusal(confirm(s, p.token))).code).toBe("token");
  });

  it("refuses another text, or none, as a token that does not fit", async () => {
    const n = await story();
    const s = setup(n);
    for (const text of ["Something else.", undefined]) {
      const p = await prep(s, HINT);
      const no = await refusal(confirmAnyAction(env.ctx, s.owner, s.conversation, async () => ({ token: p.token, message: s.message, index: 0, ...(text ? { text } : {}) }), env.deps()));
      expect(no).toMatchObject({ code: "token", message: expect.stringContaining("does not fit") });
    }
    expect(await commentsOf(n)).toEqual([]);
  });

  it("refuses another user's story and a changed story", async () => {
    const n = await story();
    expect(await refusal(prep(setup(n, local, users.bob), HINT))).toMatchObject({ status: 404, message: "story not found" });
    const s = setup(n);
    const p = await prep(s, HINT);
    env.config.watchers[0]!.ownerId = users.bob.id;
    expect(await refusal(confirm(s, p.token))).toMatchObject({ status: 404, message: "story not found" });
    env.config.watchers[0]!.ownerId = users.ann.id;
    const again = await prep(s, HINT);
    await store().setLabels(n, "bug", []);
    expect(await refusal(confirm(s, again.token))).toMatchObject({ status: 409, code: "stale" });
    expect(await commentsOf(n)).toEqual([]);
  });

  it("refuses a closed story and a closed gate", async () => {
    const closed: Partial<ActionDeps> = { gate: async () => ({ ok: false, reason: "issue_closed", message: CLOSED_MESSAGE }) };
    for (const close of [true, false]) {
      const n = await story();
      const s = setup(n);
      const p = await prep(s, HINT);
      if (close) await store().close(n, "completed");
      expect(await refusal(confirm(s, p.token, HINT, close ? {} : closed))).toMatchObject({ status: 409, code: "gate", message: CLOSED_MESSAGE });
      expect(env.audit.at(-1)!.e.detail).toContain("refused: gate");
      expect(await commentsOf(n)).toEqual([]);
    }
  });

  it("writes nothing when the comments cannot be read", async () => {
    const n = await story();
    const s = setup(n);
    const p = await prep(s, HINT);
    const spy = vi.spyOn(store(), "comments").mockRejectedValue(new Error("no"));
    expect(await refusal(confirm(s, p.token))).toMatchObject({ status: 502, message: "could not read the comments of the story" });
    spy.mockRestore();
    expect(await commentsOf(n)).toEqual([]);
    expect(await labelsOf(n)).toEqual([FAILED]);
  });
});

describe("a repeat", () => {
  /** The label removal fails once: the hint is on the story, the label stays. */
  const partly = async () => {
    const n = await story();
    const spy = vi.spyOn(store(), "setLabels").mockRejectedValueOnce(new Error("no"));
    const first = await run(setup(n));
    spy.mockRestore();
    expect(first.result).toBe("partly");
    expect(first.words).toContain("still there");
    return n;
  };

  it("does not post the same hint again: same server, new server, other label added", async () => {
    for (const change of [async () => {}, async () => void (env = server()), async (n: number) => store().setLabels(n, "bug", [])]) {
      const n = await partly();
      await change(n);
      const again = await run(setup(n));
      expect(again.result).toBe("done");
      expect(again.words).toContain("was already on");
      expect(await commentsOf(n)).toEqual([body()]);
      expect(await labelsOf(n)).not.toContain(FAILED);
    }
  });

  it("does not post a hint that Your turn posted for the same account", async () => {
    const n = await story();
    await store().comment(n, body(HINT, "Ann"));
    const again = await run(setup(n));
    expect(again.result).toBe("done");
    expect(again.words).toContain("was already on");
    expect(await commentsOf(n)).toEqual([body()]);
  });

  it("posts a different hint", async () => {
    const n = await partly();
    expect((await run(setup(n), "Another way.")).result).toBe("done");
    expect(await commentsOf(n)).toEqual([body(), body("Another way.")]);
  });

  it("does not count another author's comment, or one before the latest Foundry comment", async () => {
    const other = await story();
    await new LocalStore(dir, local, { author: "someone" }).comment(other, body());
    expect((await run(setup(other))).words).toContain("was posted");
    expect(await commentsOf(other)).toEqual([body(), body()]);

    const older = await story();
    await store().comment(older, body());
    await store().comment(older, "It failed again.\n\n<!-- claude-factory run=r1 -->");
    expect((await run(setup(older))).words).toContain("was posted");
    expect(await commentsOf(older)).toHaveLength(3);
  });

  it("finds a post that landed but reported an error", async () => {
    const n = await story();
    const s0 = store();
    const real = s0.comment.bind(s0);
    const spy = vi.spyOn(s0, "comment").mockImplementationOnce(async (...a) => {
      await real(...a);
      throw new Error("lost");
    });
    const first = await run(setup(n));
    spy.mockRestore();
    expect(first.result).toBe("partly");
    expect(await labelsOf(n)).toEqual([FAILED]);
    expect((await run(setup(n))).result).toBe("done");
    expect(await commentsOf(n)).toEqual([body()]);
  });
});

describe("two writers", () => {
  it("refuses a second confirm while the first runs, and after it", async () => {
    const n = await story();
    const one = setup(n);
    const two = setup(n);
    const three = setup(n);
    const tokens = [(await prep(one, HINT)).token, (await prep(two, HINT)).token, (await prep(three, HINT)).token];
    let open!: () => void;
    let reached!: () => void;
    const held = new Promise<void>((r) => (open = r));
    const atGate = new Promise<void>((r) => (reached = r));
    const first = confirm(one, tokens[0], HINT, { gate: async () => (reached(), await held, { ok: true }) });
    await atGate;
    expect(await refusal(confirm(two, tokens[1]))).toMatchObject({ status: 409, code: "not-applies", message: expect.stringContaining("right now") });
    open();
    expect((await first).outcome.result).toBe("done");
    expect((await refusal(confirm(three, tokens[2]))).code).toBe("stale");
    expect(await commentsOf(n)).toEqual([body()]);
  });

  it("posts nothing when a local story changes before the comment gets the lock", async () => {
    const n = await story();
    const s = setup(n);
    const p = await prep(s, HINT);
    const s0 = store();
    const real = s0.comment.bind(s0);
    vi.spyOn(s0, "comment").mockImplementation(async (...a) => {
      await s0.close(n, "completed");
      return real(...a);
    });
    expect((await refusal(confirm(s, p.token))).code).toBe("stale");
    expect(await commentsOf(n)).toEqual([]);
    expect(await labelsOf(n)).toEqual([FAILED]);
  });

  it("keeps the label when a local story changes between the comment and the label", async () => {
    const n = await story();
    const s = setup(n);
    const s0 = store();
    const real = s0.setLabels.bind(s0);
    vi.spyOn(s0, "setLabels").mockImplementation(async (...a) => {
      await real(n, "bug", []);
      return real(...a);
    });
    expect((await run(s)).result).toBe("partly");
    expect(await commentsOf(n)).toEqual([body()]);
    expect(await labelsOf(n)).toContain(FAILED);
  });
});

describe("on GitHub", () => {
  const issue = (number: number): FakeIssue => ({ number, state: "open", state_reason: null, title: "T", body: "B", labels: [{ name: FAILED }, { name: "bug" }], html_url: `https://github.com/acme/app/issues/${number}`, created_at: "2026-01-01T00:00:00Z", closed_at: null });
  const posted = (n: number) => gh.comments().filter((c) => c.issue === n).map((c) => c.body);

  it("posts and removes the label with the watcher's own sign-in only, and does not post twice", async () => {
    process.env.FAKE_GH_COMMENTS_FROM_LOG = "1";
    gh.setBugIssues([issue(41)]);
    const log = gh.authLog();
    process.env.FAKE_GH_FAIL = "issue edit";
    expect((await run(setup(41, "acme/app"))).result).toBe("partly");
    delete process.env.FAKE_GH_FAIL;
    expect((await run(setup(41, "acme/app"))).result).toBe("done");
    expect(posted(41)).toEqual([body()]);
    expect(gh.bugIssues()[0]!.labels).toEqual([{ name: "bug" }]);
    expect(log.rows().every((x) => x.token === TOKEN)).toBe(true);
  });

  it("posts when the same text was written by another account", async () => {
    process.env.FAKE_GH_COMMENTS_PLUS_LOG = "1";
    process.env.FAKE_GH_COMMENTS = JSON.stringify({ comments: [{ author: { login: "x" }, body: body(), createdAt: "2026-01-01T00:00:00Z", viewerDidAuthor: false }] });
    gh.setBugIssues([issue(42)]);
    expect((await run(setup(42, "acme/app"))).result).toBe("done");
    expect(posted(42)).toEqual([body()]);
  });
});
