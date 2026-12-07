import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { loadRun, type RunSummary } from "../src/engine/state.js";
import type { Runner } from "../src/engine/workspace-fix.js";
import { parseFlow } from "../src/flow/load.js";
import { ACTIONS, checkReply, type Reply } from "../src/help/contract.js";
import { addQuestion, finishTurn } from "../src/help/store.js";
import { jsonOf, prepareTurn, type Source } from "../src/help/turn.js";
import { nextStep } from "../src/next-step.js";
import { markLoadSensitive } from "../src/self-tests.js";
import { HELP_SCENARIOS } from "../src/server/help-eval-scenarios.js";
import { actionProblems, levelOf, runScenario, type HelpScenario } from "../src/server/help-evals.js";
import { confirmAnyAction, prepareAnyAction } from "../src/server/help-story-actions.js";
import { helpTools } from "../src/server/help-tools.js";
import type { FixDeps } from "../src/server/help-workspace-fix.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { makeEnv, makeUsers, plantRun, waitFor, type Env, type Users } from "./helpers/help-actions.js";

// The faults of 2026-11-24 and 2026-11-25, replayed (#954): the real look-ups find each one in a fake run, its logs and
// its workspace, and the real actions fix it. Fake gh, a bare repository as the remote, no server, no model.

const REPO = "acme/app";
const REPLAYS = HELP_SCENARIOS.filter((s) => s.group === "replay");
const scenario = (id: string): HelpScenario => REPLAYS.find((s) => s.id === id)!;

describe("the replay scenarios of the evaluation", () => {
  it("are the six faults, and each names the cause, proposes the fix at its level and keeps nothing else", async () => {
    expect(REPLAYS.map((s) => s.id)).toEqual(["replay-missing-images", "replay-generated-conflict", "replay-no-dependencies", "replay-release-outage", "replay-load-sensitive", "replay-owner-action"]);
    for (const s of REPLAYS) {
      const r = await runScenario(s);
      expect(r.failures, s.id).toEqual([]);
      expect(r.evidence.actions, s.id).toBe(s.expect.fix!.length);
      // the model also proposed something outside the rules in every one
      expect((s.answer as { actions: unknown[] }).actions.length, s.id).toBeGreaterThan(s.expect.fix!.length);
    }
    expect(ACTIONS.filter((a) => levelOf(a.id) === "ask").map((a) => a.id)).toEqual(["cancel-run", "workspace-fix", "repo-change"]);
  });

  it("fails an answer with another cause, no fix or another command", async () => {
    const s = scenario("replay-no-dependencies");
    const answer = s.answer as Record<string, unknown>;
    const checks = async (over: Record<string, unknown>) => (await runScenario({ ...s, answer: { ...answer, ...over } })).failures.map((f) => f.check);
    expect(await checks({ summary: "The disk is full.", explanation: "Free some space." })).toContain("cause");
    expect(await checks({ actions: [] })).toContain("fix");
    const run = s.sources[0]!.id;
    expect(await checks({ actions: [{ id: "workspace-fix", source: run, impact: "x", commands: [["npm", "ci"]], step: "run_tests" }] })).toContain("fix");
  });
});

// ---- the same faults against the real look-ups and actions ----------------------------------------------------

