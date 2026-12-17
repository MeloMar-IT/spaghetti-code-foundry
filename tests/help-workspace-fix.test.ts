import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sandboxAvailable } from "../src/engine/os-sandbox.js";
import { loadRun, type RunSummary } from "../src/engine/state.js";
import { sandboxRunner, type Runner, type Spawn } from "../src/engine/workspace-fix.js";
import { failedIndex } from "../src/failure.js";
import { parseFlow } from "../src/flow/load.js";
import { ACTIONS, type Reply } from "../src/help/contract.js";
import { addQuestion, finishTurn } from "../src/help/store.js";
import { ActionRefused } from "../src/server/help-actions.js";
import { confirmAnyAction, prepareAnyAction } from "../src/server/help-story-actions.js";
import type { FixDeps } from "../src/server/help-workspace-fix.js";
import { makeEnv, makeUsers, plantRun, waitFor, type Env, type Users } from "./helpers/help-actions.js";

let saved: string | undefined;
let home: string;
let users: Users;
let env: Env;
const calls: Spawn[] = [];

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "help-fix-home-"));
  process.env.FACTORY_HOME = home;
  users = await makeUsers();
});
afterAll(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  env = makeEnv(users, {}, { concurrency: 0 });
  calls.length = 0;
});
afterEach(() => env.close());

const FLOW = parseFlow(`name: fix
workspace: empty
steps:
  - {id: build, type: shell, run: "test -f out.txt"}
  - {id: finish, type: shell, run: "true"}
`);

/** Stands in for the sandbox: git runs for real, `npm run build` writes the generated file. */
const fake: Runner = async (s) => {
  calls.push(s);
  if (s.program.endsWith("git")) execFileSync(s.program, s.args, { cwd: s.cwd });
  else if (s.args.join(" ") === "run build") writeFileSync(join(s.cwd, "out.txt"), "built\n");
  else return { ok: false, output: "boom" };
  return { ok: true, output: "fine" };
};

const deps = (over: Partial<FixDeps> = {}): FixDeps => ({ ...env.deps({ readBackMs: 5000 }), runner: fake, sandbox: () => true, ...over });

let n = 0;
function workspace(runDir: string): string {
  const dir = join(runDir, "workspace");
  mkdirSync(dir, { recursive: true });
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir });
  git("init", "-q", "-b", "work");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { build: "make-out" } }));
  git("add", "-A");
  git("commit", "-q", "-m", "start");
  return dir;
}

interface Setup {
  runId: string;
  dir: string;
  conversation: string;
  message: string;
}
function setup(commands: string[][], o: { owner?: string; step?: string; status?: RunSummary["status"] } = {}): Setup {
  const runId = `fix-${++n}`;
  const owner = o.owner ?? users.admin.id;
  const history = [{ id: "build", type: "shell", visit: 1, ok: false, output: "", logFile: "" }, { id: "finish", type: "shell", visit: 1, ok: true, output: "", logFile: "" }] as unknown as RunSummary["history"];
  const run = plantRun(env, runId, { status: o.status ?? "failed", owner, flowDef: FLOW, next: "build", extra: { history, branch: "work" } });
  const dir = workspace(run.runDir);
  const turn = addQuestion(owner, { question: "Fix it" });
  const def = ACTIONS.find((a) => a.id === "workspace-fix")!;
  const reply: Reply = {
    type: "status", summary: "s", explanation: "", certainty: "confirmed", evidence: [], recommendations: [], links: [], drafts: [],
    actions: [{ id: def.id, title: def.title, impact: def.effect, source: "state-x", about: { kind: "run", id: runId }, commands, ...(o.step === "" ? {} : { step: o.step ?? "build" }) }],
  };
  finishTurn(turn.conversation.id, { message: turn.reply.id, tries: 1 }, reply);
  return { runId, dir, conversation: turn.conversation.id, message: turn.reply.id };
}

