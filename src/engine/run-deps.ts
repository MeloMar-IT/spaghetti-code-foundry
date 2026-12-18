import { join, resolve } from "node:path";
import type { Config } from "../config.js";
import {
  checkoutOf,
  dependencyFolders,
  lockfileInstall,
  prepareDependencyFolder,
  readDepsReports,
  removeDepsReports,
  verifyIgnored,
  type DependencyFolder,
} from "../containers/deps-volume.js";
import { heavySteps, type HeavySlot, type HeavySlots } from "../containers/heavy-steps.js";
import { containerCommand, containerGit } from "../containers/run-git.js";
import type { StepContainer } from "../containers/run-steps.js";
import type { Step } from "../flow/schema.js";
import type { RunSummary } from "./state.js";

/**
 * The dependency volumes of a run container, seen from the engine (#1573): which checkout gets one, the replacement of the
 * container once it appears, and the install that a new container needs before the next step.
 */

/** The installs of one folder: tries, and the time for all of them, the wait for a heavy-step place included. */
export const RESTORE_TRIES = 3;
export const RESTORE_LIMIT_MS = 20 * 60_000;

export interface DepsEngine {
  summary: Pick<RunSummary, "runDir" | "containerDeps" | "containerStep">;
  config: { containers: Pick<Config["containers"], "heavy_steps"> };
  container?: StepContainer;
  replaceContainer?: (folders: DependencyFolder[]) => Promise<void>;
  parallel?: number;
  depsSeen?: Set<string>;
  signal?: AbortSignal;
  log: (line: string) => void;
  save: () => void;
  lost?: () => boolean;
}

export interface DepsIo {
  git: typeof containerGit;
  command: typeof containerCommand;
  slots: HeavySlots;
  limitMs: number;
}

const REAL_IO: DepsIo = { git: containerGit, command: containerCommand, slots: heavySteps, limitMs: RESTORE_LIMIT_MS };

const workspaceOf = (runDir: string): string => join(resolve(runDir), "workspace");
const nameOf = (folder: DependencyFolder): string => (checkoutOf(folder) ? `${checkoutOf(folder)}/` : "the workspace");

/** Takes over what the steps reported, saves it, and only then removes the reports. */
export function collectDeps(engine: Pick<DepsEngine, "summary" | "save" | "lost">): void {
  const record = engine.summary.containerDeps;
  if (!record || engine.lost?.()) return;
  const reports = readDepsReports(join(engine.summary.runDir, "container", "results"));
  if (reports.files.length === 0) return;
  // a folder that is no volume stays on the shared folder: there is nothing to install again
  const added = reports.filled.filter((f) => record.mounted.includes(f) && !record.filled.includes(f));
  if (added.length > 0) {
    record.filled = [...record.filled, ...added];
    engine.save();
  }
  removeDepsReports(reports.files);
}

/** Before a start: the recorded folders need their empty `node_modules` to mount on. */
export function prepareRecorded(runDir: string, folders: readonly DependencyFolder[]): void {
  const ok = dependencyFolders(workspaceOf(runDir)).folders;
  for (const f of folders) if (ok.includes(f)) prepareDependencyFolder(join(workspaceOf(runDir), checkoutOf(f)));
}

/**
 * Records a new container. `mounted` undefined: the image has no volumes now. Then what the earlier volumes held (`wanted`, the
 * folders they had) stays pending, so it is never forgotten; restore refuses to go on while it is pending. Otherwise the folders
 * that had files before are pending until their install succeeds.
 */
export function noteContainerDeps(summary: Pick<RunSummary, "containerDeps">, wanted: readonly DependencyFolder[], mounted: readonly DependencyFolder[] | undefined): void {
  const prev = summary.containerDeps;
  const filled = prev?.filled ?? [];
  if (mounted) {
    const pending = wanted.filter((f) => filled.includes(f));
    summary.containerDeps = { supported: true, mounted: [...mounted], filled, ...(pending.length ? { pending } : {}) };
    return;
  }
  const owed = [...new Set([...(prev?.pending ?? []), ...filled.filter((f) => wanted.includes(f))])];
  summary.containerDeps = { supported: false, mounted: [], filled, ...(owed.length ? { pending: owed } : {}) };
}

/** The checkouts that can get a volume now and have none, checked with git in the container. */
async function newFolders(engine: DepsEngine, container: StepContainer, io: DepsIo): Promise<DependencyFolder[]> {
  const workspace = workspaceOf(engine.summary.runDir);
  const seen = (engine.depsSeen ??= new Set<string>());
  const mounted = engine.summary.containerDeps?.mounted ?? [];
  const found = dependencyFolders(workspace);
  const stays = (folder: DependencyFolder, why: string): void => engine.log(`· run container: node_modules of ${nameOf(folder)} stays on the shared folder: ${why}`);
  for (const s of found.skipped) {
    const key = `${s.folder}:${s.why}`;
    if (mounted.includes(s.folder) || seen.has(key)) continue;
    seen.add(key);
    stays(s.folder, s.why);
  }
  const wanted: DependencyFolder[] = [];
  for (const folder of found.folders) {
    if (mounted.includes(folder) || seen.has(folder)) continue;
    seen.add(folder);
    const checkout = join(workspace, checkoutOf(folder));
    const why =
      prepareDependencyFolder(checkout) ??
      (await verifyIgnored(checkout, (args) => io.git(container, args, { cwd: checkout, ...(engine.signal ? { signal: engine.signal } : {}) })));
    if (why) stays(folder, why);
    else wanted.push(folder);
  }
  return wanted;
}