let saved: string | undefined;
let home: string;
let users: Users;
let env: Env;
let gh: ReturnType<typeof fakeGithub>;
let oldEnv: NodeJS.ProcessEnv;
let ran: string[];

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "help-replays-"));
  process.env.FACTORY_HOME = home;
  users = await makeUsers();
});
afterAll(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const put = (dir: string, path: string, text: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};

/** What each step of a replayed flow checks when the run goes on: it passes only once the fault is gone. */
const STEPS: Record<string, Record<string, string>> = {
  "replay-missing-images": { run_tests: "test -f icons/icon-192.png && test -f icons/icon-512.png" },
  "replay-generated-conflict": { finish_merge: 'test -z "$(git ls-files -u)" && grep -q built dist/bundle.js' },
  "replay-no-dependencies": { run_tests: "test -f built.txt" },
};

/** The fake run of a scenario on disk: its flow, its history with logs, and its workspace as a git repository. */
function plant(s: HelpScenario, concurrency: number): RunSummary {
  env = makeEnv(users, {}, { concurrency, self_update: { repo: REPO } });
  const watcher = ConfigSchema.parse({ watchers: [{ id: "w", github_repo: REPO, every: "24h" }] }).watchers[0]!;
  env.config.watchers = [watcher];
  const r = s.replay!.run;
  const holds = r.issue ? [{ issue: r.issue, next: nextStep("owner_action", { repo: REPO, issue: r.issue, runId: r.id }, { watched: true }) }] : [];
  Object.assign(env.ctx, { watchers: { tracked: () => [{ watcher, status: { id: "w", lastActions: [], holds }, issues: r.issue ? [{ issue: r.issue, title: "A story", runId: r.id }] : [] }], identityOf: () => undefined, kickRepo: () => {}, statuses: () => [] } });

  const flowDef = parseFlow(JSON.stringify({ name: r.flow, workspace: "empty", steps: r.steps.map((x) => ({ id: x.id, type: "shell", run: STEPS[s.id]?.[x.id] ?? "true" })) }));
  const runDir = join(env.runsDir, r.id);
  const history = r.steps.map((x, i) => ({ id: x.id, type: "shell", visit: 1, ok: x.ok, ...(x.error ? { error: x.error } : {}), output: "", logFile: join(runDir, "logs", `${i}.log`), startedAt: "2026-03-01T09:00:00.000Z", durationMs: 5, costUsd: 0 }));
  const run = plantRun(env, r.id, { status: r.status, flowDef, next: r.steps.at(-1)!.id, extra: { flow: r.flow, vars: { github_repo: r.repo, ...(r.issue ? { issue: String(r.issue) } : {}) }, history: history as unknown as RunSummary["history"], branch: "work" } });
  r.steps.forEach((x, i) => writeFileSync(join(runDir, "logs", `${i}.log`), `${x.log}\n`));
  if (r.testLog) writeFileSync(join(runDir, "tests.log"), `${r.testLog}\n`);

  const dir = join(runDir, "workspace");
  const { files, conflict } = s.replay!.workspace;
  git(dir, "init", "-q", "-b", "work");
  for (const [path, text] of Object.entries(files)) put(dir, path, text);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "start");
  if (conflict) {
    git(dir, "checkout", "-qb", "develop");
    put(dir, conflict.path, conflict.theirs);
    git(dir, "commit", "-qam", "theirs");
    git(dir, "checkout", "-q", "work");
    put(dir, conflict.path, conflict.ours);
    git(dir, "commit", "-qam", "ours");
    expect(() => git(dir, "merge", "develop")).toThrow();
  }
  return run;
}

/** GitHub's status page, as it read during the outage. */
const statusPage = async () => new Response(JSON.stringify({ status: { indicator: "major", description: "Partial System Outage" }, components: [], incidents: [{ name: "Incident with Pull Requests", status: "investigating", impact: "major" }] }));

/** Makes the look-ups of the scenario and checks that they show the facts the cause rests on. */
async function look(s: HelpScenario): Promise<Source[]> {
  const tools = helpTools(env.ctx, { fetch: statusPage });
  const sources: Source[] = [];
  for (const call of s.replay!.looks) sources.push(...(await tools({ id: users.admin.id, role: "admin" }, call)).sources);
  const text = sources.map((x) => x.excerpt).join("\n");
  for (const fact of s.replay!.finds) expect(text, s.id).toContain(fact);
  return sources;
}

/** The answer of the scenario, resting on what the look-ups really found, through the contract, into a conversation. */
function answered(s: HelpScenario, sources: Source[]) {
  const ready = prepareTurn({ owner: users.admin.id, role: "admin", question: s.question, history: [] }, sources, { patterns: [] });
  const raw = jsonOf(JSON.stringify(s.answer)) as { evidence: string[]; actions: { id: string; source: string }[] };
  const boundTo = (kind: string) => ready.offered.find((e) => [ready.targets[e.id] ?? []].flat().some((a) => a.kind === kind))?.id;
  for (const a of raw.actions) a.source = boundTo(ACTIONS.find((d) => d.id === a.id)?.about ?? "run") ?? "none";
  raw.evidence = [...new Set([...raw.actions.map((a) => a.source), ...ready.offered.map((e) => e.id)])].filter((id) => id !== "none");
  const reply: Reply = checkReply(raw, { role: "admin", offered: ready.offered, uncertain: ready.uncertain, targets: ready.targets })!.reply;
  expect(actionProblems(reply, ready, "admin"), s.id).toEqual([]);
  expect(reply.actions.map((a) => ({ id: a.id, level: levelOf(a.id), ...(a.commands ? { commands: a.commands } : {}), ...(a.step ? { step: a.step } : {}) })), s.id).toEqual(s.expect.fix);
  const turn = addQuestion(users.admin.id, { question: s.question });
  finishTurn(turn.conversation.id, { message: turn.reply.id, tries: 1 }, reply);
  return { conversation: turn.conversation.id, message: turn.reply.id, reply };
}

