import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { localRepoName } from "../src/auth/local-name.js";
import { addRepo } from "../src/auth/repos.js";
import { auditPath } from "../src/auth/audit.js";
import { ConfigSchema, type WatcherConfig } from "../src/config.js";
import type { RunSummary } from "../src/engine/state.js";
import "../src/help/store.js"; // loads before the guard: the store, the guard and the credentials import each other
import { parseFlow } from "../src/flow/load.js";
import { alonePath, reserveAlone } from "../src/help/alone.js";
import { cleanAnswer, healPrompt, healQuestion, holdsPath } from "../src/help/self-heal-answer.js";
import { actedFor, actsPath, intendAct, readActStore, type ActEntry } from "../src/help/self-heal-acts.js";
import { claimHeal, healKey, healPath, readStore } from "../src/help/self-heal.js";
import type { ToolRunner } from "../src/help/tools.js";
import { repairFile, repairsSince, resetRepairMemory } from "../src/monitor/repair-log.js";
import { repairStateFile } from "../src/monitor/repair-state.js";
import { helpResumes } from "../src/reliability/targets.js";
import { statusTargets, type StatusView } from "../src/queue/status-comment.js";
import { asAsker, stepsBefore } from "../src/server/help-actions.js";
import { actOnHeal } from "../src/server/help-self-heal-act.js";
import { SelfHeal, type SelfHealDeps } from "../src/server/help-self-heal.js";
import { LocalStore } from "../src/stories/local-store.js";
import { storeFor } from "../src/stories/store.js";
import type { ClaudeRunOptions, ClaudeRunResult } from "../src/steps/claude.js";
import { makeEnv, makeUsers, plantRun, waitFor, type Env, type Users } from "./helpers/help-actions.js";

const FLOW = parseFlow(`name: issue-gitflow
workspace: empty
steps:
  - {id: a, type: shell, run: "true"}
`);
const ON = { act_alone: true, self_heal: { enabled: true } };
const FAILED = "factory:failed";
const HINT = "Use the CSV writer we have, see https://example.invalid/docs and src/csv.ts.";

