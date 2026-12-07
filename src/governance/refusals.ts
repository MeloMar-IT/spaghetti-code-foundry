import { createHash } from "node:crypto";
import { z } from "zod";
import { isRefinementRun } from "../auth/run-owner.js";
import { loadConfig, type Config } from "../config.js";
import { readBreakGlass } from "../engine/policy-break-glass.js";
import { loadPolicyPacks, type PolicyDenied } from "../engine/policy-hooks.js";
import type { RunSummary } from "../engine/state.js";
import type { RefusalFacts } from "../next-step.js";
import { BASELINE_POLICY_ID } from "../policy/baseline.js";
import { layeredPackIds } from "../policy/compose.js";
import { autonomyRefuses, autonomyWhat, type AutonomyAction } from "./autonomy-rules.js";
import { limitingComponent, raiseCommand, runAutonomyAtStart } from "./run-autonomy.js";

/**
 * A refusal that would happen again on the next run (#922). The run that was refused keeps a `refused` field; whether it
 * still holds is worked out each time it is read, so nothing is stored beyond that field. Fail open: when it cannot be
 * told, nothing is held and nothing is resumed.
 */

const ACTIONS = ["agent-write", "repo-access", "push", "pull-request"] as const;
const OUTAGES = ["policy.unavailable", "policy.invalid"];
/** Baseline rules that look only at the setup, so the next run of the same watcher meets them again. */
const REPEATING_RULES = ["workspace-admin-only", "sandbox-required"];

const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const common = { step: z.string().max(1100).optional(), visit: z.number().int().min(1).optional(), at: z.string().max(40) };

export const RunRefusalSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("autonomy"), action: z.enum(ACTIONS), ...common }).strict(),
  z.object({ kind: z.literal("policy"), policy: name, reasonCode: name, rule: name.optional(), boundary: name, setup: name.optional(), ...common }).strict(),
]);
export type RunRefusal = z.infer<typeof RunRefusalSchema>;

/** The refusal of a run; undefined when there is none or it is not valid. */
export function refusalOf(run: { refused?: unknown }): RunRefusal | undefined {
  const r = RunRefusalSchema.safeParse(run.refused);
  return r.success ? r.data : undefined;
}

export interface RefusalCheck {
  /** Read only for a policy refusal. Default: the config file. */
  config?: () => Pick<Config, "policy" | "sandbox">;
  home?: string;
}

export type RefusalState = "same" | "changed" | "unknown";

const hex = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 16);
const setupOf = (c: Pick<Config, "policy" | "sandbox">): string => hex(JSON.stringify([c.policy ?? null, c.sandbox ?? null]));

/** Would the next run of this repository and flow be refused like this? `level` is the autonomy level as it is now. */
export function refusalState(repo: string, flow: string, r: RunRefusal, o: RefusalCheck = {}): { state: RefusalState; level?: string } {
  try {
    if (r.kind === "autonomy") {
      const now = runAutonomyAtStart({ githubRepo: repo, flow });
      if (now.problems.length) return { state: "unknown" };
      const level = now.autonomy.level;
      return { state: autonomyRefuses(level, r.action) ? "same" : "changed", level };
    }
    const config = (o.config ?? loadConfig)();
    if (OUTAGES.includes(r.reasonCode)) {
      if (r.policy === BASELINE_POLICY_ID) return { state: "unknown" };
      const ids = layeredPackIds({ mandatory: config.policy?.mandatory, repositories: config.policy?.repositories, packs: config.policy?.packs }, repo);
      if (!ids.some((p) => p.id === r.policy && p.layer === "mandatory")) return { state: "changed" };
      if (readBreakGlass(o.home).state === "active") return { state: "changed" };
      return { state: "problem" in loadPolicyPacks([r.policy], o.home)[0]! ? "same" : "changed" };
    }
    if (r.policy !== BASELINE_POLICY_ID || !r.rule || !REPEATING_RULES.includes(r.rule)) return { state: "unknown" };
    const enforced = (config.policy?.enforce ?? []) as readonly string[];
    return { state: enforced.includes(r.rule) && r.setup === setupOf(config) ? "same" : "changed" };
  } catch {
    return { state: "unknown" };
  }
}

type Where = { step: string; visit: number } | undefined;

/** The record of an autonomy refusal, only when the next run would meet it too. Never throws. */
export function autonomyRecord(run: { flow: string; vars?: Record<string, string> }, action: AutonomyAction, at?: Where): RunRefusal | undefined {
  const repo = run.vars?.github_repo;
  if (!repo) return undefined;
  const r: RunRefusal = { kind: "autonomy", action, ...at, at: new Date().toISOString() };
  return refusalState(repo, run.flow, r).state === "same" ? r : undefined;
}

