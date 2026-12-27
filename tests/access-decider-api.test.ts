import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessQuestion } from "../src/auth/access-decider.js";
import { addRepo } from "../src/auth/repos.js";
import { createCampaign, readCampaign } from "../src/campaigns/store.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { createSession } from "../src/refinement/store.js";
import { ACCESS_DENIED, ACCESS_UNANSWERED } from "../src/server/access-check.js";
import { helpTurnsOf } from "../src/server/api-help.js";
import { stateId } from "../src/server/help-evidence.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

// The access decider (#1710) through the whole chain: a plugin file, the loader, the server, the permission table and the handlers.
// Ann owns both repositories; the admin owns none.

type Decision = { decision: "allow" | "deny" };
type Holder = { __scfAccessDecision?: Decision | ((q: AccessQuestion) => Decision) };
const holder = globalThis as Holder;
const OPEN = "acme/open-app";
const SECRET = "acme/hidden-app";

let tmp: string;
let saved: Record<string, string | undefined>;
let kc: FakeKeychain;
let server: Awaited<ReturnType<typeof startTestServer>>;
let admin: TestSession;
let ann: TestSession;
let openId: string;
let secretId: string;
let questions: AccessQuestion[] = [];

const decide = (fn: (q: AccessQuestion) => boolean): void => {
  holder.__scfAccessDecision = (q) => {
    questions.push(q);
    return { decision: fn(q) ? "allow" : "deny" };
  };
};
/** Allows everything, except what is about the hidden repository. */
const hideSecret = (): void => decide((q) => q.place.repository !== secretId);

const run = (runId: string, repo: string, over: Partial<RunSummary> = {}): string => {
  const runDir = join(tmp, "runs", runId);
  mkdirSync(runDir, { recursive: true });
  saveRun({
    runId, flow: "quick", task: `work on ${repo}`, vars: { github_repo: repo, issue: "7" }, repo: "/x", status: "stopped", reason: "interrupted", runDir, owner: ann.user.id,
    startedAt: new Date(Date.now() - 7_200_000).toISOString(), finishedAt: new Date(Date.now() - 3_600_000).toISOString(), totalCostUsd: 0, history: [],
    flowDef: { name: "quick", steps: [] }, state: { next: "a", steps: {}, visits: {} }, ...over,
  } as unknown as RunSummary);
  return runId;
};

async function call(who: TestSession, method: string, path: string, body?: unknown) {
  const r = await fetch(`${server.base}/api/${path}`, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...who.headers(method) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, text, json: () => JSON.parse(text) };
}

