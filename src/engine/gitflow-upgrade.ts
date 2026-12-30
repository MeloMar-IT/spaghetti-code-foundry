import { createHash } from "node:crypto";
import { join } from "node:path";
import { flowDir, parseFlow, readFlowText } from "../flow/load.js";
import type { Flow } from "../flow/schema.js";
import { SHIPPED_SHAPES, type ShapeSet } from "./gitflow-shapes.js";

// A run resumes the flow it was saved with, not the file on disk. A run saved from an earlier shipped issue-gitflow would
// keep the old steps: one before push_develop pushed only the tested commit, one before the quiet wait (MOVED goes back
// to merge_develop), or one that waits for develop inside merge_develop / merge_back. Such a run is upgraded to the
// current steps, including the steps they jump to. The four conflict-finishing steps (finish_merge, finish_back, check_merge,
// check_merge_back) before the marker count rule (#1923), and with it but before the index check (#2031), are upgraded the same way.
// Only an exact copy of a shipped step is upgraded: matched by the digest of the step scripts and by the shape of the other
// fields (gitflow-shapes.ts). The develop steps and the hotfix step are matched on their own. Any other copy of issue-gitflow
// (an override with the same name) keeps its steps, and is refused if it pushes develop unchecked or is a copy from before
// signing (its steps would run unsigned).
const DEVELOP_STEPS = ["merge_develop", "test_develop", "push_develop"] as const;
const BACK_STEPS = ["merge_back"] as const;
/** sha256 of the JSON array of the scripts of merge_develop, test_develop and push_develop as shipped before the tested-commit check. */
export const HISTORICAL_GITFLOW_DIGEST = "f3d808b5b09741c6d63d341459f6f662b4997052da95d3e70f9b9449801eeda9";
/** The same digest for the shipped flow before the quiet wait (wait_quiet_develop), i.e. with the tested-commit check. */
export const PREVIOUS_GITFLOW_DIGEST = "962838f732f91955254e0fb703cdfd71a2484804503a6abacbd6358224a0f6a4";
/** The same digest for the shipped flow before the develop wait step (wait_develop, #1590). */
export const DEVELOP_WAIT_GITFLOW_DIGEST = "e8fc19f2b5a26145ddd3dc94d97ae1c2569eaa8458ef27ee84e5a973768b2096";
/** sha256 of the JSON array of the script of merge_back as shipped before the hotfix wait step (wait_back, #1590). */
export const HOTFIX_WAIT_GITFLOW_DIGEST = "d2602a820f3806447f31b7d9509e6c342e298cf782b3f3df4a0cd7789d1e6245";

/**
 * The same digest for the shipped flow before signing (#1820): merge_develop, test_develop and push_develop without the signature
 * gate, the signing flag and the signed rebuild. A saved run of it would merge unsigned commits although the repository requires
 * signed ones, so it gets the current steps (and sign_rebuild, which test_develop jumps to).
 */
export const SIGNING_GITFLOW_DIGEST = "503f9239b26e91ec8c966f442377509c5389bca6d7c0a0a8fbbb66f8b695dd86";
/** sha256 of the JSON array of the script of merge_main as shipped before the signature gate (#1820). */
export const SIGNING_MAIN_GITFLOW_DIGEST = "f7a2985fdfbf432304f60e92a70e71e6b4a3fbc96687108787cf68e44dad7e31";
/**
 * The same digest for the shipped flow before the batch rollback was checked (#1910): its merge_develop went on after a failed
 * `plan` without looking where develop was, and knew no exit 3. A saved run of it gets the current steps.
 */
export const BATCH_ROLLBACK_GITFLOW_DIGEST = "24ab328dc34cb6ae31b22b7d837c417a7ce0fa77e85626ac723788620fe772e6";
const MAIN_STEPS = ["merge_main"] as const;
const CONFLICT_FINISH_STEPS = ["finish_merge", "finish_back", "check_merge", "check_merge_back"] as const;
/** sha256 of the JSON array of the scripts of finish_merge, finish_back, check_merge and check_merge_back as shipped before the marker count rule (#1923). */
export const MERGE_MARKERS_GITFLOW_DIGEST = "0a919e2b2d42c62d867c176d7946e307b345169610232d6de55732479d907f39";
/** The same digest for the four steps as shipped with the marker count rule (#1923), before check_merge / check_merge_back looked at the index (#2031). */
export const INDEX_CHECK_GITFLOW_DIGEST = "9e00f5b2ad1a21f8383c9cfa75ddde9ad647a0027aaaef3b0a12f1be94d605e5";