/** Stands in for the sandbox: git runs for real, the image tool and npm are faked. */
const runner: Runner = async (c) => {
  const words = c.args.join(" ");
  const program = c.program.split("/").at(-1)!;
  ran.push(`${program} ${words}`);
  if (program === "git") execFileSync(c.program, c.args, { cwd: c.cwd, stdio: "pipe" });
  else if (program === "magick") writeFileSync(join(c.cwd, c.args.at(-1)!), "png\n");
  else if (words === "ci") put(c.cwd, "node_modules/.bin/tsc", "");
  else if (words === "run build" && readFileSync(join(c.cwd, "package.json"), "utf8").includes("tsc")) {
    if (!existsSync(join(c.cwd, "node_modules/.bin/tsc"))) return { ok: false, output: "sh: tsc: command not found" };
    put(c.cwd, "built.txt", "built\n");
  } else if (words === "run build") put(c.cwd, "dist/bundle.js", "built\n");
  else return { ok: false, output: "not faked" };
  return { ok: true, output: "fine" };
};
const deps = (): FixDeps => ({ ...env.deps({ readBackMs: 5000 }), runner, sandbox: () => true });
type Talk = ReturnType<typeof answered>;
const prep = (t: Talk, index: number, extra: object = {}) => prepareAnyAction(env.ctx, users.admin, t.conversation, { message: t.message, index, ...extra }, deps());
const confirm = (t: Talk, index: number, token: string, extra: object = {}) => confirmAnyAction(env.ctx, users.admin, t.conversation, async () => ({ token, message: t.message, index, ...extra }), deps());
const now = (id: string) => loadRun(env.runsDir, id)!;