beforeAll(async () => {
  saved = { FACTORY_HOME: process.env.FACTORY_HOME, FAKE_HELP: process.env.FAKE_HELP };
  tmp = mkdtempSync(join(tmpdir(), "access-api-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  mkdirSync(join(tmp, "repo"));
  const plugin = JSON.stringify(resolve("tests/fixtures/plugins/access-decider.mjs"));
  writeFileSync(join(process.env.FACTORY_HOME, "config.yaml"), `default_model: sonnet\nhelp:\n  enabled: true\n  actions: true\nplugins:\n  - module: ${plugin}\n`);
  kc = fakeKeychain();
  holder.__scfAccessDecision = { decision: "allow" };
  server = await startTestServer({ repo: join(tmp, "repo"), runsDir: join(tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, log: () => undefined });
  admin = await signInAs(server.base);
  ann = await signInAs(server.base, { name: "Ann", email: "ann@example.com", role: "user" });
  openId = addRepo(ann.user.id, { url: OPEN, method: "none" }).id;
  secretId = addRepo(ann.user.id, { url: SECRET, method: "none" }).id;
  run("r-open", OPEN);
  run("r-hidden", SECRET);
  createSession(ann.user.id, { repo: OPEN, idea: "an idea" });
  createSession(ann.user.id, { repo: SECRET, idea: "an idea" });
  await server.ctx.scheduler.whenIndexReady();
});
beforeEach(() => {
  questions = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.FAKE_HELP;
});
afterAll(() => {
  server.close();
  delete holder.__scfAccessDecision;
  kc.remove();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("lists", () => {
  const both: [string, "admin" | "ann"][] = [
    ["runs", "admin"], ["runs", "ann"], ["run-filters", "admin"], ["run-filters", "ann"], ["search?q=app", "admin"], ["search?q=app", "ann"],
    ["admin/repos", "admin"], ["repos", "ann"], ["refinement", "admin"], ["refinement", "ann"], ["next", "admin"], ["board", "admin"], ["your-turn", "admin"],
  ];
  it.each(both)("GET %s (%s) leaves out what the decider denies, and only that", async (path, name) => {
    const who = name === "admin" ? admin : ann;
    decide(() => true);
    const all = await call(who, "GET", path);
    expect(all.status, all.text).toBe(200);
    expect(all.text).toContain("open-app");
    expect(all.text).toContain("hidden-app");
    hideSecret();
    const some = await call(who, "GET", path);
    expect(some.status, some.text).toBe(200);
    expect(some.text).toContain("open-app");
    expect(some.text).not.toContain("hidden-app");
  });

  it("counts only the runs that the account may see", async () => {
    decide(() => true);
    expect((await call(admin, "GET", "run-owners")).json()).toMatchObject([{ id: ann.user.id, runs: 2 }]);
    hideSecret();
    expect((await call(admin, "GET", "run-owners")).json()).toMatchObject([{ id: ann.user.id, runs: 1 }]);
  });

  it("the change feed does not name a hidden run", async () => {
    decide(() => true);
    const since = (await call(admin, "GET", "feed")).json().seq as number;
    run("r-feed-open", OPEN);
    run("r-feed-hidden", SECRET);
    server.ctx.feed!.tick();
    hideSecret();
    const ids = ((await call(admin, "GET", `feed?since=${since}`)).json().changes as { id: string }[]).map((c) => c.id);
    expect(ids).toContain("r-feed-open");
    expect(ids).not.toContain("r-feed-hidden");
  });

  it("is refused, not cut short, when the decider does not answer for one place", async () => {
    holder.__scfAccessDecision = (q) => {
      if (q.place.repository === secretId) throw new Error("no answer");
      return { decision: "allow" };
    };
    const r = await call(admin, "GET", "runs");
    expect(r.status).toBe(403);
    expect(r.text).toContain(ACCESS_UNANSWERED);
  });

  it("one denied run answers 403 also for an admin", async () => {
    hideSecret();
    expect((await call(admin, "GET", "runs/r-hidden")).status).toBe(403);
    expect((await call(admin, "GET", "runs/r-open")).status).toBe(200);
  });
});

describe("a repository named by an admin route", () => {
  it.each(["publish-remote", "move-to-github"])("POST repos/:id/%s asks at that repository and is refused there", async (action) => {
    hideSecret();
    const r = await call(admin, "POST", `repos/${secretId}/${action}`, {});
    expect(r.status).toBe(403);
    expect(r.text).toContain(ACCESS_DENIED);
    expect(questions.map((q) => q.place.repository)).toContain(secretId);
  });
});

describe("POST runs", () => {
  const yaml = (repo?: string) => `name: probe\n${repo ? `vars:\n  github_repo: ${repo}\n` : ""}steps:\n  - id: one\n    type: shell\n    run: "true"\n`;
  const submits = () => vi.spyOn(server.ctx.scheduler, "submit").mockReturnValue("r-made");

  it("a repository of another account that is denied starts nothing", async () => {
    hideSecret();
    const submit = submits();
    const r = await call(admin, "POST", "runs", { yaml: yaml(), task: "t", vars: { github_repo: SECRET } });
    expect(r.status).toBe(403);
    expect(r.text).toContain(ACCESS_DENIED);
    expect(submit).not.toHaveBeenCalled();
  });

  it("a denied repository that only the flow's defaults name starts nothing", async () => {
    hideSecret();
    const submit = submits();
    const r = await call(admin, "POST", "runs", { yaml: yaml(SECRET), task: "t" });
    expect(r.status).toBe(403);
    expect(questions.at(-1)).toMatchObject({ permission: "start-work", place: { repository: secretId } });
    expect(submit).not.toHaveBeenCalled();
  });

  it("an allowed start is submitted with the variables that were asked about", async () => {
    hideSecret();
    const submit = submits();
    const r = await call(admin, "POST", "runs", { yaml: yaml(OPEN), task: "t" });
    expect(r.status, r.text).toBe(201);
    expect(questions.at(-1)).toMatchObject({ permission: "start-work", place: { repository: openId } });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]![0]).toMatchObject({ kind: "run", frozenVars: true, vars: { github_repo: OPEN } });
  });
});

describe("campaigns", () => {
  const campaign = (repos: [string, string][]): string => {
    const made = createCampaign({ title: "Bump", text: "Use the new version", owner: ann.user.id, workspace: "default" }, () => repos.map(([repoId, name]) => ({ repoId, name })));
    if (!made.ok) throw new Error("no campaign");
    return made.campaign.id;
  };
  it.each(["start", "approve", "pause", "resume", "stop"])("%s is refused when one of its repositories is denied, and changes nothing", async (action) => {
    const id = campaign([[openId, OPEN], [secretId, SECRET]]);
    const before = readCampaign(id);
    hideSecret();
    const r = await call(admin, "POST", `campaigns/${id}/${action}`, {});
    expect(r.status, r.text).toBe(403);
    expect(r.text).toContain(ACCESS_DENIED);
    expect(questions.some((q) => q.permission === "start-work" && q.place.repository === secretId)).toBe(true);
    expect(readCampaign(id)).toEqual(before);
  });
  it("cannot be made or changed to hold a denied repository", async () => {
    hideSecret();
    expect((await call(ann, "POST", "campaigns", { title: "T", text: "X", repos: [SECRET] })).status).toBe(403);
    const made = await call(ann, "POST", "campaigns", { title: "T", text: "X", repos: [OPEN] });
    expect(made.status, made.text).toBe(201);
    expect((await call(ann, "PATCH", `campaigns/${made.json().id}`, { repos: [SECRET] })).status).toBe(403);
    expect(readCampaign(made.json().id)!.repos.map((r) => r.name)).toEqual([OPEN]);
    expect((await call(ann, "DELETE", `campaigns/${made.json().id}`)).status).toBe(200);
  });
  it("the list shows the allowed rows only, and not a campaign with none", async () => {
    const mixed = campaign([[openId, OPEN], [secretId, SECRET]]);
    const hidden = campaign([[secretId, SECRET]]);
    hideSecret();
    const list = (await call(admin, "GET", "campaigns")).json().campaigns as { id: string }[];
    expect(list.find((c) => c.id === mixed)).toMatchObject({ hiddenRepos: 1 });
    expect(list.some((c) => c.id === hidden)).toBe(false);
    expect((await call(admin, "GET", `campaigns/${hidden}`)).status).toBe(404);
    expect((await call(admin, "GET", `campaigns/${mixed}`)).text).not.toContain("hidden-app");
  });
});

describe("a repository named in the body or the query", () => {
  it.each([
    ["POST", "refinement", { repo: SECRET, idea: "an idea" }],
    ["POST", "changes", { repo: SECRET, text: "a change" }],
    ["GET", `refinement/backlog?repo=${SECRET}`, undefined],
    ["GET", `product-faults?repo=${SECRET}`, undefined],
  ])("%s %s is refused when it is denied", async (method, path, body) => {
    hideSecret();
    const r = await call(ann, method, path, body);
    expect(r.status, r.text).toBe(403);
    expect(r.text).toContain(ACCESS_DENIED);
  });
});

describe("Ask Foundry", () => {
  /** A stopped run of Ann and a finished answer that offers to cancel it. */
  async function proposed(runId: string) {
    run(runId, SECRET);
    const id = stateId("run", runId);
    process.env.FAKE_HELP = JSON.stringify({ type: "status", summary: "It is stopped.", certainty: "confirmed", evidence: [id], actions: [{ id: "cancel-run", title: "x", impact: "x", source: id }] });
    const r = await call(ann, "POST", "help/conversations", { question: "Can you cancel it?", context: { page: `#/runs/${runId}`, kind: "run", id: runId } });
    expect(r.status, r.text).toBe(202);
    await helpTurnsOf(server.ctx).idle();
    return (await call(ann, "GET", `help/conversations/${r.json().id}`)).json() as { id: string; messages: { id: string; reply: { actions?: unknown[] } }[] };
  }

  it("an allowing connector hides nothing: the run is read, the action offered, previewed and done", async () => {
    decide(() => true);
    const c = await proposed("r-help-yes");
    const message = c.messages[1]!;
    expect(message.reply.actions).toHaveLength(1);
    const preview = await call(ann, "POST", `help/conversations/${c.id}/actions`, { message: message.id, index: 0 });
    expect(preview.status, preview.text).toBe(200);
    const done = await call(ann, "POST", `help/conversations/${c.id}/actions/confirm`, { token: preview.json().token, message: message.id, index: 0 });
    expect(done.status, done.text).toBe(200);
    expect(done.json()).toMatchObject({ outcome: { action: "cancel-run", result: "done" } });
    // the action asked for its own permission at the run's repository, not only for ask-foundry
    expect(questions.some((q) => q.permission === "start-work" && q.place.repository === secretId)).toBe(true);
  });

  it("a denial of the action's own permission refuses the confirmed action, and the run stays", async () => {
    decide(() => true);
    const c = await proposed("r-help-no");
    const message = c.messages[1]!;
    const { token } = (await call(ann, "POST", `help/conversations/${c.id}/actions`, { message: message.id, index: 0 })).json();
    decide((q) => q.permission !== "start-work");
    const cancel = vi.spyOn(server.ctx.scheduler, "cancel");
    const refused = await call(ann, "POST", `help/conversations/${c.id}/actions/confirm`, { token, message: message.id, index: 0 });
    expect(refused.text).not.toContain('"result":"done"');
    expect(cancel).not.toHaveBeenCalled();
    expect(server.ctx.scheduler.statusOf("r-help-no")).toBe("stopped");
  });

  it("the page context holds the run only when its repository is allowed", async () => {
    const context = { page: "#/runs/r-hidden", kind: "run", id: "r-hidden" };
    decide(() => true);
    const seen = await call(ann, "POST", "help/context", context);
    expect(seen.status, seen.text).toBe(200);
    hideSecret();
    const hidden = await call(ann, "POST", "help/context", context);
    expect(hidden.status, hidden.text).toBe(200);
    expect(seen.text).not.toBe(hidden.text);
    expect(hidden.text).not.toContain("hidden-app");
  });
});
