// The engine side of risky checks (#1128): what a top-level `risky_check` step records, who owns the one report of the run,
// and what is left of a step whose process ended before it was recorded.
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { RELIABILITY_VERDICTS, StepReliabilitySchema, type StepReliability } from "../evidence/schema.js";
import { EVIDENCE_EVENTS_FILE } from "../evidence/version.js";
import { readRiskyReport, RISKY_REPORT_FILE, safePath } from "./risky-paths.js";
import type { RunSummary, StepRecord } from "./state.js";

/** Which step owns the report, kept until its record is saved. */
export const RISKY_ATTEMPT_FILE = "risky-check.attempt.json";
export const RISKY_INTERRUPTED = "interrupted before the step was recorded";

const STEP_ID = /^risky_check(?:_[A-Za-z0-9_-]+)?$/;
export const isRiskyCheckStep = (id: string): boolean => STEP_ID.test(id);

/** The verdict of the last `RISKY: ` line; "incomplete" without one or with an unknown word. */
export function riskyVerdictOf(output: string): StepReliability["verdict"] {
  const word = output.split("\n").filter((line) => line.startsWith("RISKY: ")).pop()?.slice("RISKY: ".length).trim();
  return RELIABILITY_VERDICTS.find((v) => v === word) ?? "incomplete";
}

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const isName = (name: string): boolean => NAME.test(name);

/** What the output and the report say. Changed-file names, notes, details and commits are never copied. */
export function riskyStepRecord(runDir: string, output: string): { reliability: StepReliability; failure?: string } {
  const verdict = riskyVerdictOf(output);
  const report = readRiskyReport(runDir);
  const parsed = StepReliabilitySchema.safeParse({
    verdict,
    report: report !== undefined,
    areas: (report?.areas ?? []).filter((a) => isName(a.name)).map((a) => ({ name: a.name, paths: (a.paths ?? []).filter((p) => safePath(p, true)) })),
    tests: (report?.tests ?? []).filter((t) => safePath(t.file, false)).map((t) => ({ file: t.file, areas: t.areas.filter(isName), result: t.result })),
  });
  const reliability: StepReliability = parsed.success ? parsed.data : { verdict, report: false, areas: [], tests: [] };
  let failure: string | undefined;
  if (verdict === "ok" || verdict === "missing") {
    if (!report || !parsed.success) failure = `the risky check printed RISKY: ${verdict} but left no readable report`;
    else if (verdict === "ok" && report.status !== "ok") failure = "the risky check report does not confirm RISKY: ok";
  }
  return { reliability, ...(failure ? { failure } : {}) };
}

function remove(runDir: string, names: string[]): boolean {
  let gone = true;
  for (const name of names) {
    try {
      rmSync(join(runDir, name), { force: true }); // not recursive: a folder in its place stays and counts as a failure
    } catch {
      gone = false;
    }
  }
  return gone;
}

export const removeRiskyReport = (runDir: string): boolean => remove(runDir, [RISKY_REPORT_FILE, `${RISKY_REPORT_FILE}.tmp`]);
export const clearRiskyAttempt = (runDir: string): boolean => remove(runDir, [RISKY_ATTEMPT_FILE, `${RISKY_ATTEMPT_FILE}.tmp`]);

/** The parts of the engine this module uses. */
interface RiskyEngine {
  summary: Pick<RunSummary, "runDir">;
  riskyAttempt?: string;
}

/**
 * Called before a shell step runs. A top-level risky check removes an old report and takes the run's one report until
 * `finishRiskyStep`. Returns why the step must not run; undefined when it may.
 */
export function claimRiskyReport(
  engine: RiskyEngine,
  scope: { prefix: string; visits: Record<string, number> },
  step: { id: string },
  logFile: string,
): string | undefined {
  if (scope.prefix || !isRiskyCheckStep(step.id)) return undefined;
  // no await between this check and the claim: parallel steps cannot both take it
  if (engine.riskyAttempt !== undefined) return "another risky check is running in this run; run risky checks one after the other";
  const { runDir } = engine.summary;
  if (!removeRiskyReport(runDir)) return "an old risky check report cannot be removed";
  const attempt: Attempt = { id: step.id, visit: scope.visits[step.id] ?? 1, log: basename(logFile), startedAt: new Date().toISOString() };
  try {
    const path = join(runDir, RISKY_ATTEMPT_FILE);
    writeFileSync(`${path}.tmp`, `${JSON.stringify(attempt)}\n`);
    renameSync(`${path}.tmp`, path);
  } catch {
    return "the start of the risky check cannot be noted";
  }
  engine.riskyAttempt = logFile;
  return undefined;
}

/** After the end event is written: the note goes last, so a stop before that still finds the attempt and writes it. */
export function finishRiskyStep(engine: RiskyEngine): void {
  removeRiskyReport(engine.summary.runDir);
  clearRiskyAttempt(engine.summary.runDir);
  engine.riskyAttempt = undefined;
}

const AttemptSchema = z.object({
  id: z.string().max(128).regex(STEP_ID),
  visit: z.number().int().min(1),
  log: z.string().regex(/^[^/\\]{1,255}$/),
  startedAt: z.iso.datetime(),
});
type Attempt = z.infer<typeof AttemptSchema>;

function readAttempt(runDir: string): Attempt | undefined {
  try {
    const path = join(runDir, RISKY_ATTEMPT_FILE);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 4096) return undefined;
    return AttemptSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return undefined; // no note, or not one of ours
  }
}

/** Whether the evidence stream already holds the end event of this top-level step (a stop can come between the two writes). */
export function hasRiskyEnd(runDir: string, rec: Pick<StepRecord, "id" | "visit">): boolean {
  let text: string;
  try {
    text = readFileSync(join(runDir, EVIDENCE_EVENTS_FILE), "utf8");
  } catch {
    return false;
  }
  return text.split("\n").some((line) => {
    try {
      const e = JSON.parse(line) as { type?: unknown; step?: { id?: unknown; visit?: unknown; parent?: unknown } };
      return (e.type === "step.completed" || e.type === "step.failed") && e.step?.id === rec.id && e.step?.visit === rec.visit && e.step?.parent === undefined;
    } catch {
      return false;
    }
  });
}

/**
 * On resume: a risky check that was never recorded gets its failed record, with the partial results, added to the history
 * (`fresh`). A record that is already there is returned as it is. The caller saves a fresh record, removes the report, and
 * writes the end event when `hasRiskyEnd` says it is missing; only then the note goes.
 */
export function recoverRiskyStep(summary: Pick<RunSummary, "runDir" | "history">): { rec: StepRecord; fresh: boolean } | undefined {
  const attempt = readAttempt(summary.runDir);
  if (!attempt) return undefined;
  const known = summary.history.find((h) => basename(h.logFile) === attempt.log);
  if (known) return { rec: known, fresh: false };
  const rec: StepRecord = {
    id: attempt.id,
    type: "shell",
    visit: attempt.visit,
    startedAt: attempt.startedAt,
    durationMs: 0, // not known
    logFile: join(summary.runDir, "logs", attempt.log),
    ok: false,
    output: "",
    error: RISKY_INTERRUPTED,
    reliability: riskyStepRecord(summary.runDir, "").reliability,
  };
  summary.history.push(rec);
  return { rec, fresh: true };
}
