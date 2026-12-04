import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { localRepoName } from "../src/auth/local-name.js";
import { addRepo } from "../src/auth/repos.js";
import { updateUser, type User } from "../src/auth/users.js";
import { ConfigSchema, type WatcherConfig } from "../src/config.js";
import { textDigest } from "../src/help/grants.js";
import { ActionRefused, type ActionDeps } from "../src/server/help-actions.js";
import { answerWords } from "../src/server/help-story-answer.js";
import { confirmAnyAction, prepareAnyAction } from "../src/server/help-story-actions.js";
import { claimRetry } from "../src/server/story-retry.js";
import { LocalStore } from "../src/stories/local-store.js";
import { storeFor } from "../src/stories/store.js";
import { commentDigest, composeComment } from "../src/turn-actions.js";
import { makeEnv, makeUsers, plantStoryConversation, type Env, type Users } from "./helpers/help-actions.js";

// The `answer-question` action on a local project. Unit level: no server, no GitHub.

const NEEDS = "factory:needs-info";
const ANSWER = "Use the second option.";
const QUESTION = "**What you need to do:** Answer.\n\n**Q1. Which?**\nOptions.\n**Recommendation:** (a)\n\n<!-- claude-factory run=r0 questions -->";
const OWNER_QUESTION = "**What you need to do:** Commit a file.\n\n**Q1. Commit config/app.yaml**\n**Kind:** owner_action\n**Needs:** file config/app.yaml\n**Recommendation:** none\n\n<!-- claude-factory run=r7 -->";
const body = (text = ANSWER, name = "Ann") => composeComment("answer", { name, answers: [{ text }] });

let saved: string | undefined;
let tmp: string;
let users: Users;
let env: Env;
let local: string;
let repoId: string;
let kicked: string[];
let holds: { issue: number; next: { kind: string; runId?: string } }[];

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "help-answer-"));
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
  const rec = addRepo(users.ann.id, { url: dir, method: "local" });
  repoId = rec.id;
  local = localRepoName(rec);
});
afterAll(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

beforeEach(() => {
  kicked = [];
  holds = [];
  env = makeEnv(users, {}, { concurrency: 0 });
  const base = ConfigSchema.parse({ watchers: [{ id: "w-local", github_repo: "acme/app", every: "24h" }] }).watchers[0]!;
  const watcher: WatcherConfig = { ...base, github_repo: local, repoId, ownerId: users.ann.id };
  env.config.watchers = [watcher];
  Object.assign(env.ctx, {
    watchers: {
      tracked: () => [{ watcher, status: { id: watcher.id, lastActions: [], holds }, issues: [] }],
      identityOf: () => undefined,
      kickRepo: (repo: string) => void kicked.push(repo),
    },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  env.close();
});

const store = () => storeFor(local) as LocalStore;
const labelsOf = async (n: number) => [...(await store().storyOf(n))!.labels].sort();
const commentsOf = async (n: number) => (await store().comments(n)).map((c) => c.body);
/** A story that waits for an answer. */
const waiting = async (question = QUESTION, kind = "questions", runId?: string) => {
  const n = (await store().create({ title: "Export a report", body: "Please.", labels: [NEEDS, "bug"] })).number;
  await store().comment(n, question);
  holds.push({ issue: n, next: { kind, ...(runId ? { runId } : {}) } });
  return n;
};

const setup = (issue: number, owner: User = users.ann) => ({ ...plantStoryConversation(owner.id, "answer-question", local, issue), owner });
type S = ReturnType<typeof setup>;
const prep = (s: S, text?: string) => prepareAnyAction(env.ctx, s.owner, s.conversation, { message: s.message, index: 0, ...(text === undefined ? {} : { text }) }, env.deps());
const confirm = (s: S, token: string | undefined, text: string | undefined = ANSWER, deps: Partial<ActionDeps> = {}) =>
  confirmAnyAction(env.ctx, s.owner, s.conversation, async () => ({ token, message: s.message, index: 0, ...(text === undefined ? {} : { text }) }), env.deps(deps));
const refusal = async (p: Promise<unknown>): Promise<ActionRefused> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ActionRefused) return e;
    throw e;
  }
  throw new Error("not refused");
};
/** Nothing was posted and no label changed. */
const untouched = async (n: number, comments = 1) => {
  expect(await commentsOf(n)).toHaveLength(comments);
  expect(await labelsOf(n)).toEqual(["bug", NEEDS]);
};