/** The step sets that are replaced as a whole. */
export const UPGRADE_STEPS: Readonly<Record<ShapeSet, readonly string[]>> = {
  develop: DEVELOP_STEPS,
  back: BACK_STEPS,
  main: MAIN_STEPS,
  conflict: CONFLICT_FINISH_STEPS,
};
/** The script digests of each step set that are upgraded. A new one needs its shapes in gitflow-shapes.ts. */
export const UPGRADE_DIGESTS: Readonly<Record<ShapeSet, readonly string[]>> = {
  develop: [HISTORICAL_GITFLOW_DIGEST, PREVIOUS_GITFLOW_DIGEST, DEVELOP_WAIT_GITFLOW_DIGEST, SIGNING_GITFLOW_DIGEST, BATCH_ROLLBACK_GITFLOW_DIGEST],
  back: [HOTFIX_WAIT_GITFLOW_DIGEST],
  main: [SIGNING_MAIN_GITFLOW_DIGEST],
  conflict: [MERGE_MARKERS_GITFLOW_DIGEST, INDEX_CHECK_GITFLOW_DIGEST],
};
/** Script digests of step sets shipped before signing: their steps have no `sign: true`, so a copy that is kept would run unsigned. */
const PRE_SIGNING_DIGESTS: Readonly<Record<"develop" | "main", readonly string[]>> = {
  develop: [HISTORICAL_GITFLOW_DIGEST, PREVIOUS_GITFLOW_DIGEST, DEVELOP_WAIT_GITFLOW_DIGEST, SIGNING_GITFLOW_DIGEST],
  main: [SIGNING_MAIN_GITFLOW_DIGEST],
};

interface Upgrade {
  set: ShapeSet;
  steps: readonly string[];
  digests: readonly string[];
}
const SETS: readonly ShapeSet[] = ["develop", "back", "main", "conflict"];
const UPGRADES: readonly Upgrade[] = SETS.map((set) => ({ set, steps: UPGRADE_STEPS[set], digests: UPGRADE_DIGESTS[set] }));
/**
 * sha256 of the JSON array of the script of finish_back as shipped in 0.16.0, which counts every failure in back-unresolved (#2028).
 * With the outage retry of steps that have an on_failure handler it would give up develop after a retry, so only its `run` is replaced.
 */
export const REPAIR_COUNT_GITFLOW_DIGEST = "174560cdd9eafc790e3fa620c38e2a879e94f928cab9051141289353dca92270";

/** A step of which only the script is replaced: every other field of the saved step (routes, pass_if, on_success, …) stays. */
interface ScriptUpgrade {
  step: string;
  digests: readonly string[];
}
const SCRIPT_UPGRADES: readonly ScriptUpgrade[] = [{ step: "finish_back", digests: [REPAIR_COUNT_GITFLOW_DIGEST] }];
const MARKER = "develop-tested";

function scripts(flow: Flow, ids: readonly string[]): (string | undefined)[] {
  return ids.map((id) => {
    const s = flow.steps.find((x) => x.id === id);
    return s && s.type === "shell" ? s.run : undefined;
  });
}

const digestOf = (runs: (string | undefined)[]): string => createHash("sha256").update(JSON.stringify(runs)).digest("hex");

