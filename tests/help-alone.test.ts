import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { localRepoName } from "../src/auth/local-name.js";
import { addRepo } from "../src/auth/repos.js";
import { ConfigSchema } from "../src/config.js";
import type { LocalStore } from "../src/stories/local-store.js";
import { storeFor } from "../src/stories/store.js";
import { parseFlow } from "../src/flow/load.js";
import { ALONE_PER_TARGET, asksFor, ownWords, reserveAlone } from "../src/help/alone.js";
import { ACTIONS } from "../src/help/contract.js";
import { ALONE_PREFIX, addQuestion, finishTurn, getConversation } from "../src/help/store.js";
import { HelpTurns, turnPrompt } from "../src/help/turn.js";
import { isRepairClass } from "../src/monitor/repairs.js";
import { repairsSince } from "../src/monitor/repair-log.js";
import { findRule, neverGranted } from "../src/server/permissions.js";
import { actAlone, pointsAt, runMayGoAlone, watchersRunStoryFlows, type AloneDeps } from "../src/server/help-alone.js";
import { makeEnv, makeUsers, plantRun, type Env, type Users } from "./helpers/help-actions.js";

let saved: string | undefined;
let home: string;
let users: Users;
let env: Env;

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "help-alone-home-"));
  process.env.FACTORY_HOME = home;
  users = await makeUsers();
});
afterAll(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});
// nothing starts: every resume waits in the queue
beforeEach(() => {
  env = makeEnv(users, { act_alone: true }, { concurrency: 0 });
});
afterEach(() => {
  for (const p of env.scheduler.queue().pending) env.scheduler.cancel(p.runId);
  env.close();
});

let n = 0;
type Action = "resume-run" | "cancel-run" | "watch-run" | "resume-from-step";

/** A failed run of `owner`, and a finished answer to `question`, asked on `page`, that proposes `actions` for it. */
function setup(o: { actions?: Action[]; question?: string; owner?: string; page?: string; run?: Parameters<typeof plantRun>[2]["extra"]; status?: "failed" | "stopped" | "cancelled"; runId?: string } = {}) {
  const runId = o.runId ?? `alone-${++n}`;
  const owner = o.owner ?? env.ann.id;
  if (!o.runId) plantRun(env, runId, { owner, status: o.status ?? "failed", extra: o.run });
  const page = o.page ?? `#/runs/${runId}`;
  const turn = addQuestion(owner, { question: o.question ?? "Please resume it.", context: { page } });
  finishTurn(turn.conversation.id, { message: turn.reply.id, tries: 1 }, {
    type: "troubleshooting",
    summary: "The run failed.",
    explanation: "",
    certainty: "likely",
    evidence: [{ id: "run-source", kind: "state", title: "Run", ref: runId, observedAt: new Date().toISOString() }],
    recommendations: [],
    links: [],
    drafts: [],
    actions: (o.actions ?? ["resume-run"]).map((id) => ({ id, title: id, impact: "x", source: "run-source", about: { kind: "run" as const, id: runId } })),
  });
  return { runId, conversation: turn.conversation.id, message: turn.reply.id };
}
const deps = (over: Partial<AloneDeps> = {}): AloneDeps => ({ ...env.deps({ readBackMs: 20 }), flows: () => true, ...over });
const alone = (s: { conversation: string; message: string }, who = env.ann, d: AloneDeps = deps()) =>
  actAlone(env.ctx, { asker: { id: who.id, role: who.role === "admin" ? "admin" : "user" }, conversation: s.conversation, message: s.message }, d);
const reply = (s: { conversation: string }, who = env.ann) => getConversation(who.id, s.conversation).messages[1]!;
const queued = (runId: string) => env.scheduler.isQueued(runId);

/** Nothing happened: no job, no result, no audit line. */
function untouched(s: { runId: string; conversation: string }, who = env.ann) {
  expect(queued(s.runId)).toBe(false);
  expect(reply(s, who).outcomes).toBeUndefined();
  expect(env.audit).toEqual([]);
}