describe("the preview", () => {
  it("asks for the answer, then shows the exact comment, and writes nothing", async () => {
    const n = await waiting();
    const s = setup(n);
    const first = await prep(s);
    expect(first.token).toBeUndefined();
    expect(first.preview).toMatchObject({ action: "answer-question", needsText: true });
    const second = await prep(s, ANSWER);
    expect(second.token).toBeDefined();
    expect(second.preview.posted).toEqual({ repo: local, issue: n, body: body() });
    await untouched(n);
  });

  it("refuses a bad text, another account, and a story with nothing to answer", async () => {
    const n = await waiting();
    const s = setup(n);
    expect(await refusal(prep(s, "  "))).toMatchObject({ status: 400, message: "write your answer" });
    for (const bad of ["x".repeat(60_001), "<!-- claude-factory run=1 -->", "x".repeat(60_000)]) expect((await refusal(prep(s, bad))).status).toBe(400);
    expect(await refusal(prep(setup(n, users.bob), ANSWER))).toMatchObject({ status: 404, message: "story not found" });
    holds = [];
    expect(await refusal(prep(s))).toMatchObject({ status: 409, code: "not-applies" });
    const unlabelled = await waiting();
    await store().setLabels(unlabelled, undefined, [NEEDS]);
    expect(await refusal(prep(setup(unlabelled)))).toMatchObject({ status: 409, code: "not-applies" });
    const answered = await waiting();
    await store().comment(answered, "I answered.");
    expect(await refusal(prep(setup(answered)))).toMatchObject({ status: 409, code: "not-applies" });
  });
});

