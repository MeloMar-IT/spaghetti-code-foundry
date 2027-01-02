import { z } from "zod";
import {
  ActorSchema, ApprovalSchema, ArtifactRefSchema, CommitSchema, GitIdentitySchema, ModelIdentitySchema, PolicyIdentitySchema, PullRequestIdentitySchema,
  MODEL_PICKS, ReasonCodeSchema, ReportedModelSchema, RepositorySchema, RunIdSchema, Sha256Schema, StepIdentitySchema, StepIdSchema, TestResultSchema, TimeSchema, ToolIdentitySchema,
} from "./identity.js";
import { CREDENTIALS, OUTCOMES, PolicyDecisionSchema } from "../policy/schema.js";
import { REPO_EVIDENCE_OPERATIONS, REPO_OUTCOMES, REPO_REFUSALS } from "../engine/repo-request.js";
import { EXCESS_FIELDS } from "../tool-profile/resolve.js";
import { OPERATIONS, TOOL_KINDS, ToolProfileRefSchema } from "../tool-profile/schema.js";
import { FIT_OUTCOMES, FIT_RESTRICTIONS, HELD_BY, PROFILE_SOURCES, UNREADABLE } from "../tool-profile/session.js";
import { AGENTS } from "../flow/schema.js";
import { CONTEXT_OMISSION_REASONS, ContextBudgetSchema } from "../context/schema.js";
import { CONTEXT_BUNDLE_FILE } from "../context/version.js";
import { RUN_CONTEXT_CODES } from "../engine/run-context.js";
import { COMPONENT_KINDS, GOVERNANCE_FAILURES, GOVERNANCE_OUTCOMES, GOVERNANCE_STATUSES, MAX_GOVERNED_COMPONENTS } from "../promotion/components.js";
import { AutonomyLevelSchema } from "../governance/autonomy.js";
import { CONNECTOR_CALL_ACCESS, CONNECTOR_CALL_OUTCOMES, CONNECTOR_CALL_SOURCES, CONNECTOR_TOOL_RE } from "../connectors/calls.js";
import { CONNECTOR_ID_RE } from "../connectors/schema.js";
import { EVIDENCE_EVENT_VERSION, EVIDENCE_EVENTS_FILE, RUN_EVIDENCE_VERSION } from "./version.js";

/**
 * The two evidence formats of a run. Both are extra files in the run folder; `run.json` is not changed by them.
 *
 * - `EvidenceEvent`: one line of `evidence.jsonl`, something that happened to the run or to one of its steps.
 * - `RunEvidence`: `evidence.json`, the manifest written once when the run has ended.
 *
 * Every object refuses unknown fields, so a field can only be added with a new version (see version.ts).
 */

/** The flow a run uses: its name and, for a published flow, the version the server gave it. */
export const FlowIdentitySchema = z.object({ name: z.string().refine((s) => s.length >= 1 && s.length <= 200 && s === s.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(s), "must be a flow name on one line"), version: z.number().int().min(1).optional() }).strict();
export type FlowIdentity = z.infer<typeof FlowIdentitySchema>;

/** What every event has. */
const envelope = {
  version: z.literal(EVIDENCE_EVENT_VERSION),
  /** The id of the event: unique in its run, given once and never changed or reused. */
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "must be an event id: 1 to 64 letters, digits, _ or -"),
  /** The place of the event in the stream of its run: 0 for the first event, then 1, 2, … with no gaps. */
  seq: z.number().int().min(0),
  runId: RunIdSchema,
  /** When it happened (not when it was written). */
  time: TimeSchema,
  /**
   * The `hash` of the event before this one; null for the first event (seq 0). Present exactly when `hash` is.
   * An event without both is not chained yet.
   */
  prevHash: Sha256Schema.nullable().optional(),
  /** The SHA-256 of this event in its canonical form without the `hash` field itself (so `prevHash` is covered). */
  hash: Sha256Schema.optional(),
};

const event = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) => z.object({ ...envelope, type: z.literal(type), ...shape }).strict();