describe("acting alone", () => {
  it("is off by default, and needs actions on too", async () => {
    expect(ConfigSchema.parse({}).help.act_alone).toBe(false);
    for (const help of [{}, { act_alone: true, actions: false }, { act_alone: true, paused: true }, { act_alone: true, enabled: false }]) {
      env.setConfig(help, { concurrency: 0 });
      const s = setup();
      await alone(s);
      untouched(s);
    }
  });

  it("resumes the failed run the person asked about, says so, and audits it", async () => {
    const s = setup();
    await alone(s);
    expect(queued(s.runId)).toBe(true);
    const m = reply(s);
    expect(m.outcomes).toHaveLength(1);
    expect(m.outcomes![0]).toMatchObject({ action: "resume-run", result: "queued" });
    expect(m.outcomes![0]!.words.startsWith(ALONE_PREFIX)).toBe(true);
    expect(m.text).toContain(ALONE_PREFIX.trim());
    expect(env.audit.map((a) => [a.by, a.e.detail])).toEqual([
      [env.ann.id, `resume-run; run ${s.runId}; alone: started without a press`],
      [env.ann.id, `resume-run; run ${s.runId}; queued; alone`],
    ]);
    expect(repairsSince(0).filter((r) => r.where === `run ${s.runId}`)).toMatchObject([{ repair: "ask-foundry-action", class: "auto", result: "done" }]);
  });

  it("does one action per question", async () => {
    const s = setup({ actions: ["resume-run", "watch-run"], question: "Resume it and watch it" });
    await alone(s);
    await alone(s);
    expect(reply(s).outcomes!.map((o) => o.action)).toEqual(["resume-run"]);
  });

  it("stops after two times for one run, also after a restart", async () => {
    const first = setup();
    for (let i = 0; i <= ALONE_PER_TARGET; i++) {
      const s = i === 0 ? first : setup({ runId: first.runId });
      await alone(s);
      expect(queued(first.runId)).toBe(i < ALONE_PER_TARGET);
      env.scheduler.cancel(first.runId);
    }
  });

  it("watches a run without counting against it", async () => {
    const s = setup({ actions: ["watch-run"], question: "Watch it" });
    plantRun(env, s.runId, { owner: env.ann.id, status: "waiting" as "failed" });
    await alone(s);
    expect(reply(s).outcomes!.map((o) => o.action)).toEqual(["watch-run"]);
  });

  // with the second question the words are a good order, so only the action itself can stop it
  it.each(["cancel-run", "resume-from-step"] as const)("never does %s", async (action) => {
    for (const question of ["Cancel it. Resume it. Fix it.", "Resume it"]) {
      const s = setup({ actions: [action], question, owner: env.admin.id });
      await alone(s, env.admin);
      untouched(s, env.admin);
    }
  });

  it("does nothing when asked to cancel, resume and fix at once", async () => {
    const s = setup({ question: "Cancel it. Resume it. Fix it." });
    await alone(s);
    untouched(s);
  });

  it("does nothing when it is switched off while it checks", async () => {
    const s = setup();
    await alone(s, env.ann, deps({ flows: () => (env.setConfig({ act_alone: false }, { concurrency: 0 }), true) }));
    untouched(s);
  });

  it("is only for the asker's own run, an administrator too", async () => {
    for (const who of [env.bob, env.admin]) {
      const theirs = setup();
      const s = setup({ runId: theirs.runId, owner: who.id });
      await alone(s, who);
      untouched(s, who);
    }
  });

  // what a model was talked into by a log or an issue text: the server does not follow it
  it.each([
    ["only a question was asked", { question: "Why did it fail?" }],
    ["the person said not to", { question: "Do not resume it, just explain." }],
    ["the person asks how", { question: "How do I resume it?" }],
    ["another page, and the run is not named", { page: "#/runs/some-other-run" }],
    ["the question of a watch", { question: "Watch it: the run x failed. Why did it fail, and what can I do?" }],
    ["the run was cancelled by a person", { status: "cancelled" as const }],
    ["the run stopped to wait", { status: "stopped" as const }],
    ["content waits for approval", { run: { heldContent: { step: "a", sha256: ["x"] } } }],
    ["a rule refused the run", { run: { refused: { step: "a" } as never } }],
  ])("keeps the button when %s", async (_name, o) => {
    const s = setup(o);
    await alone(s);
    untouched(s);
  });

  it("keeps the button with Hotfixes on, and for a flow that is not a built-in story flow", async () => {
    env.setConfig({ act_alone: true }, { concurrency: 0, hotfix_to_main: true });
    const hot = setup();
    await alone(hot);
    untouched(hot);
    env.setConfig({ act_alone: true }, { concurrency: 0 });
    const own = setup();
    await alone(own, env.ann, { ...env.deps(), readBackMs: 20 });
    untouched(own);
  });

  it("does nothing when it is switched off while the confirmation waits", async () => {
    const s = setup();
    // the gate is the confirmation's wait: the start is on record by then
    const gate: AloneDeps["gate"] = async () => (env.setConfig({ act_alone: false }, { concurrency: 0 }), { ok: true });
    await alone(s, env.ann, deps({ gate }));
    expect(env.audit[0]!.e.detail).toContain("started without a press");
    expect(env.audit.at(-1)!.e.result).toBe("failed");
    expect(queued(s.runId)).toBe(false);
    expect(reply(s).outcomes).toBeUndefined();
  });

  it("does nothing when the record cannot be written", async () => {
    const s = setup();
    await alone(s, env.ann, deps({ audit: () => { throw new Error("full"); } }));
    expect(queued(s.runId)).toBe(false);
    expect(reply(s).outcomes).toBeUndefined();
  });

  it("does nothing when the gate refuses, and does not say it did", async () => {
    const s = setup();
    await alone(s, env.ann, deps({ gate: async () => ({ ok: false, reason: "issue_closed", message: "closed" }) }));
    expect(queued(s.runId)).toBe(false);
    expect(reply(s).outcomes).toBeUndefined();
    expect(env.audit.at(-1)!.e).toMatchObject({ result: "failed", detail: `resume-run; run ${s.runId}; refused: gate; alone` });
  });
});

