import { join } from "node:path";
import type { RunSummary } from "../engine/state.js";
import type { ArtifactRef, ModelIdentity, StepIdentity } from "../evidence/identity.js";
import { readEvidenceChain, splitEvidenceLines } from "../evidence/chain.js";
import { readRunEvidence } from "../evidence/parse.js";
import type { EvidenceEvent, RunEvidence } from "../evidence/schema.js";
import { evidenceIncomplete, readPlainBytes } from "../evidence/stream.js";
import { tagsOfCommits } from "../release/commit-tag.js";
import { groupPolicyDecisions, type PolicyDecisionList } from "../policy/explain.js";
import { verifyRunEvidence, type VerifiedFile, type VerifyResult } from "../evidence/verify.js";
import { EVIDENCE_EVENTS_FILE, EVIDENCE_MANIFEST_FILE } from "../evidence/version.js";
import { hidePaths } from "./user-view.js";

/**
 * The evidence of a run as `GET /api/runs/:id/evidence` answers it.
 *
 * It holds what the manifest says, whether the evidence still verifies, and the references of the files the manifest
 * names (a path inside the run folder, a hash, a size). It never holds the content of a file: the changes and the
 * transcripts of a run are read through their own routes, with their own rules.
 * A user gets less than an administrator: no models and no policies (the setup of the Foundry), and no account ids.
 */

export type EvidenceArtifact = ArtifactRef & { state?: VerifiedFile["state"] };

export interface RunEvidenceView {
  runId: string;
  /** `not_available`: the run has no manifest that can be read (it is older than evidence, has not ended, or its evidence stopped or was removed). */
  state: "available" | "not_available";
  /** Why there is no manifest, in one or two sentences. Only with `not_available`. */
  reason?: string;
  verification: Pick<VerifyResult, "status" | "verified" | "explanation" | "checks" | "missingOptional"> & { failure?: VerifyResult["failure"] };
  /** A user: without `models` and `policies`, and with the kind of who approved but no id. */
  manifest?: Omit<RunEvidence, "models" | "policies" | "approvals"> & { models?: RunEvidence["models"]; policies?: RunEvidence["policies"]; approvals: { step: unknown; time: string; decision: string; by: { kind: string; id?: string } }[] };
  /** The files the manifest names, the diff last; `state` says what the verifier found for each. */
  artifacts: EvidenceArtifact[];
  /** The release tag of the commits the manifest names (`git.base`, `git.final`), by commit id; read from the local checkout, never from GitHub. Only commits that have a tag are here. */
  tags?: Record<string, string>;
  /** Why actions were allowed, warned, denied or sent for approval. Repeated identical decisions are grouped, with their count and times. */
  policyDecisions: PolicyDecisionList;
  /** The model of each agent step end (#2109). Administrators only: the models are Foundry setup. Absent without events. */
  stepModels?: StepModels;
}

const noDecisions = (complete: boolean): PolicyDecisionList => ({ groups: [], total: 0, omittedGroups: 0, complete });

/** True when the verifier failed on the events (missing, cut, changed) or the stream stopped. */
const eventsFailed = (v: RunEvidenceView["verification"]) =>
  v.status === "failed" && v.failure !== undefined && (v.failure.code === "incomplete" || v.failure.check === "events" || v.failure.check === "chain" || v.failure.check === "terminal");

/** What the events file gives: the events that can be read, and whether the whole chain was read. */
interface ChainRead {
  events: readonly EvidenceEvent[];
  complete: boolean;
}

/** The events of the part of the chain that can be read, read once. Undefined: there is no events file. Throws on an unreadable file. */
function readChainOf(runDir: string, runId: string, verification: RunEvidenceView["verification"]): ChainRead | undefined {
  const bytes = readPlainBytes(join(runDir, EVIDENCE_EVENTS_FILE));
  if (!bytes) return undefined;
  const { lines, tail } = splitEvidenceLines(bytes.toString("utf8"));
  const read = readEvidenceChain(lines, runId);
  return { events: read.events, complete: read.ok && tail === "" && !evidenceIncomplete(runDir) && !eventsFailed(verification) };
}

/** The policy decisions of the events, from the part of the chain that can be read. Never throws. */
function policyDecisionsOf(chain: ChainRead | undefined, admin: boolean, verification: RunEvidenceView["verification"]): PolicyDecisionList {
  // no events: a run older than evidence has nothing to show; a manifest without events, or a marker, means they are lost
  if (!chain) return noDecisions(verification.status === "absent");
  const items = chain.events.flatMap((e) => (e.type === "policy.decided" ? [{ decision: e.decision, ...(e.step ? { step: e.step } : {}) }] : []));
  return { ...groupPolicyDecisions(items, { admin }), complete: chain.complete };
}

