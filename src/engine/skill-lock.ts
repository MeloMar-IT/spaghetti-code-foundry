import { execFileSync } from "node:child_process";
import type { SkillsConfig } from "../config.js";
import { discoverSkills, findSkill, type SkillRegistry } from "../skills/registry.js";
import { workspaceSkillsDir } from "../home.js";
import { renderReviewPayload, renderSkillPayload, type PayloadSkill, type ReviewSkill, type SkillPayload } from "../skills/payload.js";
import type { StepSkillRole } from "../skills/schema.js";
import { flowSkillSource } from "../skills/run-plan.js";
import { isDerivedReliability, isRiskyStory, RELIABILITY_SKILL, withReliabilityEntry } from "../skills/reliability-rules.js";
import { CATALOGUE_ISSUE_STEP, catalogueTaskText } from "../skills/run-catalogue.js";
import type { RunSummary } from "./state.js";
import { assessSkills } from "../skills/unresolved.js";
import { draftSkillRequest, PLAN_PHASE_STEPS, planGateRecord, planSkillRequest, type SkillRequest } from "../skills/request.js";
import { resolveOptionsFrom, resolveSkills, type ResolveOptions, type SkillResolution } from "../skills/resolve.js";
import { CANONICAL_STOP_PREFIX } from "../skills/canonical-rules.js";
import { canonicalResolve, liveCanonicalDeps, type CanonicalDeps, type CanonicalResolved, type CanonicalSelectionRecord } from "../skills/run-canonical.js";
import {
  isLibraryFallbackCode, libraryLogLines, libraryPayloadFailures, payloadLimitsOf, planLibraryCopies, readLibraryChoices, withLibraryCopies, type LibraryChoicesRead, type LibraryUse,
} from "../skills/library-versions.js";
import { dataHome } from "../auth/store.js";
import { boundContainerGit, containerHeadCommit } from "../containers/run-git.js";
import { readProjectPinsAsync } from "../skills/project-pins.js";
import {
  archiveRunSkillLock, buildRunSkillLock, integrityReason, planHashOf, readRunSkillLock, runSkillLockNotes, runSkillLockReasons, runSkillLockSummary, verifyRunSkillLock, writeRunSkillLock,
  type RunSkillLock,
} from "../skills/run-lock.js";
import { checkSkillTools, type SessionTools, type SkillToolNeed, type ToolCheck } from "../skills/tool-policy.js";
import type { Engine } from "./execute.js";
import { gatherProvenance, startBlockProvenance } from "../evidence/provenance.js";
import { DRIVER_LOST } from "./run-driver.js";

// The skill lock of a run, made at the first agent step after a checked plan (or a plan record carried at plan_check) and verified before every agent session.
// A flow with skills.mode off has no lock; one with mode explicit locks the ids it names.
// The file <runDir>/skill-lock.json is the authority; summary.skillLock is a copy that is repaired from it.

export const SKILL_INTEGRITY_PREFIX = "skill integrity: ";
export const SKILL_BLOCKED_PREFIX = "skill selection is blocked: ";
export const SKILL_LOCK_CHANGED = "skill integrity: the skill lock of this run is missing or was changed";
const NOT_WRITTEN = "skill integrity: the skill lock of this run could not be written";

type Discover = (skills: SkillsConfig) => Pick<SkillRegistry, "skills" | "byKey" | "problems" | "lifecycle" | "revoked">;
/** What `ensure` hands back besides the verdict: the lock of the current plan and the registry it was checked against. */
interface EnsureOut {
  lock?: RunSkillLock;
  reg?: ReturnType<Discover>;
}
export interface SkillLockDeps {
  discover?: Discover;
  now?: Date;
  /** The commit of the workspace; default `git rev-parse HEAD` there. */
  commitOf?: (workdir: string) => string | undefined;
  /** Used instead of the live canonical dependencies (tests). */
  canonical?: CanonicalDeps;
  /** The owner's library choices; default: read from the data folder (tests). */
  libraryChoices?: LibraryChoicesRead;
}

/** The refusal for a resolution that is not ok. */
function notOk(resolution: SkillResolution): string {
  const bad = resolution.decisions.find((d) => d.mandatory && d.outcome === "rejected" && d.code !== "blocked") ?? resolution.decisions.find((d) => d.mandatory && d.outcome === "rejected");
  return resolution.policyErrors > 0 || !bad
    ? `${SKILL_BLOCKED_PREFIX}the skills.selection lists are not valid`
    : `${SKILL_BLOCKED_PREFIX}${bad.id} (${bad.code})`;
}

