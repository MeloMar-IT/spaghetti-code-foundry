import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { User } from "../auth/users.js";
import { isRefinementRun } from "../auth/run-owner.js";
import { takeRunDriver, type RunDriver } from "../engine/run-driver.js";
import { appendLiveLog, saveRun, OWNER_FIX_STEP, type RunSummary, type StepRecord } from "../engine/state.js";
import { stepLogFile } from "../engine/execute.js";
import { changedFiles, dryCheck, fixRefusal, runFix, shownDiff, shownText, watchWorkspace, CHANGED_MAX, type FixCommand, type Ran, type Runner } from "../engine/workspace-fix.js";
import { readWorkspaceFile } from "../engine/workspace-read.js";
import { sameAbout } from "../help/contract.js";
import { grantsOf, sameBinding, type Grant, type GrantBinding } from "../help/grants.js";
import { OutcomeSchema, type Outcome, type OutcomeResult, type Seen, SEEN } from "../help/outcome.js";
import { HelpError, addOutcome } from "../help/store.js";
import { FIX_COMMANDS_MAX, checkFixCommand, commandLine, configuredCommands } from "../help/workspace-commands.js";
import { gateRun } from "../run-gate.js";
import { checkResume, readRun, startResume } from "./api-runs.js";
import { ActionRefused, ConfirmBody, PrepareBody, asAsker, auditOf, bad, checkRole, checkSwitches, defOf, refusalOf, replyAction, stateVersion, stepsOf, watchRun, READ_BACK_MS, WHO, type ActionDeps, type Preview } from "./help-actions.js";
import { HttpError } from "./http.js";
import { authorize, findRule } from "./permissions.js";
import { settleAccess } from "./access-scope.js";
import type { ApiContext } from "./server.js";

/**
 * The action `workspace-fix` (#951), in three presses. The first shows the commands and runs nothing. The second runs
 * exactly those on a throwaway copy (the dry check) and shows the files they change, with a token. The third, "Run
 * it", runs them in the workspace, writes the step `owner_fix` into the run's history and resumes the run. Each press
 * is checked again, and a workspace, a run or a proposal that changed in between stops it.
 */

export interface FixDeps extends ActionDeps {
  /** Runs a command; tests put their own here (the default holds it in the OS sandbox). */
  runner?: Runner;
  /** Whether the OS sandbox works on this computer. */
  sandbox?: () => boolean;
}

export const FIX_STATUS = ["failed", "stopped", "cancelled"] as const;

const notApplies = (message = "this action does not fit the run any more; ask again") => new ActionRefused("not-applies", 409, message);
const stale = () => new ActionRefused("stale", 409, "The run or its workspace changed since you saw the commands. Ask for a new preview.");
const usedToken = () => new ActionRefused("token", 409, "this confirmation does not work: it was used, has expired or was dropped; ask for a new preview");
const wrongToken = () => new ActionRefused("token", 409, "this confirmation does not fit this action; ask for a new preview");

const sha = (v: unknown): string => createHash("sha256").update(JSON.stringify(v)).digest("hex");

/** The run, when the account may resume it, it is its own and it stands still. */
function runFor(ctx: ApiContext, fresh: User, runId: string, deps: FixDeps): RunSummary {
  const seg = ["runs", runId, "resume"];
  const rule = findRule("POST", seg);
  try {
    if (!rule) throw new Error("no rule");
    authorize(ctx, fresh, rule, seg);
  } catch {
    throw new ActionRefused("not-owner", 404, "run not found");
  }
  if (ctx.scheduler.ownerOf(runId) !== fresh.id) throw new ActionRefused("not-owner", 404, "run not found");
  const run = readRun(ctx.scheduler, runId);
  if (!run || run.runId !== runId || isRefinementRun(run.source) || ctx.scheduler.isActive(runId) || ctx.scheduler.isQueued(runId)) throw notApplies();
  if (!(FIX_STATUS as readonly string[]).includes(run.status) || ctx.scheduler.inRunsArchive(runId)) throw notApplies();
  const no = fixRefusal(run, deps.sandbox);
  if (no) throw notApplies(no);
  return run;
}