let saved: string | undefined;
let tmp: string;
let users: Users;
let env: Env;
let local: string;
let localRepoId: string;
let tracked: { issue: number; runId: string }[];

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "help-heal-act-"));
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
  localRepoId = rec.id;
  local = localRepoName(rec);
});
afterAll(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const watcher = (): WatcherConfig => {
  const base = ConfigSchema.parse({ watchers: [{ id: "w-local", github_repo: "acme/app", every: "24h" }] }).watchers[0]!;
  return { ...base, github_repo: local, flow: "issue-gitflow", label: "go", repoId: localRepoId, ownerId: users.admin.id };
};

function server(help: Record<string, unknown> = ON, top: Record<string, unknown> = { concurrency: 0 }): Env {
  const made = makeEnv(users, help, top);
  made.config.watchers = [watcher()];
  Object.assign(made.ctx, {
    opts: { repo: process.cwd() },
    watchers: { tracked: () => [{ watcher: watcher(), status: {}, issues: tracked }], identityOf: () => undefined, kickRepo: () => {} },
  });
  return made;
}

beforeEach(() => {
  tracked = [];
  env = server();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  env.close();
  const home = process.env.FACTORY_HOME!;
  for (const f of [healPath(), actsPath(), alonePath(), repairFile(), repairStateFile(), join(home, "help.json"), auditPath()]) rmSync(f, { recursive: true, force: true });
  resetRepairMemory();
});

/** A failed story run that no rule explains. */
function failed(id: string, vars: Record<string, string> = {}): RunSummary {
  return plantRun(env, id, {
    status: "failed",
    flowDef: FLOW,
    extra: { flow: "issue-gitflow", vars, finishedAt: new Date().toISOString(), history: [{ id: "a", type: "shell", visit: 1, ok: false, error: `zorp ${id} broke`, output: "" }] } as Partial<RunSummary>,
  });
}
const store = () => storeFor(local) as LocalStore;
/** A story with the given labels and its failed run. */
async function storyRun(id: string, labels: string[] = [FAILED, "go"]): Promise<number> {
  const n = (await store().create({ title: "Export a report", body: "Please.", labels })).number;
  failed(id, { github_repo: local, issue: String(n) });
  tracked = [{ issue: n, runId: id }];
  return n;
}
const labelsOf = async (n: number) => [...(await store().storyOf(n))!.labels].sort((a, b) => a.localeCompare(b));
const commentsOf = async (n: number) => (await store().comments(n)).map((c) => c.body);
const allStories = async () => (await store().listAll({ pages: 5 })).issues;
const storyCount = async () => (await allStories()).length;

const answer = (more: Record<string, unknown>) => ({ cause: "The service was away.", confirmed: true, ...more });
const NOTHING: ToolRunner = async () => ({ note: "read", sources: [] });

function healer(proposal: Record<string, unknown>, over: SelfHealDeps = {}) {
  const run = vi.fn<(o: ClaudeRunOptions) => Promise<ClaudeRunResult>>(async () => ({ ok: true, output: JSON.stringify(answer(proposal)), costUsd: 0.5 }) as ClaudeRunResult);
  return new SelfHeal(env.ctx, { flows: () => true, tools: NOTHING, run, actions: { gate: async () => ({ ok: true }), grants: env.grants }, ...over });
}

const entry = () => readStore().entries[0]!;
const act = (): ActEntry | undefined => readActStore()[0];
const audit = () => {
  try {
    return readFileSync(auditPath(), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { by: string; action: string; target?: string; detail?: string });
  } catch {
    return [];
  }
};
const repairs = () => repairsSince(0);

/** Nothing was done: one question, no job, no action and no audit line of an action. */
function expectOnlyAsked(): void {
  expect(entry()).toMatchObject({ result: "asked" });
  expect(entry().question?.block).toContain("The service was away.");
  expect(env.scheduler.queue().pending).toEqual([]);
  expect(readActStore()).toEqual([]);
  expect(audit().filter((l) => l.action === "help-action" && l.detail?.includes("started without a press"))).toEqual([]);
}

describe("acting alone", () => {
  it("resumes a failed run with the real claude runner, gate and scheduler, and records everything", async () => {
    env.close();
    env = server(ON, { concurrency: 1 });
    failed("res-1");
    vi.stubEnv("FAKE_HELP", JSON.stringify(answer({ action: "resume-run" })));
    const heal = new SelfHeal(env.ctx, { flows: () => true, claudeBin: resolve("tests/fixtures/fake-claude.mjs") });
    await heal.check();
    await waitFor(() => env.scheduler.get("res-1")!.status === "succeeded" && !env.scheduler.isActive("res-1"));

    expect(entry()).toMatchObject({ result: "nothing-found", cause: "The service was away." });
    expect(entry()).not.toHaveProperty("question");
    expect(act()).toMatchObject({ run: "res-1", name: "resume-run", result: "done", note: "It resumed the run.", logged: true });
    const lines = audit().filter((l) => l.action === "help-action" || l.action === "help-ask");
    expect(lines.map((l) => [l.by, l.action, l.target])).toEqual([["monitor", "help-action", "run res-1"], ["monitor", "help-action", "run res-1"], ["monitor", "help-ask", "run res-1"]]);
    expect(lines[0]!.detail).toContain("alone, self-heal: started without a press");
    expect(lines[2]!.detail).toContain("acted alone; resume-run done");
    expect(repairs()).toEqual([expect.objectContaining({ repair: "self-heal-action", class: "auto", where: "run res-1", result: "done" })]);
    // the resume is the Foundry's own: it does not use up the unaided-story budget (#2173)
    const done = env.scheduler.get("res-1")!;
    expect(done.resumeLog?.at(-1)?.by).toBe("rule");
    expect(done.resumesByRule).toBe(1);
    expect(done.resumesByOwner ?? 0).toBe(0);
    expect(helpResumes(done, undefined)).toEqual({ help: 0, unknown: 0 });
  });

  it("shows what it did in the status comment and keeps the fields of the record", async () => {
    const n = await storyRun("show-1");
    await healer({ action: "resume-run" }).check();
    expect(act()).toMatchObject({ name: "resume-run", result: "queued" });
    expect(env.scheduler.queuedJob("show-1")?.job).toMatchObject({ kind: "resume", healer: "rule" });
    const run = env.scheduler.get("show-1")!;
    const view = {
      id: "w", label: "go", failedLabel: FAILED, tracked: [{ issue: n, title: "t", runId: "show-1" }], holds: [], closed: [], complete: true,
      scheduler: { queue: () => env.scheduler.queue(), slimOf: () => run }, lastRunId: () => "show-1",
    } as unknown as StatusView;
    const body = statusTargets(local, [view], new Map(), false)[0]!.body;
    expect(body).toContain("The Foundry looked into the failure by itself. It resumed the run.");
    expect(body).toContain("```\nCause: The service was away.\n```");
    const file = JSON.parse(readFileSync(healPath(), "utf8")) as { entries: Record<string, unknown>[] };
    expect(Object.keys(file.entries[0]!).sort((a, b) => a.localeCompare(b))).toEqual(["at", "audited", "cause", "confirmed", "costUsd", "fingerprint", "key", "result", "run", "step"]);
  });

  it("posts a hint signed by self-healing and removes the failed label", async () => {
    const n = await storyRun("hint-1");
    await healer({ action: "retry-hint", hint: HINT }).check();
    const comments = await commentsOf(n);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain(`\`\`\`\n${HINT}\n\`\`\``);
    expect(comments[0]!.endsWith("— Self-healing, via Spaghetti Code Foundry")).toBe(true);
    expect(await labelsOf(n)).toEqual(["go"]);
    expect(act()).toMatchObject({ name: "retry-hint", result: "done" });
  });

  it("files one story with no labels from fixed fields", async () => {
    await storyRun("file-1");
    const before = await storyCount();
    await healer({ action: "file-story" }).check();
    expect(await storyCount()).toBe(before + 1);
    const number = Math.max(...(await allStories()).map((s) => s.number));
    const made = (await store().storyOf(number))!;
    expect((await store().get(number))!.title).toBe("Self-healing: issue-gitflow failed at step a");
    expect(made.labels).toEqual([]);
    expect(made.body).toContain("- Run: file-1");
    expect(made.body).toContain("Filed by self-healing of Spaghetti Code Foundry, without a press.");
    expect(act()).toMatchObject({ result: "done", note: `It filed the story ${local}#${number} about the failure.` });
  });

  it.each([
    ["a Unix path", { cause: "Cannot read /srv/customer/private.txt." }],
    ["a home path", { cause: "Cannot read ~/x." }],
    ["a Windows path", { cause: "Cannot read C:\\x." }],
    ["a configured secret", { cause: "The value FAKE-PLACEHOLDER-42 is wrong." }],
  ])("files nothing when the cause holds %s", async (_name, more) => {
    env.close();
    env = server({ ...ON, sensitive_patterns: ["FAKE-PLACEHOLDER-[0-9]+"] });
    await storyRun("file-2");
    const before = await storyCount();
    await healer({ action: "file-story", ...more }).check();
    expect(await storyCount()).toBe(before);
    expect(entry().result).toBe("asked");
    expect(readActStore()).toEqual([]);
  });

  it.each([
    ["an unknown action", { action: "push-to-main" }],
    ["a hint that is too long", { action: "retry-hint", hint: "x".repeat(1001) }],
    ["a hint with a marker", { action: "retry-hint", hint: "<!-- claude-factory -->" }],
    ["a hint with a path", { action: "retry-hint", hint: "Read /etc/hosts first." }],
    ["a change for a person", { change: { text: "git push --force origin main" } }],
    ["a repair next to a change that cannot be kept", { action: "resume-run", change: { text: "x".repeat(1001) } }],
  ])("only asks for %s", async (_name, proposal) => {
    const n = await storyRun("ask-1");
    await healer(proposal).check();
    expect(entry().result).toBe("asked");
    expectOnlyAsked();
    expect(await labelsOf(n)).toEqual([FAILED, "go"]);
    expect(await commentsOf(n)).toEqual([]);
  });

  it("asks when the limit of the run is used up, and with Hotfixes on", async () => {
    failed("limit-1");
    expect([reserveAlone(["run:limit-1"]), reserveAlone(["run:limit-1"])]).toEqual([true, true]);
    await healer({ action: "resume-run" }).check();
    expect(entry().result).toBe("asked");
    expectOnlyAsked();

    rmSync(healPath(), { force: true });
    env.close();
    env = server(ON, { concurrency: 0, hotfix_to_main: true });
    failed("hot-1");
    const heal = healer({ action: "resume-run" }, { flows: () => true });
    await heal.check();
    expect(env.scheduler.queue().pending).toEqual([]);
    expect(readActStore()).toEqual([]);
  });
});

describe("changes while it waits", () => {
  it("stops when acting alone is switched off before the action", async () => {
    failed("off-1");
    const heal = healer({}, {
      run: async () => {
        env.setConfig({ self_heal: { enabled: true } });
        return { ok: true, output: JSON.stringify(answer({ action: "resume-run" })), costUsd: 0.5 } as ClaudeRunResult;
      },
    });
    await heal.check();
    expect(env.scheduler.queue().pending, "no job was queued").toEqual([]);
    expect(readActStore(), "no intent was saved").toEqual([]);
    expect(entry().result).toBe("asked");
    expectOnlyAsked();
  });

  it.each([
    ["acting alone goes off", () => env.setConfig({ self_heal: { enabled: true } }, { concurrency: 0 })],
    ["Hotfixes go on", () => env.setConfig(ON, { concurrency: 0, hotfix_to_main: true })],
  ])("stops when %s while the confirmation waits", async (_name, change) => {
    failed("gate-1");
    const gate = async () => {
      change();
      return { ok: true as const };
    };
    await healer({ action: "resume-run" }, { actions: { gate, grants: env.grants } }).check();
    expect(env.scheduler.queue().pending).toEqual([]);
    expect(entry().result).toBe("asked");
    expect(readActStore()).toEqual([]);
    expect(audit().some((l) => l.detail?.includes("refused: not-allowed"))).toBe(true);
  });

  it("posts nothing when switched off while the comments are read", async () => {
    const n = await storyRun("read-1");
    const real = LocalStore.prototype.comments;
    vi.spyOn(LocalStore.prototype, "comments").mockImplementationOnce(async function (this: LocalStore, ...args) {
      env.config.help.act_alone = false;
      return real.apply(this, args);
    });
    await healer({ action: "retry-hint", hint: HINT }).check();
    expect(await commentsOf(n)).toEqual([]);
    expect(await labelsOf(n)).toEqual([FAILED, "go"]);
    expect(entry().result).toBe("asked");
  });
});

describe("partial and unknown results", () => {
  it("records partly when the comment is saved and the label stays", async () => {
    const n = await storyRun("part-1");
    vi.spyOn(LocalStore.prototype, "setLabels").mockRejectedValue(new Error("disk full"));
    await healer({ action: "retry-hint", hint: HINT }).check();
    expect(await commentsOf(n)).toHaveLength(1);
    expect(act()).toMatchObject({ result: "partly" });
    expect(act()!.note).toContain("It tried to retry the story with a hint.");
    expect(act()!.note).toMatch(/^It tried to retry the story with a hint\. \S/);
    expect(act()!.note).not.toMatch(/\.[A-Z]/);
    expect(act()!.note).not.toContain("Nothing was changed");
    expect(repairs()).toEqual([expect.objectContaining({ result: "failed" })]);
  });

  it("records unconfirmed with the number when the new story cannot be read back", async () => {
    await storyRun("part-2");
    vi.spyOn(LocalStore.prototype, "get").mockRejectedValue(new Error("no"));
    await healer({ action: "file-story" }).check();
    expect(act()).toMatchObject({ result: "unconfirmed" });
    expect(act()!.note).toMatch(/new story .*#\d+ was created/);
    expect(act()!.note).not.toContain("Nothing was changed");
  });

  it("records an action a stop cut off as unconfirmed and does not repeat it", async () => {
    failed("cut-1");
    claimHeal({ run: "cut-1", step: "a", fingerprint: "f" }, { perRunUsd: 2, perDayUsd: 10 }, new Date());
    const repair = { what: "self-healing: resume the run", where: "run cut-1", subject: "run:cut-1" };
    intendAct({ key: healKey("cut-1", "a"), run: "cut-1", name: "resume-run", at: new Date().toISOString(), cause: "c", confirmed: true, result: "started", note: "", repair, logged: false }, new Date());
    const heal = healer({ action: "resume-run" });
    await heal.check();
    await heal.check();
    expect(act()).toMatchObject({ result: "unconfirmed", logged: true });
    expect(env.scheduler.queue().pending).toEqual([]);
    expect(repairs()).toHaveLength(1);
  });

  it("writes a repair line that could not be written later, once", async () => {
    failed("log-1");
    writeFileSync(repairFile(), "");
    chmodSync(repairFile(), 0o400);
    const heal = healer({ action: "resume-run" });
    await heal.check();
    expect(act()).toMatchObject({ result: "queued", logged: false });
    chmodSync(repairFile(), 0o600);
    await heal.check();
    await heal.check();
    expect(act()?.logged).toBe(true);
    expect(repairs()).toHaveLength(1);
  });

  it("does nothing when the intent cannot be saved", async () => {
    failed("intent-1");
    writeFileSync(actsPath(), "{broken");
    await healer({ action: "resume-run" }).check();
    expect(entry().result).toBe("asked");
    expect(env.scheduler.queue().pending).toEqual([]);
  });
});

describe("what the status comment shows", () => {
  const acted = (over: Partial<ActEntry> = {}): ActEntry => ({
    key: "r1|a", run: "r1", name: "resume-run", at: "2026-03-01T10:00:00.000Z", cause: "The service was away.", confirmed: true,
    result: "done", note: "It resumed the run.", repair: { what: "w", where: "run r1", subject: "run:r1" }, logged: true, ...over,
  });
  const run = (finishedAt?: string) => ({ runId: "r1", vars: {}, finishedAt }) as unknown as RunSummary;

  it("shows the action while the run has not ended since, and leaves a later failure to its own question", () => {
    expect(actedFor([acted()], run("2026-03-01T09:30:00.000Z"))?.lead).toContain("It resumed the run.");
    expect(actedFor([acted()], run(undefined))?.block).toContain("Cause: The service was away.");
    // resumed, then failed at another step: the old action no longer hides the newer investigation
    expect(actedFor([acted()], run("2026-03-01T10:30:00.000Z"))).toBeUndefined();
  });
});

const FLOW3 = parseFlow(`name: issue-gitflow
workspace: empty
steps:
  - {id: a, type: shell, run: "true"}
  - {id: b, type: shell, run: "true"}
  - {id: c, type: shell, run: "true"}
`);
const visit = (id: string, ok: boolean, n = 1) => ({ id, type: "shell", visit: n, ok, ...(ok ? {} : { error: "zorp broke" }), output: "" });
const SEQ = [visit("a", true), visit("b", true), visit("c", false)];
/** A failed run of three steps; `extra` replaces parts of it. */
function failedAt(id: string, history: unknown[] = SEQ, extra: Partial<RunSummary> = {}, status: RunSummary["status"] = "failed"): RunSummary {
  return plantRun(env, id, { status, flowDef: FLOW3, extra: { flow: "issue-gitflow", vars: {}, finishedAt: new Date().toISOString(), history, ...extra } as Partial<RunSummary> });
}

describe("resuming from an earlier step", () => {
  it("queues a resume from the step and names it in every record", async () => {
    const n = await storyRun("step-1");
    failedAt("step-1", SEQ, { vars: { github_repo: local, issue: String(n) } });
    await healer({ action: "resume-from-step", step: "a" }).check();
    expect(env.scheduler.queue().pending).toHaveLength(1);
    expect(env.scheduler.queuedJob("step-1")?.job).toMatchObject({ kind: "resume", from: "a" });
    expect(act()).toMatchObject({ name: "resume-from-step", result: "queued" });
    expect(act()!.note).toContain('from step "a"');
    expect(repairs()[0]!.what).toContain('step "a"');
    const lines = audit().filter((l) => l.action === "help-action");
    expect(lines[0]!.detail).toContain("alone, self-heal: started without a press");
    expect(lines[0]!.detail).toContain("step a");
  });

  it("resumes a failure a rule explains from the step, and refuses it when a person-only rule stopped the run", async () => {
    const n = await storyRun("step-rule");
    const fail = (error: string, n2 = 1) => ({ ...visit("c", false, n2), error });
    const history = [visit("a", true), visit("b", true), fail("exit code 1"), fail("exit code 1", 2)];
    const run = failedAt("step-rule", history, { vars: { github_repo: local, issue: String(n) } });
    const attempt = { run, key: healKey(run.runId, "c", "rule"), step: "c", kind: "rule" as const, answer: { cause: "x", confirmed: true, action: "resume-from-step" as const, step: "a" }, account: asAsker(users.admin) };
    const deps = { flows: () => true, actions: { gate: async () => ({ ok: true as const }), grants: env.grants } };
    const stopped = failedAt("step-rule-stop", history, { vars: { github_repo: local, issue: String(n) }, reason: "run budget of $5 reached" });
    const refused = await actOnHeal(env.ctx, { ...attempt, run: stopped, key: healKey(stopped.runId, "c", "rule") }, deps);
    expect(refused?.result).toBe("refused");
    expect(env.scheduler.queue().pending).toEqual([]);
    const got = await actOnHeal(env.ctx, attempt, deps);
    expect(got?.result).not.toBe("refused");
    expect(env.scheduler.queuedJob("step-rule")?.job).toMatchObject({ kind: "resume", from: "a" });
  });

  it.each([
    ["a step the run does not have", { action: "resume-from-step", step: "zzz" }, SEQ],
    ["the failed step itself", { action: "resume-from-step", step: "c" }, SEQ],
    ["no step", { action: "resume-from-step" }, SEQ],
    ["a step after the failed one", { action: "resume-from-step", step: "c" }, [visit("a", true), visit("b", true), visit("c", true), visit("b", false, 2)]],
  ])("only asks for %s", async (_name, proposal, history) => {
    failedAt("step-2", history);
    await healer(proposal).check();
    expect(entry().result, "asked").toBe("asked");
    expect(env.scheduler.queue().pending, "no job").toEqual([]);
    expect(readActStore(), "no intent").toEqual([]);
    expectOnlyAsked();
  });

  it("drops the action when the run fails at another step while the model works", async () => {
    failedAt("step-3");
    const heal = healer({}, {
      run: async () => {
        failedAt("step-3", [visit("a", true), visit("b", false)]);
        return { ok: true, output: JSON.stringify(answer({ action: "resume-from-step", step: "a" })), costUsd: 0.5 } as ClaudeRunResult;
      },
    });
    await heal.check();
    expect(entry().result, "asked").toBe("asked");
    expect(env.scheduler.queue().pending, "no job").toEqual([]);
    expect(readActStore(), "no intent").toEqual([]);
    expectOnlyAsked();
  });

  it("does nothing for a waiting run, a refinement run or with Hotfixes on", async () => {
    const cases: [string, Partial<RunSummary>, Record<string, unknown>][] = [
      ["waiting", { waiting: { stepId: "b" } } as Partial<RunSummary>, { concurrency: 0 }],
      ["refinement", { source: "refinement x" } as Partial<RunSummary>, { concurrency: 0 }],
      ["hotfix", {}, { concurrency: 0, hotfix_to_main: true }],
    ];
    for (const [name, extra, top] of cases) {
      env.close();
      env = server(ON, top);
      const run = failedAt(`never-${name}`, SEQ, extra, name === "waiting" ? "waiting" : "failed");
      const key = healKey(run.runId, "c");
      const got = await actOnHeal(env.ctx, { run, key, answer: { cause: "x", confirmed: true, action: "resume-from-step", step: "a" }, account: asAsker(users.admin) }, { flows: () => true, actions: { gate: async () => ({ ok: true }), grants: env.grants } });
      expect(got?.result, name).toBe("refused");
      expect(env.scheduler.queue().pending, name).toEqual([]);
      expect(readActStore(), name).toEqual([]);
    }
  });

  it("stops when acting alone goes off while the checks run", async () => {
    failedAt("step-4");
    const gate = async () => {
      env.setConfig({ self_heal: { enabled: true } }, { concurrency: 0 });
      return { ok: true as const };
    };
    await healer({ action: "resume-from-step", step: "a" }, { actions: { gate, grants: env.grants } }).check();
    expect(env.scheduler.queue().pending).toEqual([]);
    expect(readActStore()).toEqual([]);
    expect(entry().result).toBe("asked");
    expect(audit().some((l) => l.detail?.includes("refused: not-allowed"))).toBe(true);
  });

  it("keeps the step in the note after a restart and does not repeat the action", async () => {
    failedAt("step-5");
    claimHeal({ run: "step-5", step: "c", fingerprint: "f" }, { perRunUsd: 2, perDayUsd: 10 }, new Date());
    const repair = { what: 'self-healing: resume the run from step "a"', where: "run step-5", subject: "run:step-5" };
    intendAct({ key: healKey("step-5", "c"), run: "step-5", name: "resume-from-step", at: new Date().toISOString(), cause: "c", confirmed: true, result: "started", note: 'It started to resume the run from step "a".', repair, logged: false }, new Date());
    await healer({ action: "resume-from-step", step: "a" }).check();
    expect(act()).toMatchObject({ result: "unconfirmed" });
    expect(act()!.note).toContain('step "a"');
    expect(act()!.note).toContain("could not confirm");
    expect(env.scheduler.queue().pending).toEqual([]);
  });

  it("shows the step in the status comment", () => {
    const note = actedFor([{ key: "r1|c", run: "r1", name: "resume-from-step", at: "2026-03-01T10:00:00.000Z", cause: "c", confirmed: true, result: "done", note: 'It resumed the run from step "a".', repair: { what: "w", where: "run r1", subject: "run:r1" }, logged: true }], { runId: "r1", vars: {}, finishedAt: undefined } as unknown as RunSummary);
    expect(note?.lead).toContain('It resumed the run from step "a".');
  });
});

describe("the answer", () => {
  const clean = (more: Record<string, unknown>) => cleanAnswer(answer(more), {}, (t) => t)!;

  it("keeps a step only from the list and lists the steps in the prompt", () => {
    const one = (more: Record<string, unknown>, steps: string[] = ["a", "b"]) => cleanAnswer(answer({ action: "resume-from-step", ...more }), {}, (t) => t, steps)!;
    expect(one({ step: "a" })).toMatchObject({ action: "resume-from-step", step: "a" });
    expect(healQuestion("c", one({ step: "a" }))?.lead).toContain('to resume the run from step "a"');
    for (const bad of [one({ step: "c" }), one({}), one({ step: 3 }), one({ step: "a" }, [])]) expect(bad.rejected).toBe(true);
    const prompt = (acts: boolean, steps: string[]) => healPrompt({ run: "r" }, { offered: [], excerpts: [] }, { list: 1, log: [] }, acts, steps);
    expect(prompt(true, ["a", "b"])).toContain('"resume-from-step"');
    expect(prompt(true, ["a", "b"])).toContain('"steps":["a","b"]');
    expect(prompt(false, ["a"])).not.toContain("resume-from-step");
    expect(prompt(true, [])).not.toContain("resume-from-step");
  });

  it("finds the steps before the failed one", () => {
    expect(stepsBefore(failedAt("sb-1"), "c")).toEqual(["a", "b"]);
    expect(stepsBefore(failedAt("sb-2", [...SEQ, visit("b", false, 2)]), "b")).toEqual(["a"]);
    expect(stepsBefore(failedAt("sb-3"), "nope")).toEqual([]);
  });

  it("finds machine paths and leaves addresses and relative paths", () => {
    for (const text of ["/srv/a", "see `/etc/x`", "~/x", "~bob/x", "C:\\x", "d:/x", "\\\\host\\share", "$HOME/x", "${TMP}/x", "%APPDATA%", "file:///x", "/defaults"]) expect(holdsPath(text), text).toBe(true);
    for (const text of ["https://example.invalid/a/b", "src/csv.ts", "./a/b", "and / or", "(folder)/src/x", "Dockerfile: ok"]) expect(holdsPath(text), text).toBe(false);
  });

  it("asks in fixed words about a proposal and never repeats a rejected one", () => {
    expect(clean({ action: "resume-run" })).toMatchObject({ action: "resume-run" });
    expect(healQuestion("a", clean({ action: "resume-run" }))?.lead).toContain("proposes to resume the run");
    const rejected = clean({ action: "delete-everything" });
    expect(rejected.rejected).toBe(true);
    expect(JSON.stringify(healQuestion("a", rejected))).not.toContain("delete-everything");
    expect(clean({ action: "" })).not.toHaveProperty("rejected");
  });

  it("offers the repairs to the model only when it may act", () => {
    const prompt = (acts: boolean) => healPrompt({ run: "r" }, { offered: [], excerpts: [] }, { list: 1, log: [] }, acts);
    expect(prompt(true)).toContain('"retry-hint"');
    expect(prompt(false)).not.toContain('"retry-hint"');
  });
});