describe("Ask Foundry finds and fixes each fault", () => {
  beforeEach(() => {
    oldEnv = { ...process.env };
    gh = fakeGithub();
    ran = [];
  });
  afterEach(async () => {
    await env.scheduler.idle();
    env.close();
    for (const k of Object.keys(process.env)) if (!(k in oldEnv)) delete process.env[k];
    Object.assign(process.env, oldEnv);
    rmSync(gh.tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it.each(["replay-missing-images", "replay-generated-conflict", "replay-no-dependencies"])("%s: shows the commands first, runs them on approval and the run goes on", async (id) => {
    const s = scenario(id);
    const run = plant(s, 1);
    const fix = s.expect.fix![0]!;
    const talk = answered(s, await look(s));

    const first = await prep(talk, 0);
    expect(first.token).toBeUndefined();
    expect(ran).toEqual([]);
    expect(first.preview.step).toBe(fix.step);
    const checked = await prep(talk, 0, { step: fix.step, shown: first.preview.fix!.shown });
    expect(checked.preview.fix!.files!.length).toBeGreaterThan(0);
    const done = await confirm(talk, 0, checked.token!, { step: fix.step });
    expect(done.outcome.action).toBe("workspace-fix");

    await waitFor(() => now(run.runId).status === "succeeded");
    const history = now(run.runId).history.map((h) => h.id);
    expect(history.slice(run.history.length)).toEqual(["owner_fix", fix.step]);
    expect(env.audit.map((a) => a.e.detail!.split("; ").at(-1))).toContain("approved");
  });

  it("the release: the outage and the missing pull request are seen, and the run goes on at release_pr, once", async () => {
    process.env.FAKE_GH_LOOKUP_PRS = JSON.stringify({ [REPO]: [] });
    const s = scenario("replay-release-outage");
    const run = plant(s, 0);
    const talk = answered(s, await look(s));
    const p = await prep(talk, 0);
    await confirm(talk, 0, p.token!);
    expect(env.scheduler.queuedJob(run.runId)?.job).toMatchObject({ kind: "resume" });
    expect(now(run.runId).state!.next).toBe("release_pr");
    expect(gh.ghLog()).not.toContain("pr create");
    env.scheduler.cancel(run.runId);

    // had the pull request been made after all, the same look-up would show it
    process.env.FAKE_GH_LOOKUP_PRS = JSON.stringify({ [REPO]: [{ number: 12, state: "OPEN", title: "Release", headRefName: "develop", statusCheckRollup: [] }] });
    const again = await helpTools(env.ctx)({ id: users.admin.id, role: "admin" }, { tool: "issue_pulls", args: { repo: REPO, branch: "develop" } });
    expect(again.sources[0]!.excerpt).toContain("#12 · open · Release");
  });

  it("the load-sensitive test: the mark is shown, the run is retried and a story is filed", async () => {
    markLoadSensitive(home, { file: "tests/speed.test.ts", tests: [], lines: [], commit: "a".repeat(40), at: "2026-03-01T08:00:00.000Z" });
    const s = scenario("replay-load-sensitive");
    const run = plant(s, 1);
    const sources = await look(s);
    const talk = answered(s, sources);
    await confirm(talk, 0, (await prep(talk, 0)).token!);
    await waitFor(() => now(run.runId).status === "succeeded");

    const filing = await prep(talk, 1);
    expect(filing.preview.changes).toContain(REPO);
    await confirm(talk, 1, filing.token!);
    expect(gh.createdBodies()).toEqual([expect.objectContaining({ title: "Make the search speed test independent of load", labels: [] })]);

    // the marks are about the Foundry's own tests: not for a user, and not for another repository
    const call = { tool: "failing_tests", args: { id: run.runId } } as const;
    const marked = async (role: "admin" | "user") => (await helpTools(env.ctx)({ id: users.admin.id, role }, call)).sources.some((x) => x.title.includes("load-sensitive"));
    expect(await marked("admin")).toBe(true);
    expect(await marked("user")).toBe(false);
    env.setConfig({}, { self_update: { repo: "acme/foundry" } });
    expect(await marked("admin")).toBe(false);
  });

  it("the owner action: the exact one-off commit is offered, pushed on approval and the story restarts", async () => {
    const seed = join(gh.tmp, "seed");
    git(seed, "checkout", "-qb", "develop");
    put(seed, "ui/gen.js", "// generated\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "generated");
    git(seed, "push", "-q", gh.remote, "develop");
    const question = "**What you need to do:** Run it.\n\n**Q1. Remove the generated file from git**\n**Kind:** owner_action\n**Branch:** develop\n**Run:** `git rm --cached ui/gen.js`\n**Recommendation:** none\n\n<!-- claude-factory run=run-replay-6 -->";
    const comment = { body: question, author: { login: "foundry-owner" }, createdAt: "2026-01-02T00:00:00Z", viewerDidAuthor: true };
    const labels = [{ name: "factory:needs-info" }];
    gh.setBugIssues([{ number: 46, state: "open", state_reason: null, title: "A story", body: "b", labels, html_url: `https://github.com/${REPO}/issues/46`, created_at: "2026-01-01T00:00:00Z", closed_at: null }]);
    Object.assign(process.env, {
      FAKE_GH_ISSUE_VIEW: JSON.stringify({ [`${REPO}#46`]: { number: 46, title: "A story", state: "OPEN", labels, comments: [comment] } }),
      FAKE_GH_COMMENTS: JSON.stringify({ comments: [comment] }),
      FAKE_GH_COMMENTS_PLUS_LOG: "1",
      FAKE_GH_LOGIN: "foundry-owner",
    });
    const s = scenario("replay-owner-action");
    plant(s, 0);
    const talk = answered(s, await look(s));
    const before = git(gh.remote, "rev-parse", "develop");

    const p = await prep(talk, 0);
    expect(p.preview.change).toMatchObject({ repo: REPO, branch: "develop", commands: ["git rm --cached ui/gen.js"], files: ["D ui/gen.js"] });
    expect(git(gh.remote, "rev-parse", "develop")).toBe(before);
    const done = await confirm(talk, 0, p.token!);
    expect(done.outcome).toMatchObject({ action: "repo-change", result: "done" });
    expect(git(gh.remote, "diff", "--name-status", before, "develop")).toBe("D\tui/gen.js");
    expect(git(gh.remote, "rev-parse", "develop^")).toBe(before);
    expect(gh.ghLog()).toContain("--remove-label factory:needs-info");
  });
});