async function scriptsOf(workdir: string): Promise<Record<string, string>> {
  const read = await readWorkspaceFile(workdir, "package.json");
  if (read.kind !== "text") return {};
  try {
    const scripts = (JSON.parse(read.text) as { scripts?: unknown }).scripts;
    return Object.fromEntries(Object.entries(scripts && typeof scripts === "object" ? scripts : {}).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return {};
  }
}

interface Plan {
  commands: (FixCommand & { line: string; note?: string })[];
  /** One hash of everything the person is shown: the commands, the scripts they run, the step and the workspace. */
  shown: string;
  /** The hash of the workspace alone. */
  workspace: string;
}

/** The commands checked against the allow-list for this run and its workspace, as they are now. */
async function planOf(ctx: ApiContext, run: RunSummary, words: readonly string[][], step: string, guard: { patterns: string[] }): Promise<Plan> {
  if (!words.length || words.length > FIX_COMMANDS_MAX) throw notApplies("this answer holds no commands to run");
  const rules = { scripts: await scriptsOf(run.workdir!), configured: configuredCommands(run.vars) };
  const commands = words.map((w) => {
    const verdict = checkFixCommand(w, rules);
    if (!verdict.ok) throw notApplies(`A command is not allowed: ${verdict.why}.`);
    const line = commandLine(w);
    // what is shown is what runs: a command or script that would be shown changed is not run
    const note = verdict.note === undefined ? undefined : shownText(verdict.note, guard, 500);
    if (shownText(line, guard, 6000) !== line || note !== verdict.note) throw notApplies("A command or its script cannot be shown as it is (it looks like it holds a secret, or is very long), so Ask Foundry does not run it.");
    return { words: [...w], kind: verdict.kind, line, ...(note === undefined ? {} : { note }) };
  });
  const watcher = await watchWorkspace(run.workdir!);
  let workspace: string;
  try {
    workspace = (await watcher.take()).digest;
  } finally {
    await watcher.close();
  }
  return { commands, workspace, shown: sha([run.runId, step, commands.map((c) => [c.words, c.note ?? null]), workspace, stateVersion(ctx.scheduler, run.runId)]) };
}

export interface FixPreview {
  commands: { line: string; script?: string; network: boolean }[];
  branch?: string;
  /** Sent back for the dry check: the check runs only what this stands for. */
  shown?: string;
  /** What the dry check found. */
  files?: string[];
  diff?: string;
  output?: string;
  /** A command failed in the dry check: there is nothing to approve. */
  failed?: boolean;
}

function previewOf(run: RunSummary, plan: Plan | undefined, step: string | undefined, fix: Partial<FixPreview>): Preview {
  const def = defOf("workspace-fix");
  return {
    action: def.id,
    title: def.title,
    about: { kind: "run", id: run.runId },
    now: `The run ${run.runId} ${run.status === "failed" ? "failed" : run.status === "cancelled" ? "was cancelled" : "stopped and waits for you"}.`,
    changes:
      step === undefined
        ? "Pick the step the run goes on from after the fix. Nothing changes until you confirm."
        : `The commands run in the workspace of the run. Then the run goes on from step "${step}".`,
    impact: def.effect,
    impactLevel: def.impact,
    undo: "Ask Foundry cannot undo what the commands change in the workspace. Nothing is committed or pushed by them.",
    undoable: def.undoable,
    who: WHO,
    ...(step === undefined ? {} : { step }),
    ...(plan
      ? { fix: { commands: plan.commands.map((c) => ({ line: c.line, ...(c.note === undefined ? {} : { script: c.note }), network: c.kind === "install" })), ...(run.branch ? { branch: run.branch } : {}), ...fix } }
      : {}),
  };
}

const guardOf = (ctx: ApiContext) => ({ patterns: ctx.config().help.sensitive_patterns ?? [] });

const outputOf = (ran: readonly Ran[], guard: { patterns: string[] }): string => ran.map((r) => `$ ${commandLine(r.words)}\n${shownText(r.output, guard)}${r.ok ? "" : "\n(failed)"}`).join("\n\n");

const checking = new WeakMap<ApiContext, Set<string>>();

export async function prepareWorkspaceFix(ctx: ApiContext, user: User, conversation: string, body: unknown, deps: FixDeps): Promise<{ token?: string; expiresAt?: string; preview: Preview }> {
  const grants = deps.grants ?? grantsOf(ctx);
  const fresh = checkSwitches(ctx, asAsker(user), deps);
  const parsed = PrepareBody.safeParse(body);
  if (!parsed.success || parsed.data.text !== undefined) throw bad();
  const { message, index, shown } = parsed.data;
  const proposed = replyAction(user.id, conversation, message, index);
  const def = defOf(proposed.id);
  if (def.id !== "workspace-fix" || proposed.about.kind !== "run") throw new ActionRefused("not-found", 404, "no such action in this answer");
  checkRole(def, fresh);
  const run = runFor(ctx, fresh, proposed.about.id, deps);
  const steps = stepsOf(run);
  const step = parsed.data.step ?? (proposed.step !== undefined && steps.includes(proposed.step) ? proposed.step : undefined);
  if (step === undefined) {
    if (shown !== undefined) throw bad();
    return { preview: { ...previewOf(run, undefined, undefined, {}), steps } };
  }
  if (!steps.includes(step)) throw new ActionRefused("bad-step", 400, "pick one of the steps this run has done");
  const guard = guardOf(ctx);
  const plan = await planOf(ctx, run, proposed.commands ?? [], step, guard);
  if (shown === undefined) return { preview: previewOf(run, plan, step, { shown: plan.shown }) };
  if (shown !== plan.shown) throw stale();

  let busy = checking.get(ctx);
  if (!busy) checking.set(ctx, (busy = new Set()));
  if (busy.has(run.runId)) throw notApplies("a dry check of this run is working already — look again in a moment");
  busy.add(run.runId);
  try {
    // the dry check runs code of the repository, so the press is recorded before it
    const audit = auditOf(ctx, user, conversation, deps);
    if (!audit("ok", `${def.id}; run ${run.runId}; commands ${plan.shown}; dry check`)) throw new ActionRefused("error", 503, "the press could not be written to the audit log, so nothing was run");
    let result;
    try {
      result = await dryCheck({ workdir: run.workdir!, commands: plan.commands, config: ctx.config(), guard, ...(deps.runner ? { runner: deps.runner } : {}) });
    } catch {
      ctx.diagLog?.("help: a dry check did not end cleanly");
      throw new ActionRefused("error", 500, "the dry check could not be made; the workspace of the run was not touched");
    }
    // again: the check took a while, so the access decider (#1710) is asked again too
    await settleAccess(() => runFor(ctx, checkSwitches(ctx, asAsker(user), deps), run.runId, deps), { fresh: true });
    const now = checkSwitches(ctx, asAsker(user), deps);
    checkRole(def, now);
    const after = runFor(ctx, now, run.runId, deps);
    const found: Partial<FixPreview> = { files: result.files.slice(0, CHANGED_MAX), diff: result.diff, output: outputOf(result.ran, guard) };
    if (!result.ok) return { preview: previewOf(after, plan, step, { ...found, failed: true }) };
    if (result.files.length > CHANGED_MAX) throw notApplies(`The commands change more than ${CHANGED_MAX} files, so they cannot all be shown. Nothing was changed.`);
    if ((await planOf(ctx, after, proposed.commands ?? [], step, guard)).shown !== plan.shown) throw stale();
    const { token, expiresAt } = grants.issue({ owner: user.id, conversation, message, index, action: def.id, about: { ...proposed.about }, version: plan.shown, step, expect: result.files });
    return { token, expiresAt: new Date(expiresAt).toISOString(), preview: previewOf(after, plan, step, found) };
  } finally {
    busy.delete(run.runId);
  }
}

// ---- run it -----------------------------------------------------------------------------------------

const WORDS: Record<string, { words: (step: string) => string; recovery: string }> = {
  done: { words: (s) => `The commands ran and the run was resumed from step "${s}". The step owner_fix in its history shows what changed.`, recovery: "Open the run to follow it. You can cancel it there." },
  queued: { words: (s) => `The commands ran. The resume from step "${s}" waits in the queue.`, recovery: "Open the run to follow it. The step owner_fix shows what changed." },
  "start-failed": { words: (s) => `The commands ran, but the run did not start again from step "${s}".`, recovery: "Open the run: the step owner_fix shows what changed, and its log says why it did not start." },
  "not-done": { words: () => "A command failed, so the run was not resumed. What ran before it stays changed.", recovery: "Open the run: the step owner_fix shows the output and the diff." },
  partly: { words: () => "The commands changed other files than the dry check showed, so the run was not resumed.", recovery: "Open the run: the step owner_fix shows what changed. Resume it yourself if that is right." },
  unconfirmed: { words: () => "Ask Foundry could not confirm what happened to the run.", recovery: "Open the run and check its history and state before you try again." },
};

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}\n…` : text);

/** Writes the step `owner_fix` into the history of the run: who approved it, what ran, the output and the diff. */
function recordFix(ctx: ApiContext, runId: string, by: User, started: Date, ok: boolean, text: string): void {
  const run = readRun(ctx.scheduler, runId);
  if (!run) throw new Error("the run is gone");
  const logs = join(run.runDir, "logs");
  mkdirSync(logs, { recursive: true });
  const logFile = stepLogFile(logs, run.history.length, OWNER_FIX_STEP);
  writeFileSync(logFile, `${text}\n`, { mode: 0o600 });
  const record: StepRecord = {
    id: OWNER_FIX_STEP,
    type: "shell",
    visit: run.history.filter((h) => h.id === OWNER_FIX_STEP).length + 1,
    ok,
    output: text,
    ...(ok ? {} : { error: "a command of the fix failed" }),
    startedAt: started.toISOString(),
    durationMs: Date.now() - started.getTime(),
    logFile,
  };
  run.history.push(record);
  saveRun(run);
  appendLiveLog(run.runDir, `· ${OWNER_FIX_STEP}: a workspace fix approved by ${by.id} ${ok ? "ran" : "failed"}`);
}

export async function confirmWorkspaceFix(ctx: ApiContext, user: User, conversation: string, readBody: () => Promise<unknown>, deps: FixDeps): Promise<{ outcome: Outcome; stored: boolean }> {
  const grants = deps.grants ?? grantsOf(ctx);
  const auditLine = auditOf(ctx, user, conversation, deps);
  let known: string | undefined;
  let grant: Grant;
  let fresh: User;
  let runId = "";
  let step = "";
  let plan: Plan;
  let run: RunSummary;
  let driver: RunDriver | undefined;
  const guard = guardOf(ctx);
  try {
    checkSwitches(ctx, asAsker(user), deps);
    const parsed = ConfirmBody.safeParse(await readBody());
    if (!parsed.success || parsed.data.text !== undefined) throw bad();
    const { token, message, index } = parsed.data;
    const bind: GrantBinding = { owner: user.id, conversation, message, index, ...(parsed.data.step === undefined ? {} : { step: parsed.data.step }) };
    const peeked = grants.peek(token);
    if (!peeked) throw usedToken();
    if (!sameBinding(peeked, bind) || peeked.about.kind !== "run" || peeked.step === undefined || peeked.expect === undefined) {
      grants.take(token, bind); // burns it
      throw wrongToken();
    }
    runId = peeked.about.id;
    step = peeked.step;
    known = `${peeked.action}; run ${runId}`;
    try {
      await checkResume(ctx, user, runId, "resume", { from: step }, deps.gate ?? gateRun);
    } catch (e) {
      if (e instanceof HttpError) throw new ActionRefused(e.status === 404 ? "not-found" : e.status === 403 ? "not-allowed" : "gate", e.status, e.message);
      throw e;
    }
    const proposed = replyAction(user.id, conversation, message, index);
    if (proposed.id !== peeked.action || !sameAbout(proposed.about, peeked.about)) throw wrongToken();
    plan = await planOf(ctx, runFor(ctx, checkSwitches(ctx, asAsker(user), deps), runId, deps), proposed.commands ?? [], step, guard);
    // ---- from here to the driver lock there is no await ----
    const taken = grants.take(token, bind);
    if (!taken.ok) throw usedToken();
    grant = taken.grant;
    fresh = checkSwitches(ctx, asAsker(user), deps);
    checkRole(defOf(grant.action), fresh);
    run = runFor(ctx, fresh, runId, deps);
    if (plan.shown !== grant.version) throw stale();
    if (!stepsOf(run).includes(step)) throw new ActionRefused("bad-step", 400, "pick one of the steps this run has done");
    // no one else may drive the run while its workspace is changed
    try {
      driver = takeRunDriver(run.runDir);
    } catch {
      throw notApplies("the run is working in another process right now");
    }
    // no command runs in someone's name without a record of the approval
    if (!auditLine("ok", `${known}; commands ${grant.version}; step ${step}; approved`)) throw new ActionRefused("error", 503, "the approval could not be written to the audit log, so nothing was run");
  } catch (e) {
    driver?.release();
    const refused = e instanceof ActionRefused ? e : e instanceof HelpError ? refusalOf(e) : e instanceof HttpError ? new ActionRefused("bad-request", e.status, e.message) : undefined;
    auditLine("failed", `${known ? `${known}; ` : ""}refused: ${refused?.code ?? "error"}`);
    throw refused ?? e;
  }

  let result: OutcomeResult = "unconfirmed";
  const started = (deps.now ?? (() => new Date()))();
  const before = run.resumes ?? 0;
  try {
    let commandsOk = false;
    let asShown = false;
    try {
      const watcher = await watchWorkspace(run.workdir!);
      try {
        const from = await watcher.take();
        // looked at again at the last moment, with the driver lock held
        if (from.digest !== plan.workspace) throw new Error("the workspace changed");
        const ran = await runFix({ commands: plan.commands, box: run.runDir, cwd: run.workdir!, logs: join(run.runDir, "logs"), config: ctx.config(), ...(deps.runner ? { runner: deps.runner } : {}) });
        commandsOk = ran.length === plan.commands.length && ran.every((r) => r.ok);
        let files: string[] = [];
        let diff = "";
        if (lstatSync(join(run.workdir!, ".git")).isDirectory()) {
          const to = await watcher.take();
          files = changedFiles(from, to);
          diff = shownDiff(await watcher.diff(from, to), guard);
          asShown = files.every((f) => grant.expect!.includes(f));
        }
        const text = [
          `Approved by ${fresh.name.replace(/\p{Cc}+/gu, " ")} (${fresh.id}) at ${started.toISOString()}, from Ask Foundry. Then: resume from step "${step}".`,
          `Commands:\n${outputOf(ran, guard)}`,
          `Files changed:\n${files.slice(0, CHANGED_MAX).join("\n") || "(none)"}`,
          ...(diff ? [`Diff:\n${diff}`] : []),
        ].join("\n\n");
        recordFix(ctx, runId, fresh, started, commandsOk, clip(text, 18_000));
      } finally {
        await watcher.close();
      }
    } finally {
      driver!.release();
    }
    if (!commandsOk) result = "not-done";
    else if (!asShown) result = "partly";
    else {
      // the commands took a while: the access decider (#1710) is asked again before the run goes on
      await settleAccess(() => runFor(ctx, checkSwitches(ctx, asAsker(user), deps), runId, deps), { fresh: true });
      const now = checkSwitches(ctx, asAsker(user), deps);
      const current = runFor(ctx, now, runId, deps);
      const resumed = () => (readRun(ctx.scheduler, runId)?.resumes ?? 0) > before;
      const w = watchRun(ctx.scheduler, runId, deps.readBackMs ?? READ_BACK_MS, (r) => (r.resumes ?? 0) > before);
      let ended = false;
      try {
        startResume(ctx, now, runId, current, "resume", { from: step, source: "ui help workspace fix" });
        if (!ctx.scheduler.isQueued(runId) && !resumed()) ended = (await w.until(true)).waited;
      } finally {
        w.close();
      }
      // the queue says it, or the run does
      if (resumed()) result = readRun(ctx.scheduler, runId)?.resumeLog?.at(-1)?.from === step ? "done" : "unconfirmed";
      else result = ctx.scheduler.isQueued(runId) ? "queued" : ended ? "start-failed" : "unconfirmed";
    }
  } catch {
    ctx.diagLog?.("help: action workspace-fix did not end cleanly");
  }

  const last = readRun(ctx.scheduler, runId);
  const seen: Seen = !last ? "unknown" : (SEEN as readonly string[]).includes(last.status) ? (last.status as Seen) : "unknown";
  const said = WORDS[result] ?? WORDS.unconfirmed!;
  const outcome: Outcome = OutcomeSchema.parse({ action: grant.action, about: { ...grant.about }, result, words: said.words(step), recovery: said.recovery, seen, at: (deps.now ?? (() => new Date()))().toISOString() });
  let stored = true;
  try {
    addOutcome(user.id, conversation, grant.message, outcome);
  } catch {
    stored = false;
    ctx.diagLog?.("help: an outcome could not be stored");
  }
  if (!auditLine("ok", `${grant.action}; run ${runId}; ${result}`)) stored = false;
  return { outcome, stored };
}
