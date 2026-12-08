import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addRepo } from "../src/auth/repos.js";
import { forgetLevel, setLevel } from "../src/governance/autonomy-store.js";
import { nextStep } from "../src/next-step.js";
import { ConfigSchema, type WatcherConfig } from "../src/config.js";
import type { User } from "../src/auth/users.js";
import { repoGhIdentity } from "../src/queue/gh-identity.js";
import { ActionRefused } from "../src/server/help-actions.js";
import { confirmAnyAction, prepareAnyAction } from "../src/server/help-story-actions.js";
import { mayPush } from "../src/server/repo-change.js";
import { turnDetail, turnMine } from "../src/server/turn-actions.js";
import { turnChange } from "../src/server/turn-change.js";
import { fakeGit, fakeGithub } from "./helpers/fake-github.js";
import { makeEnv, makeUsers, plantStoryConversation, type Env, type Users } from "./helpers/help-actions.js";

// The one-off repository change of a story (#952): the fake gh, a bare repository as the remote, no server.

const NEEDS = "factory:needs-info";
const REPO = "acme/app";
const question = (run = "git rm --cached ui/gen.js", branch = "develop") =>
  `**What you need to do:** Run it.\n\n**Q1. Remove the generated file from git**\n**Kind:** owner_action\n**Branch:** ${branch}\n**Run:** \`${run}\`\n**Recommendation:** none\n\n<!-- claude-factory run=r1 -->`;