/** How many sources were left out for each reason: every reason is a key, also with 0. */
export const ContextOmittedCountsSchema = z
  .object(Object.fromEntries(CONTEXT_OMISSION_REASONS.map((r) => [r, z.number().int().min(0)])) as Record<(typeof CONTEXT_OMISSION_REASONS)[number], z.ZodNumber>)
  .strict();
/** What happened to the context bundle of a run: it was written, or making it failed. */
export const CONTEXT_OUTCOMES = ["written", "failed"] as const;

/** One component of a governance decision: `id` is the display id (letters, digits, . _ ( ) -). */
export const GovernedComponentSchema = z
  .object({
    kind: z.enum(COMPONENT_KINDS),
    id: z.string().regex(/^[A-Za-z0-9._()-]{1,60}$/, "must be a component id"),
    version: PolicyIdentitySchema.shape.version.optional(),
    status: z.enum(GOVERNANCE_STATUSES),
    refused: z.boolean(),
  })
  .strict();

/** What a risky check step said, and how one chain test ended (#1128). */
export const RELIABILITY_VERDICTS = ["none", "ok", "missing", "cannot-check", "incomplete"] as const;
export const RELIABILITY_RESULTS = ["pending", "passed", "failed", "not-run", "no-slot", "timeout", "no-proof"] as const;
const riskyName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const riskyPath = z.string().regex(/^[A-Za-z0-9_./@+-]{1,200}$/);
/** Area names, matched path prefixes and test results only: never changed-file names, notes or test output. */
export const StepReliabilitySchema = z
  .object({
    verdict: z.enum(RELIABILITY_VERDICTS),
    /** Whether a readable report was found. */
    report: z.boolean(),
    // 150: the prefixes of one area in the base, HEAD and working-tree configs together
    areas: z.array(z.object({ name: riskyName, paths: z.array(riskyPath).max(150) }).strict()).max(30),
    tests: z.array(z.object({ file: riskyPath, areas: z.array(riskyName).max(30), result: z.enum(RELIABILITY_RESULTS) }).strict()).max(600),
  })
  .strict();
export type StepReliability = z.infer<typeof StepReliabilitySchema>;

/** A value a run could not read is this word (run.provenance). */
const UNKNOWN = "unknown";
const orUnknown = <T extends z.ZodType>(schema: T) => z.union([schema, z.literal(UNKNOWN)]);
/** A bare release number such as 2.1.0 or 0.46.0-alpha.1. */
export const VersionNumberSchema = z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.]{1,40})?$/, "must be a version number such as 2.1.0");
/** The lock files a run's provenance can name: the run's own and the install's. */
export const PROVENANCE_SKILL_LOCK_FILES = ["skill-lock.json", "skills.lock.json"] as const;
/** The id of a block: its file name without the extension. */
export const BLOCK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const hashed = <S extends z.ZodRawShape>(shape: S, max: number) => orUnknown(z.array(z.object({ ...shape, sha256: orUnknown(Sha256Schema) }).strict()).max(max));

/**
 * The setup a run used (#2108): versions, the flow, and the hashes of blocks, skill locks and policy packs. Only version numbers,
 * commit ids, hashes, ids and the word "unknown" (a value that could not be read in time, or at all).
 */
export const ProvenanceFieldsSchema = z
  .object({
    foundry: z.object({ version: orUnknown(VersionNumberSchema), commit: orUnknown(CommitSchema) }).strict(),
    node: orUnknown(VersionNumberSchema),
    agents: z.object({ claude: orUnknown(VersionNumberSchema), codex: orUnknown(VersionNumberSchema) }).strict(),
    flow: z.object({ name: FlowIdentitySchema.shape.name, sha256: orUnknown(Sha256Schema) }).strict(),
    blocks: hashed({ id: z.string().regex(BLOCK_ID_RE, "must be a block id") }, 200),
    skillLocks: hashed({ file: z.enum(PROVENANCE_SKILL_LOCK_FILES) }, 2),
    policyPacks: hashed({ id: z.string().regex(/^[!-~]{1,100}$/, "must be a policy id: 1 to 100 printable characters, no space") }, 100),
  })
  .strict();
export type ProvenanceFields = z.infer<typeof ProvenanceFieldsSchema>;