/** The refusal for a canonical stop text; its own prefix is not repeated. */
function blockedText(stop: string): string {
  return SKILL_BLOCKED_PREFIX + (stop.startsWith(CANONICAL_STOP_PREFIX) ? stop.slice(CANONICAL_STOP_PREFIX.length) : stop);
}

function canonicalDepsOf(engine: Pick<Engine, "summary" | "config">, deps: SkillLockDeps): CanonicalDeps | undefined {
  return (
    deps.canonical ??
    liveCanonicalDeps({ config: engine.config, workdir: engine.summary.workdir, home: dataHome(), repository: engine.summary.vars?.github_repo || undefined, now: deps.now })
  );
}

export function headCommit(workdir: string): string | undefined {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workdir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The git facts the skill session of a run in a container needs (#1469), read through the container first and handed in as the
 * `deps` hooks: the commit of the workspace and, for exclusive capabilities, the project pins. `{}` without a container, without a
 * workspace folder and for a flow with skills off. Never rejects.
 */
export async function skillDepsInContainer(engine: Pick<Engine, "summary" | "config" | "container" | "signal">): Promise<SkillLockDeps> {
  const { container } = engine;
  const workdir = engine.summary.workdir;
  if (!container || !workdir || flowSkillSource(engine.summary.flowDef).mode === "off") return {};
  const commit = await containerHeadCommit(container, workdir, engine.signal);
  const deps: SkillLockDeps = { commitOf: () => commit };
  if (engine.config.skills.selection.exclusive.length > 0) {
    const pins = await readProjectPinsAsync(boundContainerGit(container, workdir, engine.signal));
    const canonical = liveCanonicalDeps({ config: engine.config, workdir, home: dataHome(), repository: engine.summary.vars?.github_repo || undefined }, { readPins: () => pins });
    if (canonical) deps.canonical = canonical;
  }
  return deps;
}

/** The story a run is about: its task and its issue text (the output of the issue step), cut for ranking. */
export function storyText(s: Pick<RunSummary, "task" | "history">): string {
  const issue = [...(s.history ?? [])].reverse().find((r) => r.id === CATALOGUE_ISSUE_STEP && !r.parent)?.output;
  return catalogueTaskText(s.task, issue);
}

/**
 * The request with the reliability checklist, when the story is risky and the checklist resolves after every other requested skill
 * without pushing one out. Otherwise the request as it is: the administrator's excludes, pins and budgets decide.
 */
function addReliability(engine: Pick<Engine, "summary" | "log">, request: SkillRequest, risky: boolean, reg: ReturnType<Discover>, opts: ResolveOptions): SkillRequest {
  if (!risky || request.skills.some((s) => s.id === RELIABILITY_SKILL)) return request;
  const more = withReliabilityEntry(request);
  if (more === request) return request;
  const ids = request.skills.map((i) => i.id);
  const before = resolveSkills(reg, ids, opts);
  const after = resolveSkills(reg, [...ids, RELIABILITY_SKILL], { ...opts, later: [RELIABILITY_SKILL] });
  const got = new Set(after.selected.map((x) => x.id));
  if (!after.ok || !got.has(RELIABILITY_SKILL) || before.selected.some((x) => !got.has(x.id))) {
    const why = after.decisions.find((d) => d.id === RELIABILITY_SKILL && d.outcome === "rejected")?.code;
    if (why && why !== "unknown") engine.log(`    ! skill lock: ${RELIABILITY_SKILL} not added to this risky story: ${why}`);
    return request;
  }
  return more;
}

/**
 * The request a plan or a carry gives, with the checklist decided. An entry the Foundry added when the plan was written (see writeRecord
 * in plan-carry.ts) is treated as optional again here, so it can be dropped by the registry, the administrator or a budget.
 * The story is judged again from the plan text (gate) and the run's own story (carry), so a plan without its text still counts.
 */
function riskRequest(engine: Pick<Engine, "summary" | "log">, asked: SkillRequest | undefined, planOutput: string, reg: ReturnType<Discover>, opts: ResolveOptions): SkillRequest {
  const plain: SkillRequest = { version: 1, skills: (asked?.skills ?? []).filter((s) => !isDerivedReliability(s)) };
  const derived = asked?.skills.some(isDerivedReliability) ?? false;
  const risky = derived || isRiskyStory(storyText(engine.summary), planOutput, plain);
  return addReliability(engine, plain, risky, reg, opts);
}

interface LibrarySelect {
  picked: CanonicalResolved;
  /** The library record of the final round; empty without a choice. */
  uses: LibraryUse[];
  /** The ids asked for, with the library copies that stayed in. */
  ids: string[];
  choices: LibraryChoicesRead;
}

/**
 * The selection of a request: plain or canonical, with the owner's library copies of built-in skills swapped in where they keep every
 * slot the built-in selection had (#2179). Without a choice this is exactly the one selection it was before.
 */
function selectSkills(
  engine: Pick<Engine, "config">,
  reg: ReturnType<Discover>,
  ids: readonly string[],
  opts: ResolveOptions,
  canon: CanonicalDeps | undefined,
  deps: SkillLockDeps,
): LibrarySelect {
  const skills = engine.config.skills;
  const choices = deps.libraryChoices ?? readLibraryChoices({ home: dataHome() });
  const plan = planLibraryCopies(reg, ids, { choices, repository: skills.authoring.repository, tools: skills.tools, opts });
  const round = (roundIds: string[], include: string[]): CanonicalResolved => {
    const o = { ...opts, include };
    if (canon) return canonicalResolve({ reg, ids: roundIds, opts: o, deps: canon });
    const resolution = resolveSkills(reg, roundIds, o);
    return resolution.ok ? { resolution, dropped: [], record: [] } : { notOk: resolution };
  };
  const copies = new Map([...plan.swaps].map(([copy, builtin]) => [copy, { review: findSkill(reg, builtin)?.pkg.review !== undefined, builtin }] as const));
  const limits = payloadLimitsOf(skills);
  const out = withLibraryCopies(reg, plan, {
    round,
    selectedOf: (r) => ("resolution" in r ? r.resolution.selected : undefined),
    codeOf: (r, id) => {
      if ("resolution" in r && r.dropped.includes(id)) return "not-canonical";
      const res = "resolution" in r ? r.resolution : "notOk" in r ? r.notOk : undefined;
      const code = res?.decisions.find((d) => d.id === id && d.outcome === "rejected")?.code;
      return isLibraryFallbackCode(code) ? code : undefined;
    },
    payloadFailures: copies.size
      ? (r, base) =>
          "resolution" in r
            ? libraryPayloadFailures(reg, r.resolution.selected, copies, limits, "resolution" in base ? base.resolution.selected : undefined)
            : []
      : undefined,
  });
  return { picked: out.result, uses: out.uses, ids: out.ids, choices };
}

/** The log lines of the library swap: the uses, and one line when the choices file cannot be read. */
function libraryLines(sel: LibrarySelect, prefix: string): string[] {
  const lines = libraryLogLines(sel.uses, prefix);
  if (sel.choices.state === "unreadable") {
    lines.unshift(`    ! ${prefix}: the choices file ${sel.choices.reason}; built-in skills are used [choices-unreadable]`);
  }
  return lines;
}

/** Undefined: go on. A string: the reason the agent session must not start. Synchronous; never throws. */
export function ensureSkillLock(engine: LockEngine, deps: SkillLockDeps = {}): string | undefined {
  try {
    return ensure(engine, deps);
  } catch {
    return NOT_WRITTEN;
  }
}

function verifyLock(engine: Pick<Engine, "config" | "log">, lock: RunSkillLock, discover: Discover, out?: EnsureOut): string | undefined {
  if (lock.skills.length === 0) {
    if (out) out.lock = lock;
    return undefined;
  }
  const reg = discover(engine.config.skills);
  const problems = verifyRunSkillLock(lock, reg);
  for (const p of problems) engine.log(`    ! ${integrityReason(p)}`);
  if (problems.length) {
    // The reason text of the administrator goes to the log only, never into the stop reason.
    for (const n of runSkillLockReasons(lock, reg)) engine.log(`    ! ${n}`);
    return integrityReason(problems[0]!);
  }
  for (const n of runSkillLockNotes(lock, reg)) engine.log(`    ! ${n}`);
  if (out) {
    out.lock = lock;
    out.reg = reg;
  }
  engine.log(`    · skill lock: verified ${lock.skills.length} skill${lock.skills.length === 1 ? "" : "s"}`);
  return undefined;
}

/** What the lock needs of the engine. `evidence`, `policy` and `container` only say what the setup event (`run.provenance`) records when the lock is written. */
type LockEngine = Pick<Engine, "summary" | "config" | "log" | "save"> & Partial<Pick<Engine, "evidence" | "policy" | "container" | "claudeBin" | "codexBin">>;

function ensure(engine: LockEngine, deps: SkillLockDeps, out?: EnsureOut): string | undefined {
  const s = engine.summary;
  const src = flowSkillSource(s.flowDef);
  if (src.mode === "off") return undefined;
  const gate = src.mode === "explicit" ? undefined : planGateRecord({ history: s.history ?? [], flowDef: s.flowDef });
  // An explicit flow was checked with the repository in view (run-plan); locking and verifying see the same registry.
  const repo = src.mode === "explicit" ? { repo: s.workdir ?? s.repo } : {};
  const discover: Discover = deps.discover ?? ((skills) => discoverSkills(skills, { ...repo, skillsDir: workspaceSkillsDir(s.workspace) }));
  const read = readRunSkillLock(s.runDir);
  const kept = s.skillLock;

  const carry = gate || src.mode === "explicit" ? undefined : s.skillCarry;

  // No current gate and no carry (no plan yet, or being planned again): nothing is made, but a lock that exists is still verified.
  if (!gate && !carry && src.mode !== "explicit") {
    if (!read.ok) return read.reason === "missing" && !kept ? undefined : SKILL_LOCK_CHANGED;
    if (read.lock.runId !== s.runId || (kept && kept.planHash === read.lock.planHash && kept.lockDigest !== read.lockDigest)) return SKILL_LOCK_CHANGED;
    return verifyLock(engine, read.lock, discover);
  }
  const planHash = src.mode === "explicit" ? src.planHash : gate ? planHashOf(gate.output) : carry!.lockHash;

  if (read.ok && read.lock.planHash === planHash) {
    // The lock of this plan: it is never resolved again. A summary of this plan must match the file exactly;
    // only a missing summary or one of an older plan (a crash between the two writes) is made again from the file.
    if (read.lock.runId !== s.runId) return SKILL_LOCK_CHANGED;
    if (kept && kept.planHash === planHash && kept.lockDigest !== read.lockDigest) return SKILL_LOCK_CHANGED;
    const want = runSkillLockSummary(read.lock, read.lockDigest);
    // A decision of an older plan is removed; it is never ranked again.
    const staleSelection = s.skillSelection !== undefined && s.skillSelection.planHash !== planHash;
    if (staleSelection) delete s.skillSelection;
    const staleLibrary = s.skillLibrary !== undefined && s.skillLibrary.planHash !== planHash;
    if (staleLibrary) delete s.skillLibrary;
    const stale = staleSelection || staleLibrary;
    if (JSON.stringify(kept) !== JSON.stringify(want)) {
      if (kept) engine.log("    · skill lock: the summary in run.json was of an older plan; it was made again from the lock file");
      s.skillLock = want;
      engine.save();
    } else if (stale) {
      engine.save();
    }
    return verifyLock(engine, read.lock, discover, out);
  }
  // A lock of an earlier plan, or none: a new one may be made only when the run really planned again (or never locked).
  if (read.ok) {
    if (!kept || kept.planHash !== read.lock.planHash || kept.lockDigest !== read.lockDigest) return SKILL_LOCK_CHANGED;
  } else if (read.reason !== "missing") {
    return SKILL_LOCK_CHANGED;
  } else if (kept && kept.planHash === planHash) {
    return SKILL_LOCK_CHANGED; // this plan was locked and the file is gone
  }

  // Make the lock.
  try {
    const asked = src.mode === "explicit" ? src.request : gate ? planSkillRequest({ history: s.history, flowDef: s.flowDef }) : carry!.request;
    // A plan without a request line still gets the reliability checklist when the story is risky.
    if (!asked && !gate) return undefined;
    const reg = discover(engine.config.skills);
    const opts = { role: "coder" as const, ...resolveOptionsFrom(engine.config.skills) };
    // An explicit flow names its skills itself.
    const request = src.mode === "explicit" ? asked! : riskRequest(engine, asked, gate?.output ?? "", reg, opts);
    if (!asked && request.skills.length === 0) return undefined;
    const ids = request.skills.map((i) => i.id);
    // Exclusive capabilities: only the canonical provider is locked. A tie or a bad owner choice refuses.
    const sel = selectSkills(engine, reg, ids, opts, canonicalDepsOf(engine, deps), deps);
    const picked = sel.picked;
    if ("blocked" in picked) return blockedText(picked.blocked);
    if ("notOk" in picked) return notOk(picked.notOk);
    for (const id of picked.dropped) engine.log(`    · skill lock: ${id} left out: not-canonical`);
    const resolution = picked.resolution;
    const record: CanonicalSelectionRecord[] | undefined = picked.record.length ? picked.record : undefined;
    // The chosen library copies that stayed in: the lock item of a swapped id names the copy (reason and evidence carry over).
    const copyOf = new Map(ids.map((id, n) => [id, sel.ids[n] ?? id] as const));
    const lockRequest: SkillRequest = { ...request, skills: request.skills.map((i) => ({ ...i, id: copyOf.get(i.id) ?? i.id })) };
    // An explicit flow was checked at its start (and a carry at plan_check) under skills.unresolved; what the registry gives now must pass that policy again.
    if ((src.mode === "explicit" || !!carry) && resolution.decisions.some((d) => d.outcome === "rejected")) {
      const plan = assessSkills(resolution, reg, engine.config.skills.unresolved);
      if (plan.action === "stop") return plan.reason;
    }
    for (const d of resolution.decisions) if (d.outcome === "rejected" && !d.mandatory) engine.log(`    · skill lock: ${d.id} left out: ${d.code}`);
    const commit = (deps.commitOf ?? headCommit)(s.workdir ?? "") ?? undefined;
    const built = buildRunSkillLock({
      runId: s.runId,
      resolution,
      request: lockRequest,
      sourceOf: (id, version) => {
        const k = reg.byKey.get(`${id}@${version}`)?.source;
        return k === "builtin" || k === "catalogue" ? k : "admin";
      },
      categoryOf: (id, version) => reg.byKey.get(`${id}@${version}`)?.pkg.category,
      planHash,
      commit: s.workdir ? commit : undefined,
      now: deps.now,
    });
    // The decision is saved before the lock file and keyed by the plan: a crash between the writes leaves a decision that is
    // either of this plan (kept) or of an older one (removed when the lock is repaired from the file).
    const hadSelection = s.skillSelection !== undefined;
    if (record) s.skillSelection = { planHash, canonical: record };
    else delete s.skillSelection;
    // The library record follows the same rule: keyed by the plan, saved before the lock file, absent without a choice.
    const hadLibrary = s.skillLibrary !== undefined;
    if (sel.uses.length) s.skillLibrary = { planHash, uses: sel.uses };
    else delete s.skillLibrary;
    if (record || hadSelection || sel.uses.length || hadLibrary) engine.save();
    // the lock of the earlier plan is kept; when it cannot be, no new lock is written (the catch below refuses)
    if (read.ok) engine.log(`    · skill lock: the lock of the earlier plan is kept as ${archiveRunSkillLock(s.runDir)}`);
    const { lockDigest } = writeRunSkillLock(s.runDir, built);
    s.skillLock = runSkillLockSummary(built, lockDigest);
    engine.save();
    // the lock this run uses was made or replaced: the setup is recorded again with its hash (#2108); never throws
    // the block folders are checked again in the background; until that has finished, `blocks` is "unknown" rather than a stale list (#2160)
    startBlockProvenance(s.repo);
    engine.evidence?.provenance(gatherProvenance(s, { inContainer: engine.container !== undefined, claudeBin: engine.claudeBin, codexBin: engine.codexBin, cwd: s.workdir, ...(engine.policy ? { policy: engine.policy } : {}) }));
    engine.log(
      built.skills.length === 0
        ? "    · skill lock: no skills"
        : `    · skill lock: ${built.skills.map((k) => `${k.id}@${k.version}`).join(", ")} (about ${built.estimatedTokens} tokens)`,
    );
    for (const line of libraryLines(sel, "skill library")) engine.log(line);
    for (const n of runSkillLockNotes(built, reg)) engine.log(`    ! ${n}`);
    if (out) {
      out.lock = built;
      out.reg = reg;
    }
    return undefined;
  } catch {
    return NOT_WRITTEN;
  }
}

export type SkillSession =
  | { refused: string }
  /** `draft`: The block is for a draft plan under review; the run has no lock for it. */
  | { payload?: SkillPayload; draft?: true; tools?: ToolCheck };

type SessionEngine = LockEngine & Pick<Engine, "lost">;

/** The payload skills of a lock; a package that is gone is an integrity refusal. */
function lockList(lock: RunSkillLock, reg: EnsureOut["reg"]): PayloadSkill[] | { refused: string } {
  const list: PayloadSkill[] = [];
  for (const e of lock.skills) {
    const key = `${e.id}@${e.version}`;
    const pkg = reg?.byKey.get(key)?.pkg;
    if (!pkg) return { refused: integrityReason({ key, code: "missing", expected: e.digest }) };
    list.push({ id: e.id, version: e.version, digest: e.digest, selection: e.selection, requiredBy: e.requiredBy, description: pkg.description, instructions: pkg.instructions });
  }
  return list;
}

/** Plan review, before any lock: the skills the draft plan asks for, if they resolve. Never throws; undefined when the line cannot be used. */
function draftList(engine: SessionEngine, reg: ReturnType<Discover>, deps: SkillLockDeps): PayloadSkill[] | { refused: string } | undefined {
  const none = (why: string) => (engine.log(`    · review context: none (${why})`), undefined);
  try {
    const history = engine.summary.history ?? [];
    const asked = draftSkillRequest({ history });
    const plan = [...history].reverse().find((r) => !r.parent && PLAN_PHASE_STEPS.has(r.id));
    if (plan?.id !== "plan" || !plan.ok) return undefined;
    const opts = { role: "coder" as const, ...resolveOptionsFrom(engine.config.skills) };
    const request = riskRequest(engine, asked, plan.output, reg, opts);
    if (request.skills.length === 0) return undefined;
    const ids = request.skills.map((i) => i.id);
    // The same canonical check as the lock: a tie or a bad owner choice refuses, a requested loser is left out.
    const sel = selectSkills(engine, reg, ids, opts, canonicalDepsOf(engine, deps), deps);
    const picked = sel.picked;
    if ("blocked" in picked) return { refused: blockedText(picked.blocked) };
    if ("notOk" in picked) return none("the draft skill request cannot be used");
    for (const id of picked.dropped) engine.log(`    · review context: ${id} left out: not-canonical`);
    const resolution = picked.resolution;
    for (const line of libraryLines(sel, "review context")) engine.log(line);
    for (const d of resolution.decisions) if (d.outcome === "rejected") engine.log(`    · review context: ${d.id} left out: ${d.code}`);
    const list: PayloadSkill[] = [];
    for (const s of resolution.selected) {
      const pkg = reg.byKey.get(`${s.id}@${s.version}`)?.pkg;
      if (!pkg) return none("the draft skill request cannot be used");
      list.push({ id: s.id, version: s.version, digest: pkg.digest, selection: s.reason, requiredBy: s.requiredBy ?? [], description: pkg.description, instructions: pkg.instructions });
    }
    return list;
  } catch {
    return none("the draft skill request cannot be used");
  }
}

/** The compact review block for a coding list: only skills that were loaded for coding, may review and have a REVIEW.md. */
function reviewSession(engine: SessionEngine, list: PayloadSkill[], reg: ReturnType<Discover>): SkillSession {
  const { selection, review } = engine.config.skills;
  const coding = renderSkillPayload(list, { maxTokens: selection.max_tokens });
  const eligible: ReviewSkill[] = [];
  for (const key of coding.loaded) {
    const pkg = reg.byKey.get(key)?.pkg;
    const s = list.find((x) => `${x.id}@${x.version}` === key);
    if (!pkg || !s || !pkg.review) continue;
    if (pkg.roles.length && !pkg.roles.includes("reviewer")) continue;
    eligible.push({ id: s.id, version: s.version, digest: s.digest, description: pkg.description, review: pkg.review });
  }
  const payload = renderReviewPayload(eligible, {
    maxTokens: Math.min(review.max_tokens, selection.max_tokens),
    maxSkillTokens: review.max_skill_tokens,
    below: coding.estimatedTokens,
  });
  for (const k of payload.omitted) engine.log(`    ! review context: ${k} left out: over budget`);
  for (const c of payload.collapsed ?? []) engine.log(`    · review context: ${c.key} has the same text as ${c.into}; loaded once`);
  if (payload.loaded.length) engine.log(`    · review context: ${payload.loaded.join(", ")} (${payload.bytes} bytes, about ${payload.estimatedTokens} tokens)`);
  return payload.loaded.length || payload.omitted.length ? { payload } : {};
}

/**
 * The skill check before a session of this agent, plus the payload: the coder gets the lock of the current plan,
 * a reviewer gets the compact review checks of the same skills, on both agents. A block from a draft plan is marked `draft`.
 * With `tools` (a Claude coder session) the locked skills are also checked against the policy and what the step gives; `tools` in the result is that check.
 * Synchronous; never throws.
 */
export function skillSession(engine: SessionEngine, deps: SkillLockDeps = {}, role: StepSkillRole = "coder", block = true, tools?: SessionTools): SkillSession {
  try {
    // no session for a driver that lost the run: it would also write the skill lock of the run it lost
    if (engine.lost?.()) return { refused: DRIVER_LOST };
    if (flowSkillSource(engine.summary.flowDef).mode === "off") return {};
    // A step with `skills: off` (block = false) still has the lock made or verified, but gets no skill block.
    if (!block) {
      const r = ensureSkillLock(engine, deps);
      return r ? { refused: r } : {};
    }
    const out: EnsureOut = {};
    const refused = ensure(engine, deps, out);
    if (refused) return { refused };
    if (role === "reviewer") {
      let list: PayloadSkill[] | { refused: string } | undefined;
      let reg = out.reg;
      let draft = false;
      if (out.lock) list = lockList(out.lock, out.reg);
      else if (!planGateRecord({ history: engine.summary.history ?? [], flowDef: engine.summary.flowDef })) {
        reg = (deps.discover ?? ((skills) => discoverSkills(skills, { skillsDir: workspaceSkillsDir(engine.summary.workspace) })))(engine.config.skills);
        list = draftList(engine, reg, deps);
        draft = true;
      }
      if (!list || !reg) return {};
      if ("refused" in list) return list;
      if (!list.length) return {};
      const rs = reviewSession(engine, list, reg);
      return draft && "payload" in rs ? { ...rs, draft: true } : rs;
    }
    if (!out.lock) return {};
    const list = lockList(out.lock, out.reg);
    if ("refused" in list) return list;
    let check: ToolCheck | undefined;
    let usable = list;
    if (tools && list.length > 0) {
      const needs: SkillToolNeed[] = out.lock.skills.map((e) => {
        const key = `${e.id}@${e.version}`;
        return { key, id: e.id, selection: e.selection, requiredBy: e.requiredBy, pkg: out.reg!.byKey.get(key)!.pkg };
      });
      check = checkSkillTools(needs, tools.capabilities, engine.config.skills.tools, "session");
      if (check.action === "stop") return { refused: check.reason! };
      for (const l of check.leftOut) {
        const via = l.via ? ` (with ${l.via})` : "";
        engine.log(
          l.code === "tool-not-in-step"
            ? `    · skill tools: ${l.key} not loaded in this step [${l.code}]${via}`
            : `    ! skill tools: ${l.key} left out [${l.code}]${via}`,
        );
      }
      const gone = new Set(check.leftOut.map((l) => l.key));
      usable = list.filter((s) => !gone.has(`${s.id}@${s.version}`));
    }
    const payload = renderSkillPayload(usable, { maxTokens: engine.config.skills.selection.max_tokens });
    if (payload.blocked) return { refused: `${SKILL_BLOCKED_PREFIX}${payload.blocked} does not fit the skill context budget (skills.selection.max_tokens)` };
    for (const k of payload.omitted) engine.log(`    ! skill context: ${k} left out: over budget`);
    for (const c of payload.collapsed ?? []) engine.log(`    · skill context: ${c.key} has the same text as ${c.into}; loaded once`);
    return check ? { payload, tools: check } : { payload };
  } catch {
    return { refused: NOT_WRITTEN };
  }
}