describe("restarting a failed story alone", () => {
  const FAILED = "factory:failed";
  const INFO = "factory:needs-info";
  let tmp: string;
  let local: string;
  let repoId: string;

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "help-alone-repo-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: tmp, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "T");
    git("config", "user.email", "t@example.invalid");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(tmp, "README.md"), "hello\n");
    git("add", ".");
    git("commit", "-qm", "init");
    const rec = addRepo(users.ann.id, { url: tmp, method: "local" });
    repoId = rec.id;
    local = localRepoName(rec);
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const store = () => storeFor(local) as LocalStore;

  /** A story with `labels` whose newest run is `runStatus`, and an answer that proposes to restart it. */
  async function story(labels: string[], o: { runOwner?: string; asker?: typeof users.ann; runStatus?: "failed" | "cancelled" } = {}) {
    const asker = o.asker ?? env.ann;
    const issue = (await store().create({ title: "Export a report", body: "Please.", labels })).number;
    const runId = `alone-story-${++n}`;
    plantRun(env, runId, { owner: o.runOwner ?? env.ann.id, status: o.runStatus ?? "failed", extra: { vars: { github_repo: local, issue: String(issue) } } });
    const cfg = ConfigSchema.parse({ watchers: [{ id: "w", github_repo: "acme/app", every: "24h" }] }).watchers[0]!;
    env.config.watchers = [{ ...cfg, github_repo: local, label: "go", repoId, ownerId: env.ann.id }];
    Object.assign(env.ctx, { opts: { repo: tmp }, watchers: { tracked: () => [{ watcher: env.config.watchers[0], issues: [{ issue, runId }] }], identityOf: () => undefined, kickRepo: () => {} } });
    const turn = addQuestion(asker.id, { question: `Restart #${issue}` });
    finishTurn(turn.conversation.id, { message: turn.reply.id, tries: 1 }, {
      type: "troubleshooting",
      summary: "The story failed.",
      explanation: "",
      certainty: "likely",
      evidence: [],
      recommendations: [],
      links: [],
      drafts: [],
      actions: ["go-story", "restart-story"].map((id) => ({ id, title: id, impact: "x", source: "s", about: { kind: "story" as const, repo: local, issue } })),
    });
    return { issue, asker, conversation: turn.conversation.id, message: turn.reply.id };
  }
  const labels = async (issue: number) => [...(await store().storyOf(issue))!.labels].sort();

  it("removes the failed label and keeps the go label", async () => {
    const s = await story([FAILED, "go"]);
    await alone(s, s.asker);
    expect(await labels(s.issue)).toEqual(["go"]);
    expect(reply(s).outcomes).toMatchObject([{ action: "restart-story", result: "done" }]);
    expect(reply(s).outcomes![0]!.words.startsWith(ALONE_PREFIX)).toBe(true);
    expect(env.audit.at(-1)!.e.detail).toBe(`restart-story; story ${local}#${s.issue}; done; alone`);
  });

  it.each([
    ["waits for an answer", [FAILED, INFO, "go"], {}],
    ["was never given the go", [FAILED], {}],
    ["had its run cancelled", [FAILED, "go"], { runStatus: "cancelled" as const }],
  ])("keeps the button for a story that %s", async (_name, has, o) => {
    const s = await story(has, o);
    await alone(s, s.asker);
    expect(await labels(s.issue)).toEqual([...has].sort());
    expect(reply(s).outcomes).toBeUndefined();
  });

  // a restart is a new run of what the watcher loads now, not of the flow that failed
  it("keeps the button when the repository now overrides the built-in flow", async () => {
    const dir = join(tmp, ".claude-factory", "flows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "issue-gitflow.yaml"), 'name: issue-gitflow\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "true"}\n');
    try {
      const s = await story([FAILED, "go"]);
      await alone(s, s.asker);
      expect(await labels(s.issue)).toEqual([FAILED, "go"].sort());
      expect(reply(s).outcomes).toBeUndefined();
    } finally {
      rmSync(join(tmp, ".claude-factory"), { recursive: true, force: true });
    }
  });

  it("restarts only when every story watcher of the repository runs an unchanged built-in story flow", () => {
    const watcher = (over: object = {}) => ConfigSchema.parse({ watchers: [{ id: "w", github_repo: "acme/app", every: "24h", ...over }] }).watchers[0]!;
    const may = (...w: ReturnType<typeof watcher>[]) => watchersRunStoryFlows(w, "Acme/App", tmp);
    expect(may(watcher())).toBe(true);
    expect(may(watcher({ flow: "release-daily" }))).toBe(false);
    expect(may(watcher({ flow: "no-such-flow" }))).toBe(false);
    expect(may(watcher(), watcher({ id: "w2", flow: "release-daily" }))).toBe(false);
    expect(may(watcher({ enabled: false }))).toBe(false);
    expect(may()).toBe(false);
  });

  it("keeps the button for an administrator on another account's story", async () => {
    const s = await story([FAILED, "go"], { asker: env.admin });
    await alone(s, env.admin);
    expect(await labels(s.issue)).toEqual([FAILED, "go"].sort());
  });
});

