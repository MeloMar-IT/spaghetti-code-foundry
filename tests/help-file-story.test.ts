import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { localRepoName } from "../src/auth/local-name.js";
import { addRepo } from "../src/auth/repos.js";
import type { User } from "../src/auth/users.js";
import { ConfigSchema, type WatcherConfig } from "../src/config.js";
import { getConversation, helpPath } from "../src/help/store.js";
import { repoGhIdentity } from "../src/queue/gh-identity.js";
import { ActionRefused, type ActionDeps } from "../src/server/help-actions.js";
import { FILE_FOOTER, filedText } from "../src/server/help-file-story.js";
import { confirmAnyAction, prepareAnyAction } from "../src/server/help-story-actions.js";
import type { LocalStore } from "../src/stories/local-store.js";
import { storeFor } from "../src/stories/store.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { makeEnv, makeUsers, plantDraftConversation, type Env, type Users } from "./helpers/help-actions.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const TOKEN = `github_pat_${"s".repeat(40)}`;
const LEAK = `github_pat_${"q".repeat(40)}`;
const DRAFT = { title: "Export a report", text: `As a user I want a report.\n<!-- claude-factory run=abc -->\nKey: ${LEAK}` };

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

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  gh = fakeGithub();
  tmp = mkdtempSync(join(tmpdir(), "help-file-"));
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
  env.config.watchers = [watcher("w-local", local), watcher("w-app", "acme/app", { repoId: appRepoId })];
  Object.assign(env.ctx, {
    watchers: {
      tracked: () => [],
      identityOf: (cfg: WatcherConfig) => (cfg.repoId && cfg.github_repo.includes("/") ? repoGhIdentity(cfg.repoId, { config: () => env.config }) : undefined),
      kickRepo: () => {},
    },
  });
  gh.setBugIssues([]);
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.FAKE_GH_FAIL_API;
  delete process.env.FAKE_GH_SLEEP;
  rmSync(`${helpPath()}.tmp`, { recursive: true, force: true });
  env.close();
});

const setup = (repo = "acme/app", owner: User = users.ann, draft = DRAFT) => ({ ...plantDraftConversation(owner.id, repo, draft), owner });
type S = ReturnType<typeof setup>;
const prep = (s: S, deps: Partial<ActionDeps> = {}) => prepareAnyAction(env.ctx, s.owner, s.conversation, { message: s.message, index: 0 }, env.deps(deps));
const confirm = (s: S, token: string | undefined, deps: Partial<ActionDeps> = {}, owner: User = s.owner) => confirmAnyAction(env.ctx, owner, s.conversation, async () => ({ token, message: s.message, index: 0 }), env.deps(deps));
const refusal = async (p: Promise<unknown>): Promise<ActionRefused> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ActionRefused) return e;
    throw e;
  }
  throw new Error("not refused");
};
const store = () => storeFor(local) as LocalStore;
const outcomesOf = (s: S) => getConversation(s.owner.id, s.conversation).messages.at(-1)!.outcomes ?? [];
const filedAlready = { status: 409, message: "this draft was filed already" };

describe("the filed text", () => {
  const guard = { patterns: [] };

  it("takes out secrets, comments and control characters, and cuts", () => {
    const t = filedText({ title: `A\u0007 ${"x".repeat(100)}`, text: `one\r\ntwo <!<!-- a -->-- claude-factory --> three ${LEAK}\n<!-- never closed` }, guard)!;
    expect(t.title).toHaveLength(80);
    expect(t.title.startsWith("A x")).toBe(true);
    expect(t.body).not.toContain("<!--");
    expect(t.body).not.toContain(LEAK);
    expect(t.body).toContain("[removed");
    expect(t.body.startsWith("one\ntwo ")).toBe(true);
    expect(t.body.endsWith(`\n\n${FILE_FOOTER}`)).toBe(true);
    expect(filedText({ title: "t", text: "y".repeat(5000) }, guard)!.body).toHaveLength(4000 + 2 + FILE_FOOTER.length);
  });

  it("is nothing when the title or the text is empty after the checks", () => {
    expect(filedText({ title: "t", text: "<!-- only hidden -->" }, guard)).toBeUndefined();
    expect(filedText({ title: "<!-- x -->", text: "t" }, guard)).toBeUndefined();
  });
});