/** The value with the keys of every object sorted and undefined members left out; arrays keep their order. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => canonical(x));
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (o[k] !== undefined) out[k] = canonical(o[k]);
    }
    return out;
  }
  return v;
}

/** sha256 of the canonical JSON of the steps `ids` without their `run` (null for a missing step): their routes, checks and flags. */
export function shapeOf(flow: Pick<Flow, "steps">, ids: readonly string[]): string {
  const parts = ids.map((id) => {
    const s = flow.steps.find((x) => x.id === id);
    if (!s) return null;
    const { run: _run, ...rest } = s as typeof s & { run?: unknown };
    return canonical(rest);
  });
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** The text that makes a saved flow refuse an unchecked push or an unsigned merge, or undefined when the flow is fine. */
export function gitflowRefusal(flow: Flow): string | undefined {
  if (flow.name !== "issue-gitflow") return undefined;
  const push = scripts(flow, DEVELOP_STEPS)[2];
  if (push !== undefined && !push.includes(MARKER)) {
    return "this run uses a copy of issue-gitflow that pushes develop without checking the tested commit, so it cannot be resumed. " +
      "Start a new run for the issue, or use the shipped issue-gitflow flow.";
  }
  // The runner upgrades first: a pre-signing set that is still here was customized and kept, and would merge unsigned.
  for (const set of ["develop", "main"] as const) {
    if (PRE_SIGNING_DIGESTS[set].includes(digestOf(scripts(flow, UPGRADE_STEPS[set])))) {
      return "this run uses a copy of issue-gitflow whose merge steps were changed and were made before commits were signed, so it cannot be resumed. " +
        "Start a new run for the issue, or use the shipped issue-gitflow flow.";
    }
  }
  return undefined;
}

/** True when the saved flow has steps of an earlier shipped issue-gitflow, and they were replaced (the caller saves the run). */
export function upgradeGitflowSteps(flow: Flow, builtinDir: string = flowDir("builtin", "")): boolean {
  if (flow.name !== "issue-gitflow") return false;
  const byScripts = UPGRADES.map((u) => ({ u, digest: digestOf(scripts(flow, u.steps)) })).filter((x) => x.u.digests.includes(x.digest));
  const dueScripts = SCRIPT_UPGRADES.filter((u) => u.digests.includes(digestOf(scripts(flow, [u.step]))));
  if (byScripts.length === 0 && dueScripts.length === 0) return false;
  let current: Flow;
  try {
    current = parseFlow(readFlowText(join(builtinDir, "issue-gitflow.yaml")));
  } catch {
    return false; // the shipped file cannot be read: leave the run as it is
  }
  // Only a copy whose fields are a shipped version too is replaced: a customized pass_if, route or on_success is kept.
  // The fields must be those shipped with these very scripts (the pair), or the current fields.
  const due = byScripts.filter(({ u, digest }) => {
    const shape = shapeOf(flow, u.steps);
    const shipped = SHIPPED_SHAPES[u.set].some((p) => p.shape === shape && p.digests.includes(digest));
    return shipped || shape === shapeOf(current, u.steps);
  }).map((x) => x.u);
  let changed = false;
  for (const u of due) changed = replaceSteps(flow, current, u.steps) || changed;
  // a whole-step upgrade above may already have brought the current script: the digest is then not due any more
  for (const u of dueScripts) {
    if (u.digests.includes(digestOf(scripts(flow, [u.step])))) changed = replaceScript(flow, current, u.step) || changed;
  }
  return changed;
}

/** Replaces only the `run` of one shell step with the current one. False when either step is missing or not a shell step. */
function replaceScript(flow: Flow, current: Flow, id: string): boolean {
  const saved = flow.steps.find((s) => s.id === id);
  const fresh = current.steps.find((s) => s.id === id);
  if (!saved || !fresh || saved.type !== "shell" || fresh.type !== "shell") return false;
  saved.run = fresh.run;
  return true;
}

function replaceSteps(flow: Flow, current: Flow, ids: readonly string[]): boolean {
  const fresh = ids.map((id) => current.steps.find((s) => s.id === id));
  if (fresh.some((s) => !s)) return false;
  // The current steps may jump to steps the saved flow does not have yet (wait_quiet_develop, wait_develop): they come along.
  const have = new Set(flow.steps.map((s) => s.id));
  const targets = new Set(fresh.flatMap((s) => (s!.type === "shell" ? (s!.routes ?? []).map((r) => r.goto) : [])));
  const added = current.steps.filter((s) => targets.has(s.id) && !have.has(s.id));
  flow.steps = flow.steps.flatMap((s) => {
    const i = ids.indexOf(s.id);
    if (i < 0) return [s];
    // New targets are jump-only, so their place does not change the order; they go behind the last replaced step.
    return [structuredClone(fresh[i]!), ...(i === ids.length - 1 ? structuredClone(added) : [])];
  });
  return true;
}