const step = StepIdentitySchema;
/** What a finished step leaves behind. `artifacts` are its log and transcript; `durationMs` is the time the step took. */
const stepEnd = {
  step,
  /** The model that did the work; absent for a step that is not an agent step. */
  model: ModelIdentitySchema.optional(),
  /** The model id the agent reported, or "unknown" (#2109). Only with `model`; absent in events of older versions. */
  reportedModel: ReportedModelSchema.optional(),
  /** Why that model was picked (#2109). Only with `model`. */
  pick: z.enum(MODEL_PICKS).optional(),
  /** Docker's image id (no `sha256:`) of the run container the step ran in (#2109). Only with `model`; absent for a step on the host. */
  containerImage: Sha256Schema.optional(),
  /** The exit code of the program of the step, when it had one. */
  exitCode: z.number().int().optional(),
  durationMs: z.number().int().min(0),
  artifacts: z.array(ArtifactRefSchema),
  /** Set when the step was a test run. */
  test: TestResultSchema.optional(),
  /** Set when processes the step's tests left running were stopped: how many, and the names of their programs. */
  leftovers: z.object({ stopped: z.number().int().min(1), programs: z.array(z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/)).max(10) }).strict().optional(),
  /** What a top-level risky_check step proved. */
  reliability: StepReliabilitySchema.optional(),
};

/** Why a step was not allowed to go on. */
export const DenialSchema = z.discriminatedUnion("kind", [
  /** A person rejected the approval step. */
  z.object({ kind: z.literal("approval"), by: ActorSchema }).strict(),
  /** The agent was refused the use of a tool. */
  z.object({ kind: z.literal("tool"), tool: ToolIdentitySchema }).strict(),
  /** A policy said no. `tool` is set when the decision was about one tool. `packSha256` is the pack that decided; absent when no pack could be read. */
  z.object({ kind: z.literal("policy"), policy: PolicyIdentitySchema, packSha256: Sha256Schema.optional(), reasonCode: ReasonCodeSchema, tool: ToolIdentitySchema.optional() }).strict(),
]);
export type Denial = z.infer<typeof DenialSchema>;