const BUILD = [["npm", "run", "build"], ["git", "add", "out.txt"]];
const prep = (s: Setup, extra: object = {}, d = deps(), who = users.admin) => prepareAnyAction(env.ctx, who, s.conversation, { message: s.message, index: 0, ...extra }, d);
const confirm = (s: Setup, token: string, d = deps(), who = users.admin) => confirmAnyAction(env.ctx, who, s.conversation, async () => ({ token, message: s.message, index: 0, step: "build" }), d);
const checked = async (s: Setup) => {
  const first = await prep(s);
  return prep(s, { step: "build", shown: first.preview.fix!.shown });
};
const refusal = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ActionRefused) return `${e.code}: ${e.message}`;
    throw e;
  }
  throw new Error("was not refused");
};
const run = (s: Setup) => loadRun(env.runsDir, s.runId)!;

describe("workspace-fix", () => {
  it("shows the commands first and runs nothing", async () => {
    const s = setup(BUILD);
    const first = await prep(s);
    expect(first.token).toBeUndefined();
    expect(first.preview.fix).toMatchObject({ branch: "work", commands: [{ line: "npm run build", script: "make-out", network: false }, { line: "git add out.txt" }] });
    expect(first.preview.step).toBe("build");
    expect(calls).toEqual([]);
  });

  it("checks on a copy, then runs, writes owner_fix and resumes from the step", async () => {
    const s = setup(BUILD);
    const second = await checked(s);
    expect(second.token).toBeTruthy();
    expect(second.preview.fix!.files).toEqual(["new: out.txt", "staged: out.txt"]);
    expect(second.preview.fix!.diff).toContain("+built");
    // the dry check worked on a copy, which is gone
    expect(existsSync(join(s.dir, "out.txt"))).toBe(false);
    expect(calls.every((c) => c.cwd !== s.dir && !existsSync(c.cwd))).toBe(true);
    // a command that is not an install has no network: a macOS profile denies it, a Linux (bubblewrap) step has no network namespace to reach it
    expect(calls[0]!.profile).toContain(process.platform === "linux" ? "--unshare-net" : '(deny network-outbound (remote ip "*:*"))');
    expect(calls[0]!.profile).not.toContain('(remote tcp "*:443")');
    expect(Object.keys(calls[0]!.env).filter((k) => /TOKEN|^FACTORY_|^SCF_/.test(k))).toEqual([]);

    const r = await confirm(s, second.token!);
    expect(r.outcome).toMatchObject({ action: "workspace-fix", result: "queued" });
    expect(readFileSync(join(s.dir, "out.txt"), "utf8")).toBe("built\n");
    const entry = run(s).history.at(-1)!;
    expect(entry).toMatchObject({ id: "owner_fix", ok: true, visit: 1, type: "shell" });
    expect(entry.output).toContain(`Approved by Admin (${users.admin.id})`);
    expect(entry.output).toContain("$ npm run build");
    expect(entry.output).toContain("+built");
    expect(readFileSync(entry.logFile, "utf8")).toContain("$ git add out.txt");
    expect(env.scheduler.queuedJob(s.runId)?.job).toMatchObject({ kind: "resume", from: "build" });
    expect(env.audit.map((a) => a.e.detail!.split("; ").at(-1))).toEqual(["dry check", "approved", "queued"]);
    // the token works once
    expect(await refusal(confirm(s, second.token!))).toContain("token");
  });

  it("the resumed run passes the step that failed before", async () => {
    env.close();
    env = makeEnv(users, {}, { concurrency: 1 });
    const s = setup(BUILD);
    const r = await confirm(s, (await checked(s)).token!);
    expect(r.outcome.result).toBe("done");
    await waitFor(() => run(s).status === "succeeded");
    expect(run(s).history.map((h) => h.id)).toEqual(["build", "finish", "owner_fix", "build", "finish"]);
  });

  it("an install may use the network; the other commands may not", async () => {
    const s = setup([["npm", "ci"]]);
    const first = await prep(s);
    expect(first.preview.fix!.commands[0]!.network).toBe(true);
    const second = await prep(s, { step: "build", shown: first.preview.fix!.shown });
    if (process.platform === "linux") expect(calls[0]!.profile).not.toContain("--unshare-net");
    else expect(calls[0]!.profile).toContain('(remote tcp "*:443")');
    // the fake fails it: nothing to approve
    expect(second.token).toBeUndefined();
    expect(second.preview.fix).toMatchObject({ failed: true });
  });

  it("a workspace that changed since it was shown stops the check and the run", async () => {
    const s = setup(BUILD);
    const first = await prep(s);
    writeFileSync(join(s.dir, "package.json"), JSON.stringify({ scripts: { build: "something-else" } }));
    expect(await refusal(prep(s, { step: "build", shown: first.preview.fix!.shown }))).toContain("stale");
    expect(calls).toEqual([]);
    const second = await checked(s);
    writeFileSync(join(s.dir, "new.txt"), "x");
    calls.length = 0;
    expect(await refusal(confirm(s, second.token!))).toContain("stale");
    expect(calls).toEqual([]);
    expect(run(s).history).toHaveLength(2);
  });

  it("does not resume when a command fails or changes more than was shown", async () => {
    const s = setup(BUILD);
    const failed = await confirm(s, (await checked(s)).token!, deps({ runner: async () => ({ ok: false, output: "boom" }) }));
    expect(failed.outcome.result).toBe("not-done");
    expect(run(s).history.at(-1)).toMatchObject({ id: "owner_fix", ok: false });
    // the run's failure is still its own step, not the fix
    expect(run(s).history[failedIndex(run(s).history)]!.id).toBe("build");
    expect(env.scheduler.isQueued(s.runId)).toBe(false);

    const t = setup(BUILD);
    const extra: Runner = async (c) => {
      writeFileSync(join(c.cwd, "surprise.txt"), "x");
      return fake(c);
    };
    const more = await confirm(t, (await checked(t)).token!, deps({ runner: extra }));
    expect(more.outcome.result).toBe("partly");
    expect(env.scheduler.isQueued(t.runId)).toBe(false);
  });

  it("is refused for another account, a user, a command off the list, no sandbox and a working run", async () => {
    const s = setup(BUILD);
    expect(await refusal(prep(s, {}, deps(), users.admin2))).toContain("not-found");
    const own = setup(BUILD, { owner: users.ann.id });
    expect(await refusal(prep(own, {}, deps(), users.ann))).toContain("not-allowed");
    expect(await refusal(prep(setup([["git", "push"]])))).toContain("A command is not allowed");
    expect(await refusal(prep(setup([["npm", "run", "test"]])))).toContain('no script "test"');
    expect(await refusal(prep(s, {}, deps({ sandbox: () => false })))).toContain("sandbox");
    expect(await refusal(prep(setup(BUILD, { status: "waiting" })))).toContain("not-applies");
    expect(calls).toEqual([]);
  });

  it("asks for the step when the answer names none the run has done", async () => {
    const s = setup(BUILD, { step: "nope" });
    const first = await prep(s);
    expect(first.preview.steps).toEqual(["build", "finish"]);
    expect(first.token).toBeUndefined();
    expect(await refusal(prep(s, { step: "other" }))).toContain("bad-step");
  });

  it("runs nothing when the approval cannot be written to the audit log", async () => {
    const s = setup(BUILD);
    const token = (await checked(s)).token!;
    calls.length = 0;
    expect(await refusal(confirm(s, token, deps({ audit: () => { throw new Error("disk"); } })))).toContain("audit log");
    expect(calls).toEqual([]);
  });

  it.runIf(sandboxAvailable())("the real sandbox keeps a script inside the copy", async () => {
    const s = setup([["npm", "run", "build"]]);
    writeFileSync(join(s.dir, "package.json"), JSON.stringify({ scripts: { build: `echo made > made.txt; echo no > '${join(env.home, "escape.txt")}'` } }));
    const d = deps({ runner: sandboxRunner(), sandbox: sandboxAvailable });
    const first = await prep(s, {}, d);
    const second = await prep(s, { step: "build", shown: first.preview.fix!.shown }, d);
    expect(second.preview.fix!.failed).toBe(true);
    expect(second.preview.fix!.files).toContain("new: made.txt");
    expect(existsSync(join(env.home, "escape.txt"))).toBe(false);
    expect(existsSync(join(s.dir, "made.txt"))).toBe(false);
  });
});