/** What a reader shows for a fact that an older Foundry did not write (#2109). */
export const NOT_RECORDED = "not recorded";
/** The most step ends `stepModels` lists. */
export const STEP_MODELS_MAX = 200;

/** One agent step end: the model it asked for, the one the agent reported, why it was picked and the image it ran in. */
export interface StepModelLine {
  step: StepIdentity;
  outcome: "completed" | "failed";
  requested: ModelIdentity;
  /** The model id, "unknown" (the agent reported none), or "not recorded" (an older Foundry). */
  reported: string;
  /** A pick, or "not recorded". */
  pick: string;
  /** The first 12 characters of the image id, "none" (the step ran on the host) or "not recorded". */
  image: string;
}
export interface StepModels {
  lines: StepModelLine[];
  omitted: number;
}

/** The agent step ends of the events, oldest first, at most `max`. Pure. */
export function stepModelsOf(events: readonly EvidenceEvent[], max = STEP_MODELS_MAX): StepModels {
  const all: StepModelLine[] = [];
  for (const e of events) {
    if ((e.type !== "step.completed" && e.type !== "step.failed") || !e.model) continue;
    // a step end with a model but no reported model comes from an older Foundry: it wrote none of the three facts
    const old = e.reportedModel === undefined;
    all.push({
      step: e.step,
      outcome: e.type === "step.completed" ? "completed" : "failed",
      requested: e.model,
      reported: e.reportedModel ?? NOT_RECORDED,
      pick: e.pick ?? NOT_RECORDED,
      image: e.containerImage ? e.containerImage.slice(0, 12) : old ? NOT_RECORDED : "none",
    });
  }
  return { lines: all.slice(0, max), omitted: Math.max(0, all.length - max) };
}

const UNREADABLE = "The evidence of this run cannot be read.";

function manifestFor(m: RunEvidence, admin: boolean): NonNullable<RunEvidenceView["manifest"]> {
  if (admin) return m;
  const { models: _models, policies: _policies, approvals, ...rest } = m;
  return { ...rest, approvals: approvals.map((a) => ({ step: a.step, time: a.time, decision: a.decision, by: { kind: a.by.kind } })) };
}

/** Never throws: a run whose evidence cannot be read answers `not_available`. */
export function runEvidenceView(s: Pick<RunSummary, "runId" | "runDir" | "workdir" | "repo">, admin: boolean): RunEvidenceView {
  const none = (reason: string, verification?: RunEvidenceView["verification"], decisions?: PolicyDecisionList): RunEvidenceView => ({
    runId: s.runId,
    state: "not_available",
    reason,
    verification: verification ?? { status: "failed", verified: false, explanation: reason, checks: [], missingOptional: [] },
    artifacts: [],
    policyDecisions: decisions ?? noDecisions(false),
  });
  try {
    const v = verifyRunEvidence(s.runDir, s.runId);
    const verification: RunEvidenceView["verification"] = { status: v.status, verified: v.verified, explanation: v.explanation, checks: v.checks, missingOptional: v.missingOptional, ...(v.failure ? { failure: v.failure } : {}) };
    const read = readRunEvidence(readPlainBytes(join(s.runDir, EVIDENCE_MANIFEST_FILE))?.toString("utf8"));
    // a manifest of another run (a copied file) is not this run's evidence
    let chain: ChainRead | undefined;
    let chainFailed = false;
    try {
      chain = readChainOf(s.runDir, s.runId, verification);
    } catch {
      chainFailed = true;
    }
    const policyDecisions = chainFailed ? noDecisions(false) : policyDecisionsOf(chain, admin, verification);
    // the models of the steps are Foundry setup: administrators only
    const stepModels = admin && chain ? stepModelsOf(chain.events) : undefined;
    const view = read.state !== "ok" || read.evidence.runId !== s.runId ? { ...none(v.explanation || UNREADABLE, verification, policyDecisions), ...(stepModels ? { stepModels } : {}) } : (() => {
      const m = read.evidence;
      const found = new Map(v.files.map((f) => [f.path, f.state]));
      const artifacts = [...m.artifacts, ...(m.diff ? [m.diff] : [])].map((a) => ({ ...a, ...(found.has(a.path) ? { state: found.get(a.path)! } : {}) }));
      const tags = tagsOfCommits(s.workdir || s.repo || s.runDir, [m.git?.base, m.git?.final]);
      return { runId: s.runId, state: "available" as const, verification, manifest: manifestFor(m, admin), artifacts, ...(Object.keys(tags).length ? { tags } : {}), policyDecisions, ...(stepModels ? { stepModels } : {}) };
    })();
    // the manifest holds only paths inside the run folder; the folders of this machine are taken out all the same
    return admin ? view : hidePaths(view, s);
  } catch {
    return none(UNREADABLE);
  }
}