const EventUnion = z.discriminatedUnion("type", [
  /** The run got its id and folder. `by` is who asked for it. */
  event("run.created", { flow: FlowIdentitySchema, by: ActorSchema, localTest: z.literal(true).optional() }),
  /** The most autonomy the run may use: the lower of its repository's and its flow's stored level. Level words only. Written once, at the start (#643). */
  event("run.autonomy", { level: AutonomyLevelSchema, repository: AutonomyLevelSchema.optional(), flow: AutonomyLevelSchema, resumed: z.literal(true).optional() }),
  /** The run was put in the queue. */
  event("run.queued", {}),
  /** The first step is about to run. `base` is the commit the workspace started from, when there is one. */
  event("run.started", { base: GitIdentitySchema.optional() }),
  /** The run was paused and can go on later. `at` is the step it will go on with, when one is left. */
  event("run.stopped", { at: StepIdSchema.optional() }),
  /** A paused, waiting or failed run goes on. `from` is the step it restarts at. `healer` is who started it again: "owner" (a person) or "rule"; absent on older evidence (#1753). */
  event("run.resumed", { from: StepIdSchema, by: ActorSchema, healer: z.enum(["rule", "owner"]).optional() }),
  /**
   * The setup of this start of the run: written right after `run.started` and after every `run.resumed` (#2108). A run resumed
   * after an update has one for each Foundry it ran on.
   */
  event("run.provenance", ProvenanceFieldsSchema.shape),
  /** The run was ended on request and will not go on. On the three end events `base` (#2108) is the commit the run's work began from, when there is one. */
  event("run.cancelled", { by: ActorSchema, base: GitIdentitySchema.optional() }),
  /** The run ended without success. `step` is the step that failed, when one did. */
  event("run.failed", { step: step.optional(), base: GitIdentitySchema.optional() }),
  /** The run ended with success. `final` is the last commit of its work; `pullRequest` the pull request it made or changed. */
  event("run.completed", { final: GitIdentitySchema.optional(), pullRequest: PullRequestIdentitySchema.optional(), base: GitIdentitySchema.optional() }),

  /** A visit of a step begins. */
  event("step.started", { step }),
  /** The step was given to a model. `fallbackFrom` is the model that was tried first, when this one took over after a limit. */
  event("step.routed", { step, model: ModelIdentitySchema, fallbackFrom: ModelIdentitySchema.optional(), pick: z.enum(MODEL_PICKS).optional() }),
  /**
   * The tool profile of the session of one try, and how well the agent holds it. `agent` is absent when the profile was
   * refused before a model was picked; `profile` is absent when a declared profile could not be read (`unreadable`).
   */
  event("step.profiled", {
    step,
    agent: z.enum(AGENTS).optional(),
    source: z.enum(PROFILE_SOURCES),
    profile: ToolProfileRefSchema.optional(),
    unreadable: z.enum(UNREADABLE).optional(),
    outcome: z.enum(FIT_OUTCOMES),
    gaps: z.array(z.object({ kind: z.enum(TOOL_KINDS), restriction: z.enum(FIT_RESTRICTIONS), heldBy: z.enum(HELD_BY).optional() }).strict()).max(100),
    excess: z.array(z.object({ kind: z.enum(TOOL_KINDS), operation: z.string().max(40), field: z.enum(EXCESS_FIELDS) }).strict()).max(200),
    unmappedRules: z.number().int().min(0),
    personalSetup: z.boolean(),
  }),
  /** The same visit is tried again: "outage" after the service could not be reached, "limit" on another model after a usage limit. */
  event("step.retried", { step, cause: z.enum(["outage", "limit"]) }),
  /** Something in the step was refused (see DenialSchema). The step itself may still go on; its end is its own event. `step` is absent only for a policy denial about the whole run. */
  event("step.denied", { step: step.optional(), denial: DenialSchema }),
  /** A person approved the approval step. */
  event("step.approved", { step, by: ActorSchema }),
  /** The visit ended without success. */
  event("step.failed", stepEnd),
  /** The visit ended with success. `commit` and `pullRequest` are set when the step made them. */
  event("step.completed", { ...stepEnd, commit: GitIdentitySchema.optional(), pullRequest: PullRequestIdentitySchema.optional() }),

  /** A policy pack decided at a boundary of the run. `step` is set exactly for the boundaries that are about a step (for `repository.access` it is absent when the question is about the run's workspace). */
  event("policy.decided", { decision: PolicyDecisionSchema, step: step.optional() }),

  /**
   * The repository broker carried out, or refused, one operation. `credential` is the sign-in chosen (none when the operation was
   * refused before that); `policy` is the combined outcome when policy was asked; `refusal` is set exactly when `outcome` is "refused".
   */
  event("repo.operation", {
    step,
    operation: z.enum(REPO_EVIDENCE_OPERATIONS),
    repository: RepositorySchema.optional(),
    branch: GitIdentitySchema.shape.branch,
    credential: z.enum(CREDENTIALS),
    policy: z.enum(OUTCOMES).optional(),
    outcome: z.enum(REPO_OUTCOMES),
    refusal: z.enum(REPO_REFUSALS).optional(),
    pullRequest: PullRequestIdentitySchema.optional(),
  }),

  /**
   * The context bundle of the run was written (`written`: the file, the hash of its sources, its limits and counts) or making it
   * failed (`failed`: only the fixed failure code). `omitted` counts the left-out sources per reason.
   */
  event("context.bundled", {
    outcome: z.enum(CONTEXT_OUTCOMES),
    bundle: ArtifactRefSchema.optional(),
    sourcesSha256: Sha256Schema.optional(),
    limits: ContextBudgetSchema.optional(),
    sources: z.number().int().min(0).optional(),
    bytes: z.number().int().min(0).optional(),
    omitted: ContextOmittedCountsSchema.optional(),
    failure: z.enum(RUN_CONTEXT_CODES).optional(),
  }),

  /**
   * The governance check of a production run (#665): `allowed` or `refused`, with the components it looked at (refused first).
   * Only kinds, ids, versions and fixed words, never file content. `failure` is set when the check itself could not be made.
   */
  event("governance.decided", {
    outcome: z.enum(GOVERNANCE_OUTCOMES),
    failure: z.enum(GOVERNANCE_FAILURES).optional(),
    components: z.array(GovernedComponentSchema).max(MAX_GOVERNED_COMPONENTS),
  }),

  /**
   * One connector tool call of a step (#1742). `time` is when the call started. `source` is where it was seen: the connector
   * broker, or the agent's own event stream. Only ids, fixed words and numbers: `answerBytes` and `answerSha256` describe the
   * answer, which is never kept. `answerSha256` is absent only when no answer reached the agent.
   */
  event("connector.called", {
    step,
    connector: z.string().regex(CONNECTOR_ID_RE, "must be a connector id"),
    tool: z.string().regex(CONNECTOR_TOOL_RE, "must be a tool name, or ?"),
    access: z.enum(CONNECTOR_CALL_ACCESS),
    source: z.enum(CONNECTOR_CALL_SOURCES),
    durationMs: z.number().int().min(0),
    outcome: z.enum(CONNECTOR_CALL_OUTCOMES),
    answerBytes: z.number().int().min(0),
    answerSha256: Sha256Schema.optional(),
  }),
]);