describe("filing on GitHub", () => {
  it("shows exactly what is filed, creates one issue with the watcher's sign-in and reads it back", async () => {
    const log = gh.authLog();
    const s = setup();
    const p = await prep(s);
    const filed = p.preview.filed!;
    expect(filed.repo).toBe("acme/app");
    expect(filed.body).not.toContain(LEAK);
    expect(filed.body).not.toContain("claude-factory");
    expect(gh.bugIssues()).toEqual([]);
    const r = await confirm(s, p.token);
    const [issue, ...more] = gh.bugIssues();
    expect(more).toEqual([]);
    expect(issue).toMatchObject({ title: filed.title, body: filed.body, labels: [] });
    expect(r).toMatchObject({ stored: true, outcome: { result: "done", seen: "open", about: { kind: "story", repo: "acme/app", issue: issue!.number } } });
    expect(r.outcome.words).toContain(`acme/app#${issue!.number}`);
    expect(r.outcome.words).toContain(`https://github.com/acme/app/issues/${issue!.number}`);
    expect(r.outcome.recovery).toContain("close the issue");
    expect(outcomesOf(s)).toEqual([r.outcome]);
    expect(env.audit).toHaveLength(1);
    expect(env.audit[0]!.e).toMatchObject({ result: "ok", detail: "file-story; repo acme/app; done" });
    expect(log.rows().every((x) => x.token === TOKEN)).toBe(true);
    expect(await refusal(prep(s))).toMatchObject(filedAlready);
  });

  it("creates one issue for two confirmations at once, and stays blocked after a fresh load", async () => {
    const s = setup();
    const p = await prep(s);
    const both = await Promise.allSettled([confirm(s, p.token), confirm(s, p.token)]);
    expect(both.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(gh.bugIssues()).toHaveLength(1);
    vi.resetModules();
    const fresh = await import("../src/server/help-story-actions.js");
    const { ActionGrants } = await import("../src/help/grants.js");
    await expect(fresh.prepareAnyAction(env.ctx, s.owner, s.conversation, { message: s.message, index: 0 }, env.deps({ grants: new ActionGrants() }))).rejects.toMatchObject(filedAlready);
  });

  it("refuses a second token of the same draft after the first one filed it", async () => {
    const s = setup();
    const { ActionGrants } = await import("../src/help/grants.js");
    const other = new ActionGrants();
    const first = await prep(s);
    const second = await prep(s, { grants: other });
    await confirm(s, first.token);
    expect(await refusal(confirm(s, second.token, { grants: other }))).toMatchObject(filedAlready);
    expect(gh.bugIssues()).toHaveLength(1);
  });

  it("says unconfirmed when the create fails, and does not try again", async () => {
    const s = setup();
    const p = await prep(s);
    const log = gh.authLog();
    process.env.FAKE_GH_FAIL_API = "create";
    const r = await confirm(s, p.token);
    expect(r.outcome).toMatchObject({ result: "unconfirmed", seen: "unknown", about: { kind: "repo", repo: "acme/app" } });
    expect(log.rows()).toHaveLength(1);
    delete process.env.FAKE_GH_FAIL_API;
    expect(await refusal(prep(s))).toMatchObject(filedAlready);
  });

  it("names the new number when the story cannot be read back", async () => {
    const s = setup();
    const p = await prep(s);
    process.env.FAKE_GH_FAIL_API = "read";
    const r = await confirm(s, p.token);
    const n = gh.bugIssues()[0]!.number;
    expect(r.outcome).toMatchObject({ result: "unconfirmed", about: { kind: "story", repo: "acme/app", issue: n } });
    expect(r.outcome.words).toContain(`acme/app#${n}`);
  });

  it("gives up a create that does not answer, after one attempt", async () => {
    const s = setup();
    const p = await prep(s);
    const log = gh.authLog();
    process.env.FAKE_GH_SLEEP = "0.5";
    const r = await confirm(s, p.token, { ghTimeoutMs: 100 });
    delete process.env.FAKE_GH_SLEEP;
    expect(r.outcome.result).toBe("unconfirmed");
    expect(log.rows().length).toBeLessThanOrEqual(1);
    expect(gh.bugIssues()).toEqual([]);
    expect(await refusal(prep(s))).toMatchObject(filedAlready);
  });
});

describe("filing in a local project", () => {
  it("writes the reservation before the create, files the story and names its file", async () => {
    const s = setup(local);
    const p = await prep(s);
    const real = store().create.bind(store());
    let reserved = "";
    vi.spyOn(store(), "create").mockImplementation((o, t, g) => {
      reserved = readFileSync(helpPath(), "utf8");
      expect(t).toBeGreaterThan(0);
      return real(o, t, g);
    });
    const r = await confirm(s, p.token);
    expect(JSON.parse(reserved).filed).toContainEqual(expect.objectContaining({ conversation: s.conversation, message: s.message, draft: 0 }));
    expect(r.outcome).toMatchObject({ result: "done", about: { kind: "story", repo: local } });
    const n = (r.outcome.about as { issue: number }).issue;
    expect(r.outcome.words).toContain(`${local}#${n}`);
    expect(r.outcome.words).toContain(`.scf/stories/${n}-export-a-report.md`);
    expect(r.outcome.recovery).toContain("closed");
    expect((await store().storyOf(n))!.labels).toEqual([]);
    expect((await store().get(n))!.title).toBe(p.preview.filed!.title);
  });

  it("creates nothing when the reservation cannot be written", async () => {
    const s = setup(local);
    const p = await prep(s);
    const create = vi.spyOn(store(), "create");
    mkdirSync(`${helpPath()}.tmp`);
    expect(await refusal(confirm(s, p.token))).toMatchObject({ status: 500, message: expect.stringContaining("nothing was created") });
    expect(create).not.toHaveBeenCalled();
    expect(env.audit.at(-1)!.e.result).toBe("failed");
  });

  it("stays blocked when the story is made but the outcome cannot be stored", async () => {
    const s = setup(local);
    const p = await prep(s);
    const real = store().create.bind(store());
    vi.spyOn(store(), "create").mockImplementation(async (o, t, g) => {
      const made = await real(o, t, g);
      mkdirSync(`${helpPath()}.tmp`);
      return made;
    });
    expect(await confirm(s, p.token)).toMatchObject({ stored: false, outcome: { result: "done" } });
    rmSync(`${helpPath()}.tmp`, { recursive: true });
    expect(outcomesOf(s)).toEqual([]);
    expect(await refusal(prep(s))).toMatchObject(filedAlready);
  });

  it("says partly, with number and file, when git does not commit", async () => {
    const s = setup(local);
    const p = await prep(s);
    // a connected repository commits stories on scf/stories: a held ref lock makes that commit fail
    mkdirSync(join(dir, ".git", "refs", "heads", "scf"), { recursive: true });
    const lock = join(dir, ".git", "refs", "heads", "scf", "stories.lock");
    writeFileSync(lock, "");
    try {
      const r = await confirm(s, p.token);
      expect(r.outcome).toMatchObject({ result: "partly", about: { kind: "story", repo: local } });
      const n = (r.outcome.about as { issue: number }).issue;
      expect(r.outcome.words).toContain(`${local}#${n}`);
      expect(r.outcome.words).toContain(`.scf/stories/${n}-export-a-report.md`);
    } finally {
      rmSync(lock, { force: true });
    }
  });

  it("checks again under the lock, writes nothing then and frees the draft", async () => {
    const s = setup(local);
    const p = await prep(s);
    const count = () => (existsSync(join(dir, ".scf/stories")) ? readdirSync(join(dir, ".scf/stories")).length : 0);
    const before = count();
    const real = store().create.bind(store());
    const spy = vi.spyOn(store(), "create").mockImplementation((o, t, g) => {
      env.config.watchers[0]!.enabled = false;
      return real(o, t, g);
    });
    expect(await refusal(confirm(s, p.token))).toMatchObject({ status: 409 });
    expect(count()).toBe(before);
    spy.mockRestore();
    env.config.watchers[0]!.enabled = true;
    expect((await prep(s)).token).toBeDefined();
  });
});

describe("who may file, and when it is too late", () => {
  const nothing = () => expect(gh.bugIssues()).toEqual([]);

  it("answers 404 for another user's repository, and a token works for its owner only", async () => {
    expect(await refusal(prep(setup("acme/app", users.bob)))).toMatchObject({ status: 404, message: "repository not found" });
    const s = setup();
    const p = await prep(s);
    expect((await refusal(confirm(s, p.token, {}, users.bob))).code).toBe("token");
    nothing();
  });

  it("needs one enabled issue watcher", async () => {
    env.config.watchers.push(watcher("w-two", "ACME/app", { repoId: appRepoId }));
    expect(await refusal(prep(setup()))).toMatchObject({ status: 409, message: expect.stringContaining("more than one watcher") });
    env.config.watchers = [watcher("w-app", "acme/app", { repoId: appRepoId, enabled: false })];
    expect(await refusal(prep(setup()))).toMatchObject({ status: 409, message: expect.stringContaining("switched off") });
  });

  it.each<[string, number, () => void]>([
    ["removed", 404, () => void env.config.watchers.pop()],
    ["switched off", 409, () => void (env.config.watchers[1]!.enabled = false)],
    ["given to someone else", 404, () => void (env.config.watchers[1]!.ownerId = users.bob.id)],
    ["connected again", 409, () => void (env.config.watchers[1]!.repoId = localRepoId)],
  ])("creates nothing when the watcher was %s after the preview", async (_name, status, change) => {
    const s = setup();
    const p = await prep(s);
    change();
    expect(await refusal(confirm(s, p.token))).toMatchObject({ status });
    nothing();
    expect(env.audit.at(-1)!.e).toMatchObject({ result: "failed" });
  });

  it("refuses a draft that is empty after the checks, and actions that are switched off", async () => {
    expect(await refusal(prep(setup("acme/app", users.ann, { title: "t", text: "<!-- x -->" })))).toMatchObject({ status: 409 });
    const s = setup();
    const p = await prep(s);
    env.setConfig({ actions: false });
    expect((await refusal(confirm(s, p.token))).code).toBe("actions-off");
    nothing();
  });
});