describe("the rules of acting alone", () => {
  it("every action has a repair class, and only these three are done alone", () => {
    expect(ACTIONS.every((a) => isRepairClass(a.repair))).toBe(true);
    expect(ACTIONS.filter((a) => a.repair === "auto").map((a) => a.id)).toEqual(["resume-run", "watch-run", "restart-story"]);
  });

  it("only an administrator can change the setting, never a service account", () => {
    for (const [method, path] of [["PUT", "config"], ["POST", "settings/reset"]] as const) {
      expect(findRule(method, path.split("/"))!.user).toBe("no");
      expect(neverGranted(path)).toBe(true);
    }
  });

  it("only an unchanged built-in story flow counts", () => {
    const run = (name: string) => ({ status: "failed", flowDef: parseFlow(`name: ${name}\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "true"}\n`) }) as never;
    expect(runMayGoAlone(run("issue-gitflow"), {})).toBe(false);
    expect(runMayGoAlone(run("release-daily"), {})).toBe(false);
  });

  it.each(["resume it", "Please retry the run.", "ok, resume it now", "continue the run", "retry run alone-1", "Resume it and watch it. Thanks"])("takes %j as a request", (q) => {
    expect(asksFor("resume-run", q)).toBe(true);
  });
  it.each([
    "why did it fail?", "should I retry it?", "don't resume it", "the resume failed", "retry failed again", "what does resume do",
    // these keep the button: a question, another word, or no run named
    "Can you fix it?", "Find out what went wrong and fix it", "fix it", "unstick it", "ok, continue", "can you resume it?",
    // a question or something else that only holds the words of an order
    "Resume it?", "Retry it or leave it?", "Fix it or cancel it?", "Explain what happens when you cancel and restart it",
    "Tell me whether I should wait and retry it", "Fix the typo in this draft", "Restart the server", "Wait, I want to look first. Resume it later",
    // quoted text is not the person's own order
    "> resume it", "> The log says: retry the run", "> error. fix it", 'The log says "tests broke, retry it" - what does that mean',
    "`retry it`", "```\nresume it\n```", "it printed 'retry the run'",
  ])("does not take %j as a request", (q) => {
    expect(asksFor("resume-run", q)).toBe(false);
  });

  it("never takes \"resume it\" as a restart of the story", () => {
    for (const q of ["resume it", "resume this"]) expect(asksFor("restart-story", q)).toBe(false);
    for (const q of ["restart it", "resume the story", "resume #12"]) expect(asksFor("restart-story", q)).toBe(true);
  });

  describe("what a question points at", () => {
    const about = { kind: "story" as const, repo: "acme/app", issue: 12 };
    const none = () => undefined;
    const watched = (...repos: string[]) => () => repos.map((r) => ({ id: `w-${r.replace("/", "-")}`, github_repo: r, repoId: `id-${r.replace("/", "-")}`, source: "issues" as const }));
    const at = (text: string, context?: object, w = watched("acme/app")) => pointsAt({ text, context: context as never }, about, none, w);

    it("takes a story named in full, or by its number when only one repository is watched", () => {
      expect(at("restart #12")).toBe(true);
      expect(at("restart acme/app#12", undefined, watched("acme/app", "other/app"))).toBe(true);
      expect(at("restart other/app#12")).toBe(false);
      expect(at("restart #123")).toBe(false);
      expect(at("restart #12", undefined, watched("acme/app", "other/app"))).toBe(false);
      expect(at("restart #12", undefined, watched())).toBe(false);
    });

    it("ties a bare number to the repository of the page", () => {
      const two = watched("acme/app", "other/app");
      expect(at("restart #12", { page: "#/repos", kind: "repository", id: "id-acme-app" }, two)).toBe(true);
      expect(at("restart #12", { page: "#/repos", kind: "repository", id: "id-other-app" }, two)).toBe(false);
      expect(at("restart #12", { page: "#/board", kind: "issue", id: "other/app#3" }, two)).toBe(false);
    });

    // the web page sends only the address
    it("reads the repository from the address, also when only one repository is watched", () => {
      for (const page of ["#/repos/id-acme-app", "#/board/id-acme-app", "#/watchers/w-acme-app", "#/runs", "#/board"]) expect(at("restart #12", { page }), page).toBe(true);
      for (const page of ["#/repos/id-other-app", "#/board/id-other-app", "#/watchers/w-other-app", "#/epics/7"]) expect(at("restart #12", { page }), page).toBe(false);
      const run = () => ({ vars: { github_repo: "other/app", issue: "12" } }) as never;
      expect(pointsAt({ text: "restart #12", context: { page: "#/runs/r1/changes" } as never }, about, run, watched("acme/app"))).toBe(false);
    });

    it("keeps the button when \"it\" may mean the page and another run is named", () => {
      const on = (text: string, page: string) => pointsAt({ text, context: { page } as never }, { kind: "run", id: "alone-2" }, none);
      expect(on("resume it and watch alone-2", "#/runs/alone-1")).toBe(false);
      expect(on("resume that run alone-2", "#/runs/alone-1")).toBe(true);
      expect(on("resume alone-2 and watch it", "#/runs/alone-2")).toBe(true);
    });

    it("uses the page only when the words name nothing", () => {
      const page = { page: "#/board", kind: "issue", id: "acme/app#12" };
      expect(at("restart it", page)).toBe(true);
      expect(at("restart #99", page)).toBe(false);
      expect(at("restart run alone-99", page)).toBe(false);
      const run = () => ({ vars: { github_repo: "acme/app", issue: "12" } }) as never;
      expect(pointsAt({ text: "restart it", context: { page: "#/runs/r1" } as never }, about, run)).toBe(true);
    });

    it("never resumes the run of the page when another run or a story is named", () => {
      const run = { kind: "run" as const, id: "alone-1" };
      const on = (text: string) => pointsAt({ text, context: { page: "#/runs/alone-1" } as never }, run, none);
      expect(on("resume it")).toBe(true);
      expect(on("resume run alone-1")).toBe(true);
      expect(on("resume run alone-2")).toBe(false);
      expect(on("restart #12")).toBe(false);
    });
  });

  it("counts a run and its story together, or neither", () => {
    expect(reserveAlone(["story:a#1", "run:one"])).toBe(true);
    expect(reserveAlone(["story:a#1", "run:two"])).toBe(true);
    expect(reserveAlone(["story:a#1", "run:three"])).toBe(false);
    expect(reserveAlone(["run:three"])).toBe(true);
  });

  it("a turn acts only after its answer is stored, only when it is on, and says it may still act", async () => {
    for (const on of [false, true]) {
      const seen: unknown[] = [];
      let conversation = "";
      const turns: HelpTurns = new HelpTurns({
        config: () => ConfigSchema.parse({ help: { enabled: true, actions: true, act_alone: on, investigate: { enabled: false } } }),
        run: async () => ({ ok: true, output: JSON.stringify({ type: "product-help", summary: "Yes." }) }) as never,
        after: async (done) => void seen.push([done.message === getConversation(env.ann.id, done.conversation).messages[1]!.id, getConversation(env.ann.id, done.conversation).messages[1]!.status, turns.acting(done.conversation)]),
      });
      conversation = turns.ask({ id: env.ann.id, role: "user" }, { question: "Resume it" }).conversation.id;
      await turns.idle();
      expect(seen).toEqual(on ? [[true, "done", true]] : []);
      expect(turns.acting(conversation)).toBe(false);
    }
  });

  it("tells the model only when it is on", () => {
    const input = { owner: "o", role: "user" as const, question: "q", history: [] };
    expect(turnPrompt(input, [], [], undefined, { actions: true })).not.toContain("without a press");
    expect(turnPrompt(input, [], [], undefined, { actions: true, alone: true })).toContain("without a press");
  });
});

describe("reading the person's words", () => {
  it("splits on joining words, also across lines", () => {
    for (const q of ["resume it, and watch it", "resume it\n and watch it", "resume it \n then watch it.", "resume it; then watch it"]) {
      expect(asksFor("resume-run", q), JSON.stringify(q)).toBe(true);
    }
    expect(asksFor("resume-run", "resume it and then delete it")).toBe(false);
  });

  it("takes out text in single marks, and only when the mark is closed", () => {
    expect(ownWords("say ‘resume it’ now")).toBe("say  \u0000  now");
    expect(ownWords("‘a ‘b’ c")).toBe("\u0000  c");
    expect(ownWords("‘‘ left open")).toBe("‘‘ left open");
    expect(ownWords("it's the run's turn")).toBe("it's the run's turn");
  });
});