const uniquePaths = (refs: { path: string }[], ctx: z.RefinementCtx, at: PropertyKey[]) => {
  const seen = new Set<string>();
  refs.forEach((r, i) => {
    if (seen.has(r.path)) ctx.addIssue({ code: "custom", path: [...at, i, "path"], message: "the same file is named twice" });
    seen.add(r.path);
  });
};

export const EvidenceEventSchema = EventUnion.superRefine((e, ctx) => {
  if ((e.hash === undefined) !== (e.prevHash === undefined)) {
    ctx.addIssue({ code: "custom", path: [e.hash === undefined ? "hash" : "prevHash"], message: "hash and prevHash come together: both or neither" });
  } else if (e.hash !== undefined && (e.prevHash === null) !== (e.seq === 0)) {
    ctx.addIssue({ code: "custom", path: ["prevHash"], message: "prevHash is null for the first event (seq 0) and only then" });
  }
  if (e.type === "step.failed" || e.type === "step.completed") {
    uniquePaths(e.artifacts, ctx, ["artifacts"]);
    for (const name of ["reportedModel", "pick", "containerImage"] as const) {
      if (e[name] !== undefined && !e.model) ctx.addIssue({ code: "custom", path: [name], message: "is only allowed with model" });
    }
  }
  if (e.type === "policy.decided") {
    const runWide = e.decision.boundary === "run.start" || e.decision.boundary === "run.complete" || e.decision.boundary === "context.select";
    if (runWide && e.step) ctx.addIssue({ code: "custom", path: ["step"], message: `is not allowed for the boundary ${e.decision.boundary}` });
    // access to the repository is also asked for the run itself, before any step (the workspace is made)
    if (!runWide && !e.step && e.decision.boundary !== "repository.access") ctx.addIssue({ code: "custom", path: ["step"], message: `is missing: the boundary ${e.decision.boundary} is about a step` });
  }
  if (e.type === "step.profiled") {
    const add = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (!e.agent && e.outcome !== "refused") add("outcome", 'must be "refused" without an agent');
    if (e.source === "generated" && (e.outcome === "refused" || e.excess.length > 0 || !e.profile)) add("source", "a generated profile is never refused, has no excess and has a profile");
    if ((e.profile === undefined) !== (e.unreadable !== undefined)) add("unreadable", "is set exactly when the profile is absent");
    if (e.profile === undefined && (e.source !== "declared" || e.outcome !== "refused")) add("profile", "can only be absent for a declared profile that was refused");
    e.excess.forEach((x, i) => {
      if (!(OPERATIONS[x.kind] as readonly string[]).includes(x.operation)) ctx.addIssue({ code: "custom", path: ["excess", i, "operation"], message: `is not an operation of ${x.kind}` });
    });
    e.gaps.forEach((g, i) => {
      if (g.heldBy && e.agent !== "codex") ctx.addIssue({ code: "custom", path: ["gaps", i, "heldBy"], message: "only Codex holds a gap with its sandbox" });
    });
  }
  if (e.type === "repo.operation") {
    if ((e.outcome === "refused") !== (e.refusal !== undefined)) ctx.addIssue({ code: "custom", path: ["refusal"], message: 'is set exactly when the outcome is "refused"' });
    if (e.operation === "unknown" && (e.outcome !== "refused" || e.refusal !== "invalid-request")) ctx.addIssue({ code: "custom", path: ["operation"], message: '"unknown" is only for a refused invalid-request' });
    if (e.pullRequest && (e.operation !== "pull-request" || e.outcome !== "done")) ctx.addIssue({ code: "custom", path: ["pullRequest"], message: "is only for a pull request that is done" });
  }
  if (e.type === "context.bundled") {
    const add = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    const data = { bundle: e.bundle, sourcesSha256: e.sourcesSha256, limits: e.limits, sources: e.sources, bytes: e.bytes, omitted: e.omitted };
    if (e.outcome === "written") {
      for (const [name, value] of Object.entries(data)) if (value === undefined) add(name, 'is missing: it is needed when the outcome is "written"');
      if (e.failure !== undefined) add("failure", 'is not allowed when the outcome is "written"');
      if (e.bundle && (e.bundle.kind !== "other" || e.bundle.path !== CONTEXT_BUNDLE_FILE || !e.bundle.required)) add("bundle", `must be the required file ${CONTEXT_BUNDLE_FILE} of kind "other"`);
    } else {
      if (e.failure === undefined) add("failure", 'is missing: it is needed when the outcome is "failed"');
      for (const [name, value] of Object.entries(data)) if (value !== undefined) add(name, 'is not allowed when the outcome is "failed"');
    }
  }
  if (e.type === "governance.decided") {
    const refusing = e.failure !== undefined || e.components.some((c) => c.refused);
    if ((e.outcome === "refused") !== refusing) ctx.addIssue({ code: "custom", path: ["outcome"], message: 'is "refused" exactly when the check failed or a component is refused' });
  }
  if (e.type === "connector.called") {
    if (e.answerSha256 === undefined && (e.answerBytes !== 0 || e.outcome !== "failed")) ctx.addIssue({ code: "custom", path: ["answerSha256"], message: 'is missing: it is absent only for a "failed" call with no answer (answerBytes 0)' });
    if (e.outcome === "refused" && e.source !== "broker") ctx.addIssue({ code: "custom", path: ["outcome"], message: '"refused" is only for a call the broker saw' });
  }
  if (e.type === "step.approved" && e.step.type !== "approval") ctx.addIssue({ code: "custom", path: ["step", "type"], message: "only an approval step can be approved" });
  if (e.type === "step.denied") {
    if (!e.step && e.denial.kind !== "policy") ctx.addIssue({ code: "custom", path: ["step"], message: "is missing: only a policy denial can be about the whole run" });
    if (e.step && e.denial.kind === "approval" && e.step.type !== "approval") ctx.addIssue({ code: "custom", path: ["step", "type"], message: "only an approval step can be rejected" });
  }
});
export type EvidenceEvent = z.infer<typeof EvidenceEventSchema>;
export type EvidenceEventType = EvidenceEvent["type"];