/** Installs one folder from its lockfile, with retries. Returns why it failed, or undefined. */
async function install(engine: DepsEngine, container: StepContainer, folder: DependencyFolder, io: DepsIo): Promise<string | undefined> {
  const checkout = join(workspaceOf(engine.summary.runDir), checkoutOf(folder));
  const how = lockfileInstall(checkout);
  if (!how) return "its lockfile is gone";
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), io.limitMs);
  timer.unref();
  const signal = engine.signal ? AbortSignal.any([engine.signal, limit.signal]) : limit.signal;
  const deadline = Date.now() + io.limitMs;
  let slot: HeavySlot | undefined;
  try {
    try {
      slot = await io.slots.take(engine.config.containers.heavy_steps, signal);
    } catch {
      return "no place for heavy steps was free in time";
    }
    const text = `${how.program} ${how.args.join(" ")}`;
    let why = `\`${text}\` did not finish in time`;
    for (let attempt = 1; attempt <= RESTORE_TRIES && !signal.aborted; attempt++) {
      engine.log(`· run container: installing the dependencies of ${nameOf(folder)} again (\`${text}\`, try ${attempt} of ${RESTORE_TRIES})`);
      const r = await io.command(container, how.program, how.args, { cwd: checkout, timeoutMs: Math.max(1000, deadline - Date.now()), signal });
      if (r.code === 0) return undefined;
      if (r.timedOut || signal.aborted) break;
      why = `\`${text}\` failed${r.code === null ? "" : ` with exit code ${r.code}`}`;
      const last = r.stderr.trim().split("\n").slice(-5).join("\n");
      if (last) engine.log(last);
    }
    return why;
  } finally {
    clearTimeout(timer);
    slot?.release();
  }
}

/** Installs the pending folders. Returns why it could not, or undefined. */
async function restore(engine: DepsEngine, container: StepContainer, io: DepsIo): Promise<string | undefined> {
  const record = engine.summary.containerDeps;
  for (const folder of [...(record?.pending ?? [])]) {
    if (!record) break;
    const done = (): void => {
      record.pending = record.pending?.filter((f) => f !== folder);
      if (!record.pending?.length) delete record.pending;
      engine.save();
    };
    // the image lost its volumes: nothing installs in the shared folder by itself, so the run stops and keeps the folder pending
    if (!record.supported) return `the dependencies of ${nameOf(folder)} cannot be installed again: the run image has no dependency volumes any more; resume the run with an image that has them`;
    const gone = !lockfileInstall(join(workspaceOf(engine.summary.runDir), checkoutOf(folder)));
    if (gone) {
      // said once: the record is dropped, so a resume goes on
      record.mounted = record.mounted.filter((f) => f !== folder);
      record.filled = record.filled.filter((f) => f !== folder);
      done();
      return `the dependencies of ${nameOf(folder)} could not be installed again in the new run container: its lockfile is gone; resume the run to go on without them`;
    }
    // no volume this time (node_modules is on the shared folder): nothing to put back
    if (!record.mounted.includes(folder)) {
      done();
      continue;
    }
    const why = await install(engine, container, folder, io);
    collectDeps(engine);
    if (engine.lost?.() || engine.signal?.aborted) return undefined;
    if (why) return `the dependencies of ${nameOf(folder)} could not be installed again in the new run container: ${why}; resume the run to try again`;
    done();
  }
  return undefined;
}

/**
 * What a step needs before it starts: a container with a volume for each checkout that qualifies (replaced once, never inside a
 * parallel step or while a step kept through a restart waits to be picked up), and the dependencies that the container before
 * it had. Returns why the run cannot go on, or undefined. An agent step still runs after a failed install: it can repair it.
 */
export async function depsBeforeStep(engine: DepsEngine, step: Pick<Step, "type">, io: DepsIo = REAL_IO): Promise<string | undefined> {
  const container = engine.container;
  if (!container || engine.summary.containerStep || engine.parallel) return undefined;
  // a record that lost its volumes still installs what it owes (restore refuses, so nothing is forgotten)
  if (engine.summary.containerDeps?.supported && engine.replaceContainer) {
    const wanted = await newFolders(engine, container, io);
    if (engine.lost?.() || engine.signal?.aborted) return undefined;
    if (wanted.length > 0) {
      engine.log("· run container: replaced, so that node_modules is on a volume of the container");
      try {
        await engine.replaceContainer([...(engine.summary.containerDeps?.mounted ?? []), ...wanted]);
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    }
  }
  const failed = await restore(engine, engine.container ?? container, io);
  if (!failed) return undefined;
  if (step.type === "shell" || step.type === "parallel") return failed;
  engine.log(`! ${failed}`);
  return undefined;
}