/** The record of a policy refusal, only when the next run would meet it too. Never throws. */
export function policyRecord(run: { flow: string; vars?: Record<string, string> }, denied: PolicyDenied, config: Pick<Config, "policy" | "sandbox">, at?: Where, home?: string): RunRefusal | undefined {
  try {
    const repo = run.vars?.github_repo;
    const d = denied.decision;
    if (!repo || !d) return undefined;
    const parsed = RunRefusalSchema.safeParse({
      kind: "policy", policy: d.policy.id, reasonCode: d.reasonCode, boundary: d.boundary, ...(d.rule ? { rule: d.rule } : {}),
      ...(OUTAGES.includes(d.reasonCode) ? {} : { setup: setupOf(config) }), ...at, at: new Date().toISOString(),
    });
    if (!parsed.success) return undefined;
    return refusalState(repo, run.flow, parsed.data, { config: () => config, home }).state === "same" ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export interface ActiveRefusal {
  hash: string;
  repo: string;
  flow: string;
  /** Newest first. */
  runIds: string[];
  /** When the first of them ended. */
  since: string;
  facts: RefusalFacts;
}

const NEEDED: Record<AutonomyAction, string> = { "repo-access": "plan-only", "agent-write": "guarded-write", push: "delivery-handoff", "pull-request": "delivery-handoff" };

function factsOf(hash: string, repo: string, flow: string, r: RunRefusal, level: string | undefined, newest: string): RefusalFacts {
  if (r.kind === "autonomy") {
    const run = { flow, vars: { github_repo: repo } };
    const part = limitingComponent(run);
    const command = raiseCommand(run);
    const whose = part?.kind === "flows" ? `the flow ${flow}` : part?.kind === "repos" ? `the repository ${repo}` : "the repository or flow";
    return {
      hash, what: autonomyWhat(r.action), by: `the autonomy level ${level}`,
      change: `Raise the autonomy level of ${whose} to ${NEEDED[r.action]}`,
      ...(command ? { command } : {}),
      where: { label: "Autonomy page", url: part ? `#/autonomy?focus=${part.kind}:${encodeURIComponent(part.id)}` : "#/autonomy" },
    };
  }
  const outage = OUTAGES.includes(r.reasonCode);
  return {
    hash, what: `a run step at ${r.boundary}`, by: outage ? `the policy ${r.policy}, which cannot be used` : `the rule ${r.rule} of the policy ${r.policy}`,
    change: outage ? `Fix policies/${r.policy}.json in the data folder, or take ${r.policy} out of policy.mandatory in the config` : `Take ${r.rule} out of policy.enforce in the config, or change the setup it checks`,
    where: { label: "Run page", url: `#/runs/${newest}` },
  };
}

const ended = (r: RunSummary): string => r.finishedAt ?? r.startedAt;

/** Can this run's refusal still count at all? A policy rule depends on who runs, so only a watcher's own run counts for it. */
function counts(run: RunSummary, r: RunRefusal): boolean {
  if (run.status !== "failed" || run.archivedAt || run.localTest || !run.vars?.github_repo) return false;
  if (isRefinementRun(run.source) || run.source?.startsWith("eval")) return false;
  return r.kind === "autonomy" || OUTAGES.includes(r.reasonCode) || !!run.source?.startsWith("watcher ");
}

/** The refusals that still hold, one per repository, flow and cause. Only "same" holds. */
export function activeRefusals(runs: readonly RunSummary[], o: RefusalCheck = {}): ActiveRefusal[] {
  const states = new Map<string, ReturnType<typeof refusalState>>();
  const groups = new Map<string, { run: RunSummary; r: RunRefusal; level?: string }[]>();
  for (const run of runs) {
    const r = refusalOf(run);
    if (!r || !counts(run, r)) continue;
    const repo = run.vars.github_repo!;
    const cause = r.kind === "autonomy" ? `autonomy|${r.action}` : `policy|${r.policy}|${r.rule ?? r.reasonCode}|${r.setup ?? ""}`;
    const id = `${repo.toLowerCase()}|${run.flow}|${cause}`;
    const state = states.get(id) ?? states.set(id, refusalState(repo, run.flow, r, o)).get(id)!;
    if (state.state !== "same") continue;
    const key = `${id}|${state.level ?? ""}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push({ run, r, level: state.level });
  }
  return [...groups].map(([key, list]) => {
    list.sort((a, b) => ended(b.run).localeCompare(ended(a.run)));
    const { run, r, level } = list[0]!;
    const hash = hex(key);
    const repo = run.vars.github_repo!;
    return { hash, repo, flow: run.flow, runIds: list.map((x) => x.run.runId), since: ended(list.at(-1)!.run), facts: factsOf(hash, repo, run.flow, r, level, run.runId) };
  });
}

export const refusalFor = (list: readonly ActiveRefusal[], repo: string, flow: string): ActiveRefusal | undefined =>
  list.find((a) => a.flow === flow && a.repo.toLowerCase() === repo.toLowerCase());

/** The refusal of this run is over: what refused it now allows it, so the work may go on. */
export function refusalLifted(run: RunSummary, o: RefusalCheck = {}): boolean {
  const r = refusalOf(run);
  return !!r && counts(run, r) && refusalState(run.vars.github_repo!, run.flow, r, o).state === "changed";
}