export const RUN_EVENT_TYPES = ["run.created", "run.autonomy", "run.queued", "run.started", "run.stopped", "run.resumed", "run.provenance", "run.cancelled", "run.failed", "run.completed"] as const satisfies readonly EvidenceEventType[];
export const STEP_EVENT_TYPES = ["step.started", "step.routed", "step.profiled", "step.retried", "step.denied", "step.approved", "step.failed", "step.completed"] as const satisfies readonly EvidenceEventType[];
export const POLICY_EVENT_TYPES = ["policy.decided"] as const satisfies readonly EvidenceEventType[];
export const REPO_EVENT_TYPES = ["repo.operation"] as const satisfies readonly EvidenceEventType[];
export const CONTEXT_EVENT_TYPES = ["context.bundled"] as const satisfies readonly EvidenceEventType[];
export const GOVERNANCE_EVENT_TYPES = ["governance.decided"] as const satisfies readonly EvidenceEventType[];
export const CONNECTOR_EVENT_TYPES = ["connector.called"] as const satisfies readonly EvidenceEventType[];
export const EVIDENCE_EVENT_TYPES: readonly EvidenceEventType[] = [...RUN_EVENT_TYPES, ...STEP_EVENT_TYPES, ...POLICY_EVENT_TYPES, ...REPO_EVENT_TYPES, ...CONTEXT_EVENT_TYPES, ...GOVERNANCE_EVENT_TYPES, ...CONNECTOR_EVENT_TYPES];
/** The events after which a run is over; exactly one of them ends a finished stream. */
export const TERMINAL_EVENT_TYPES = ["run.cancelled", "run.failed", "run.completed"] as const satisfies readonly EvidenceEventType[];