describe("the confirm", () => {
  it("posts the comment, removes the label, audits twice without the text and works once", async () => {
    const n = await waiting();
    const s = setup(n);
    const digest = commentDigest((await store().comments(n))[0]!);
    const p = await prep(s, ANSWER);
    const post = vi.spyOn(store(), "comment");
    const postsAtAudit: number[] = [];
    const r = await confirm(s, p.token, ANSWER, {
      audit: (by, e) => {
        postsAtAudit.push(post.mock.calls.length);
        env.audit.push({ by, e });
      },
    });
    expect(postsAtAudit).toEqual([0, 1]);
    expect(r).toMatchObject({ stored: true, outcome: { action: "answer-question", result: "done", seen: "open" } });
    expect(r.outcome.words).toContain("Your answer was posted on");
    expect(r.outcome.words).toContain(`"${NEEDS}" was removed`);
    expect(await commentsOf(n)).toEqual([QUESTION, body()]);
    expect(await labelsOf(n)).toEqual(["bug"]);
    const detail = `answer-question; story ${local}#${n}; comment ${textDigest(body())}; question ${digest}`;
    expect(env.audit.map((a) => a.e.detail)).toEqual([`${detail}; approved`, `${detail}; done`]);
    expect(JSON.stringify([env.audit, env.logs])).not.toContain(ANSWER);
    expect(kicked).toEqual([local]);
    expect((await refusal(confirm(s, p.token))).code).toBe("token");
  });

  it("posts nothing when the approval cannot be written, and frees the story", async () => {
    const n = await waiting();
    const s = setup(n);
    const p = await prep(s, ANSWER);
    const full = () => {
      throw new Error("full");
    };
    expect(await refusal(confirm(s, p.token, ANSWER, { audit: full }))).toMatchObject({ status: 503, message: expect.stringContaining("nothing was posted") });
    await untouched(n);
    const release = claimRetry(env.ctx, local, n);
    expect(release).toBeDefined();
    release?.();
  });

  it("keeps the post and the approval when only the outcome line fails", async () => {
    const n = await waiting();
    const s = setup(n);
    const p = await prep(s, ANSWER);
    const lines: string[] = [];
    const r = await confirm(s, p.token, ANSWER, {
      audit: (_by, e) => {
        if (!e.detail?.endsWith("approved")) throw new Error("full");
        lines.push(e.detail);
      },
    });
    expect(r).toMatchObject({ stored: false, outcome: { result: "done" } });
    expect(lines).toHaveLength(1);
    expect(await commentsOf(n)).toHaveLength(2);
  });

  it("is stale when the question or the signer changed, and writes nothing", async () => {
    const changes: [string, (n: number) => unknown, number][] = [
      ["a newer question", (n) => store().comment(n, QUESTION.replace("Which?", "Where?")), 2],
      ["a comment since", (n) => store().comment(n, "I answered."), 2],
      ["the hold cleared", () => void (holds.length = 0), 1],
      ["the question gone", () => vi.spyOn(store(), "comments").mockResolvedValueOnce([]), 1],
      ["a rename", () => updateUser(users.ann.id, { name: "Anna" }), 1],
    ];
    try {
      for (const [what, change, count] of changes) {
        const n = await waiting();
        const s = setup(n);
        const p = await prep(s, ANSWER);
        await change(n);
        expect(await refusal(confirm(s, p.token)), what).toMatchObject({ status: 409, code: "stale" });
        await untouched(n, count);
      }
    } finally {
      await updateUser(users.ann.id, { name: "Ann" });
    }
  });

  it("stays a 502 when the comments cannot be read", async () => {
    const n = await waiting();
    const s = setup(n);
    const p = await prep(s, ANSWER);
    const spy = vi.spyOn(store(), "comments").mockRejectedValueOnce(new Error("no"));
    expect((await refusal(confirm(s, p.token))).status).toBe(502);
    spy.mockRestore();
    await untouched(n);
  });

  it("refuses another or no text, a changed owner and a story already held", async () => {
    const n = await waiting();
    const s = setup(n);
    for (const text of ["Something else.", ""]) {
      const p = await prep(s, ANSWER);
      const sent = { token: p.token, message: s.message, index: 0, ...(text ? { text } : {}) };
      expect((await refusal(confirmAnyAction(env.ctx, s.owner, s.conversation, async () => sent, env.deps()))).code).toBe("token");
    }
    const p = await prep(s, ANSWER);
    env.config.watchers[0]!.ownerId = users.bob.id;
    expect(await refusal(confirm(s, p.token))).toMatchObject({ status: 404, message: "story not found" });
    env.config.watchers[0]!.ownerId = users.ann.id;
    const again = await prep(s, ANSWER);
    const release = claimRetry(env.ctx, local, n);
    expect(await refusal(confirm(s, again.token))).toMatchObject({ status: 409, message: expect.stringContaining("right now") });
    release?.();
    await untouched(n);
  });

  it("refuses an owner action answered with the recommendation only", async () => {
    const n = await waiting(OWNER_QUESTION, "owner_action", "r7");
    expect(await refusal(prep(setup(n), "Go with the recommendation."))).toMatchObject({ status: 409, message: expect.stringContaining("`config/app.yaml`") });
    expect((await prep(setup(n), "Committed it.")).token).toBeDefined();
    await untouched(n);
  });
});

describe("the words of a result", () => {
  it("says what was posted and what is left", () => {
    const said = (result: Parameters<typeof answerWords>[0], post: "posted" | "before" | "not-posted") => answerWords(result, { post, read: { ok: true } }, "the story a#1", '"x"');
    expect(said("done", "before").words).toContain("already on");
    expect(said("partly", "posted")).toMatchObject({ words: expect.stringContaining("still there"), recovery: expect.stringContaining("next check") });
    expect(said("partly", "not-posted").words).toContain("was not posted");
    expect(said("not-done", "not-posted").words).toContain("Nothing was changed");
    expect(said("missing", "posted").words).toContain("did not find");
    expect(said("unconfirmed", "posted").words).toContain("could not confirm");
  });
});