let saved: string | undefined;
let home: string;
let users: Users;
let env: Env;
let gh: ReturnType<typeof fakeGithub>;
let kicked: string[];
const HOLDS = [{ issue: 7, next: nextStep("owner_action", { repo: REPO, issue: 7, runId: "r1" }, { watched: true }) }];

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "repo-change-"));
  process.env.FACTORY_HOME = home;
  users = await makeUsers();
});
afterAll(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

let oldEnv: NodeJS.ProcessEnv;
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const remote = (...a: string[]) => git(gh.remote, ...a);

beforeEach(() => {
  oldEnv = { ...process.env };
  gh = fakeGithub();
  const seed = join(gh.tmp, "seed");
  git(seed, "checkout", "-qb", "develop");
  mkdirSync(join(seed, "ui"));
  writeFileSync(join(seed, "ui", "gen.js"), "x\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "generated");
  git(seed, "push", "-q", gh.remote, "develop");
  gh.setBugIssues([{ number: 7, state: "open", state_reason: null, title: "A story", body: "b", labels: [{ name: NEEDS }], html_url: `https://github.com/${REPO}/issues/7`, created_at: "2026-01-01T00:00:00Z", closed_at: null }]);
  kicked = [];
  env = makeEnv(users, {}, { concurrency: 0 });
  const watcher = ConfigSchema.parse({ watchers: [{ id: "w", github_repo: REPO, every: "24h" }] }).watchers[0]!;
  env.config.watchers = [watcher];
  Object.assign(env.ctx, {
    watchers: {
      tracked: () => [{ watcher, status: { id: "w", lastActions: [], holds: HOLDS }, issues: [{ issue: 7, title: "A story", runId: "r1" }] }],
      identityOf: (c: WatcherConfig) => (c.repoId ? repoGhIdentity(c.repoId, { config: () => env.config }) : undefined),
      kickRepo: (repo: string) => void kicked.push(repo),
      statuses: () => [],
    },
  });
  ask(question());
});
afterEach(() => {
  env.close();
  for (const k of Object.keys(process.env)) if (!(k in oldEnv)) delete process.env[k];
  Object.assign(process.env, oldEnv);
  rmSync(gh.tmp, { recursive: true, force: true });
});

/** The question the Foundry posted on the story. */
function ask(body: string) {
  process.env.FAKE_GH_COMMENTS = JSON.stringify({ comments: [{ body, author: { login: "foundry-owner" }, createdAt: "2026-01-02T00:00:00Z", viewerDidAuthor: true }] });
  process.env.FAKE_GH_COMMENTS_PLUS_LOG = "1";
  process.env.FAKE_GH_LOGIN = "foundry-owner";
}

const setup = (owner: User = users.admin) => ({ ...plantStoryConversation(owner.id, "repo-change", REPO, 7), owner });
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
const tip = (b = "develop") => remote("rev-parse", `refs/heads/${b}`);

describe("a one-off repository change", () => {
  it("shows the change without writing, then pushes one commit, answers the question and restarts the story", async () => {
    const before = tip();
    const s = setup();
    const p = await prep(s);
    expect(p.preview.change).toMatchObject({ repo: REPO, branch: "develop", commands: ["git rm --cached ui/gen.js"], files: ["D ui/gen.js"] });
    expect(tip()).toBe(before);
    expect(gh.comments()).toEqual([]);

    const r = await confirm(s, p.token);
    expect(r.outcome).toMatchObject({ action: "repo-change", result: "done" });
    const sha = tip();
    expect(remote("rev-parse", `${sha}^`)).toBe(before);
    expect(remote("log", "-1", "--format=%s", sha)).toBe("Repository change for #7");
    expect(remote("diff", "--name-status", before, sha)).toBe("D\tui/gen.js");
    expect(gh.comments()).toHaveLength(1);
    expect(gh.comments()[0]!.body).toContain(`commit ${sha}`);
    expect(gh.ghLog()).toContain(`--remove-label ${NEEDS}`);
    expect(kicked).toEqual([REPO]);
    const details = env.audit.map((a) => a.e.detail);
    expect(details[0]).toMatch(/repo-change; story acme\/app#7; branch develop; shown [0-9a-f]{64}; approved$/);
    expect(details[1]).toContain(`done; commit ${sha}`);
    expect((await refusal(confirm(s, p.token))).code).toBe("token");
  });

  it("says what the repository said when it refuses the push, and answers nothing", async () => {
    const hook = join(gh.remote, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'rule: changes need a pull request' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const before = tip();
    const s = setup();
    const r = await confirm(s, (await prep(s)).token);
    expect(r.outcome.result).toBe("not-done");
    expect(r.outcome.words).toContain("refused the push");
    expect(r.outcome.words).toContain("changes need a pull request");
    expect(tip()).toBe(before);
    expect(gh.comments()).toEqual([]);
    expect(gh.ghLog()).not.toContain("--remove-label");
  });

  it("refuses the production branch and a force push, and touches nothing", async () => {
    const before = tip("main");
    ask(question("git rm README.md", "main"));
    expect((await refusal(prep(setup()))).message).toContain("never written to");
    ask(question("git push --force origin develop"));
    expect((await refusal(prep(setup()))).message).toContain("a force push is never done");
    expect(tip("main")).toBe(before);
    expect(gh.ghLog()).not.toContain("repo clone");
  });

  it("runs only what was shown: a question or a file that changed stops it", async () => {
    const s = setup();
    const p = await prep(s);
    const seed = join(gh.tmp, "seed");
    writeFileSync(join(seed, "ui", "gen.js"), "changed\n");
    git(seed, "commit", "-qam", "change");
    git(seed, "push", "-q", gh.remote, "develop");
    const moved = tip();
    expect((await refusal(confirm(s, p.token))).code).toBe("stale");
    const q = await prep(s);
    ask(question("git rm ui/gen.js"));
    expect((await refusal(confirm(s, q.token))).code).toBe("stale");
    expect(tip()).toBe(moved);
  });

  it("keeps to the autonomy level of the repository and flow", async () => {
    setLevel("flows", "issue-gitflow", "guarded-write", users.admin.id);
    expect((await refusal(prep(setup()))).message).toContain("autonomy guarded-write does not allow a push");
    expect(gh.ghLog()).not.toContain("repo clone");
    forgetLevel("flows", "issue-gitflow");
  });

  it("pushes a user's change with that repository's own token", async () => {
    const rec = addRepo(users.ann.id, { url: `https://github.com/${REPO}`, method: "github-token", token: "github_pat_ANNSTOKEN00000000000000000000" });
    env.config.watchers = [{ ...env.config.watchers[0]!, repoId: rec.id, ownerId: users.ann.id }];
    Object.assign(env.ctx.watchers, { tracked: () => [{ watcher: env.config.watchers[0], status: { id: "w", lastActions: [], holds: HOLDS }, issues: [{ issue: 7, title: "A story", runId: "r1" }] }] });
    fakeGit(gh);
    const auth = join(gh.tmp, "auth.log");
    process.env.FAKE_GH_AUTH_LOG = auth;
    const s = setup(users.ann);
    const r = await confirm(s, (await prep(s)).token);
    expect(r.outcome.result).toBe("done");
    const clones = readFileSync(auth, "utf8").split("\n").filter((l) => l.includes("repo clone"));
    expect(clones).toHaveLength(2);
    expect(clones.every((l) => l.startsWith("github_pat_ANNSTOKEN"))).toBe(true);
    expect(JSON.stringify([r, env.audit])).not.toContain("github_pat_ANNSTOKEN");
    // an admin gets no exception for another account's repository
    expect(await refusal(prep(setup(users.admin)))).toMatchObject({ status: 403 });
  });

  it("works from Your turn: the item shows the change, and only what was shown runs", async () => {
    const { items } = turnMine(env.ctx, users.admin, true);
    const key = items[0]!.key;
    const detail = await turnDetail(env.ctx, users.admin, true, key);
    expect(detail.change).toEqual({ repo: REPO, branch: "develop", commands: ["git rm --cached ui/gen.js"], mine: true });
    const body = { key, stamp: detail.stamp, digest: detail.digest! };
    const shown = await turnChange(env.ctx, users.admin, body);
    if (!("view" in shown)) throw new Error("no view");
    const before = tip();
    await expect(turnChange(env.ctx, users.admin, { ...body, shown: "0".repeat(64) })).rejects.toMatchObject({ status: 409 });
    expect(tip()).toBe(before);
    const done = await turnChange(env.ctx, users.admin, { ...body, shown: shown.view.shown });
    expect(done).toMatchObject({ outcome: { result: "done", commit: tip() } });
    expect(tip()).not.toBe(before);
  });

  it("is for the owner of the watcher: no user of the server's watcher, no admin for another's", async () => {
    expect((await refusal(prep(setup(users.ann)))).status).toBe(404);
    expect(mayPush({ repoId: "r", ownerId: users.ann.id }, users.admin)).toBe(false);
    expect(mayPush({ repoId: "r", ownerId: users.ann.id }, users.ann)).toBe(true);
  });
});