/** The states a run can end in. `stopped` and `waiting` are not ends: such a run has no manifest yet. */
export const TERMINAL_RUN_STATUSES = ["succeeded", "failed", "cancelled"] as const;

/**
 * The manifest of a finished run. Everything in it follows from the event stream and the files of the run, except
 * `finalizedAt`, the one field that depends on when the manifest was made.
 */
export const RunEvidenceSchema = z
  .object({
    version: z.literal(RUN_EVIDENCE_VERSION),
    runId: RunIdSchema,
    status: z.enum(TERMINAL_RUN_STATUSES),
    startedAt: TimeSchema,
    finishedAt: TimeSchema,
    /** When this manifest was written. Time-dependent: not part of what a second finalization must reproduce. */
    finalizedAt: TimeSchema,
    /** The flow, and the SHA-256 of the flow definition that is stored with the run. */
    flow: z.object({ ...FlowIdentitySchema.shape, sha256: Sha256Schema }).strict(),
    /** The event stream: its file, how many events it has, and the `hash` of its last event. */
    events: z.object({ path: z.literal(EVIDENCE_EVENTS_FILE), count: z.number().int().min(1), terminalHash: Sha256Schema }).strict(),
    /** Where the work happened. `base`: the commit the workspace started from; `final`: the last commit of the run. */
    git: z.object({ repository: RepositorySchema.optional(), branch: GitIdentitySchema.shape.branch, base: CommitSchema.optional(), final: CommitSchema.optional() }).strict(),
    /** Every model a step ran on, each once. */
    models: z.array(ModelIdentitySchema),
    /** Every policy version that decided something in the run, each once. */
    policies: z.array(PolicyIdentitySchema),
    /** Every decision at an approval step, oldest first. */
    approvals: z.array(z.object({ step: StepIdentitySchema, time: TimeSchema, ...ApprovalSchema.shape }).strict()),
    /** Every test run, oldest first. */
    tests: z.array(z.object({ step: StepIdentitySchema, result: TestResultSchema }).strict()),
    /** Every file the events refer to (logs, transcripts, reports), each path once. */
    artifacts: z.array(ArtifactRefSchema),
    /** The stored diff of the whole run, when one was made. */
    diff: ArtifactRefSchema.optional(),
    pullRequest: PullRequestIdentitySchema.optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    if (Date.parse(m.finishedAt) < Date.parse(m.startedAt)) ctx.addIssue({ code: "custom", path: ["finishedAt"], message: "is before startedAt" });
    if (Date.parse(m.finalizedAt) < Date.parse(m.finishedAt)) ctx.addIssue({ code: "custom", path: ["finalizedAt"], message: "is before finishedAt" });
    if (m.diff && m.diff.kind !== "diff") ctx.addIssue({ code: "custom", path: ["diff", "kind"], message: 'must be "diff"' });
    uniquePaths(m.artifacts, ctx, ["artifacts"]);
    m.approvals.forEach((a, i) => {
      if (a.step.type !== "approval") ctx.addIssue({ code: "custom", path: ["approvals", i, "step", "type"], message: "only an approval step can be decided" });
    });
  });
export type RunEvidence = z.infer<typeof RunEvidenceSchema>;
