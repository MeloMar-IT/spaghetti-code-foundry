/**
 * The security report of a release (#1725), the part that reads files: the story list the server records after `resolve`, the evidence of
 * each story's run (verified, read once, bounded), and the writing of `security-report.json`. The decisions are in release/security-report.ts.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants, lstatSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { readEvidenceChain, splitEvidenceLines } from "../evidence/chain.js";
import { sha256Hex, type ArtifactRef } from "../evidence/identity.js";
import { readRunEvidence } from "../evidence/parse.js";
import { evidenceIncomplete } from "../evidence/stream.js";
import { verifyEvidence, type FileProbe, type TextProbe, type VerifyResult } from "../evidence/verify.js";
import { EVIDENCE_EVENTS_FILE, EVIDENCE_MANIFEST_FILE } from "../evidence/version.js";
import type { ReleaseSource } from "../release/provenance.js";
import {
  assembleSecurityReport, fitSecurityReport, parseReleaseStories, SECURITY_REPORT_FILE, storyReport, wantedArtifacts,
  type ReleaseStories, type ReleaseStory, type StoryEvidence, type StoryMissing, type StoryReport,
} from "../release/security-report.js";
import { SBOM_FILE } from "../release/sbom.js";
import { readPlainFile, RUN_PROVENANCE_DIR } from "./os-sandbox.js";
import { runDirOf } from "./state.js";

export const RUN_STORIES_FILE = "stories.json";
export const SECURITY_REPORT_LIMIT_MS = 300_000;
/** A run.json, manifest or event file larger than this is not read. */
export const EVIDENCE_FILE_MAX = 32 * 1024 * 1024;
/** One artifact (a gate log, an acceptance record) larger than this is not read into the report. */
export const ARTIFACT_MAX = 8 * 1024 * 1024;
/** The bytes read in all for the evidence of one report. */
export const TOTAL_READ_MAX = 256 * 1024 * 1024;
/** The files one run's evidence names, in all. */
export const VERIFY_RUN_MAX = 128 * 1024 * 1024;

export const REPORT_EXISTS = "security report: the build output already has a security-report.json; nothing was published";
export const REPORT_TOO_LARGE = "security report: the report is larger than 4 MiB; nothing was published";
export const REPORT_CANCELLED = "security report: cancelled or timed out while the evidence was read; nothing was published";
export const REPORT_FAILED = "security report: the security report could not be made; nothing was published";

const yieldLoop = (): Promise<void> => new Promise((r) => setImmediate(r));

function writeAtomic(dir: string, name: string, text: string): void {
  const tmp = join(dir, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: 0o644 });
    renameSync(tmp, join(dir, name));
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** The server's list of the release's stories, from the plan text, in `<run>/provenance/stories.json`. Never throws: no file means "not known". */
export function writeStoriesSnapshot(runDir: string, planText: string): void {
  try {
    // a list of an earlier attempt must not stand for this one
    rmSync(join(runDir, RUN_PROVENANCE_DIR, RUN_STORIES_FILE), { force: true });
    const plan = JSON.parse(planText) as Record<string, unknown>;
    const s = parseReleaseStories({ previousTag: plan.previousTag, storiesCut: plan.storiesCut, stories: plan.stories });
    writeAtomic(join(runDir, RUN_PROVENANCE_DIR), RUN_STORIES_FILE, JSON.stringify(s));
  } catch {
    // no snapshot: the report says the stories are not known
  }
}

/** The recorded list and the digest of what was read; `known: false` when there is none or it is not valid. */
export function readStoriesSnapshot(runDir: string): { stories: ReleaseStories; text: string } {
  const text = readPlainFile(join(runDir, RUN_PROVENANCE_DIR, RUN_STORIES_FILE), 4 * 1024 * 1024);
  try {
    const v = JSON.parse(text) as { known?: unknown; previousTag?: unknown; cut?: unknown; stories?: unknown };
    if (v.known === true) return { stories: parseReleaseStories({ previousTag: v.previousTag, storiesCut: v.cut, stories: v.stories }), text };
  } catch {
    // not known
  }
  return { stories: { known: false }, text };
}

export interface Budget {
  readBytes: number;
}

/** When reading must stop: the run is cancelled or lost, or the time of the report is over. */
export interface Stop {
  /** Aborts a read that hangs. */
  signal?: AbortSignal;
  cancelled?: () => boolean;
  late?: () => boolean;
}

class Stopped extends Error {
  constructor(readonly why: "cancelled" | "late" | "budget") {
    super(why);
  }
}

function check(stop: Stop): void {
  if (stop.cancelled?.()) throw new Stopped("cancelled");
  if (stop.signal?.aborted || stop.late?.()) throw new Stopped("late");
}

/** `p`, or a stop when the signal aborts first; a result that comes later goes to `drop`. */
async function orStop<T>(p: Promise<T>, stop: Stop, drop?: (v: T) => void): Promise<T> {
  const signal = stop.signal;
  if (!signal) return p;
  let onAbort: (() => void) | undefined;
  let aborted = false;
  const abort = new Promise<never>((_, reject) => {
    onAbort = () => {
      aborted = true;
      reject(new Stopped(stop.cancelled?.() ? "cancelled" : "late"));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  p.then((v) => aborted && drop?.(v), () => undefined);
  try {
    return await Promise.race([p, abort]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

interface Read {
  sha256: string;
  /** More than `max` means the file is larger than that and was not read further. */
  bytes: number;
  /** The content, when it was asked for and the file is within `max`. */
  data?: Buffer;
}

/**
 * Reads a plain file in pieces without blocking: a link, a pipe or a folder throws, at most one byte more than `max` is read, every
 * byte is charged to the budget, and the stop is looked at between the pieces.
 */
async function readFileBounded(path: string, max: number, budget: Budget, stop: Stop, keep: boolean, total = TOTAL_READ_MAX): Promise<Read> {
  check(stop);
  const fh = await orStop(open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)), stop, (h) => void h.close().catch(() => undefined));
  try {
    if (!(await orStop(fh.stat(), stop)).isFile()) throw new Error("not a plain file");
    const hash = createHash("sha256");
    const parts: Buffer[] = [];
    const buf = Buffer.alloc(1 << 16);
    let bytes = 0;
    for (;;) {
      check(stop);
      const { bytesRead } = await orStop(fh.read(buf, 0, Math.min(buf.length, max + 1 - bytes), bytes), stop);
      if (bytesRead === 0) break;
      bytes += bytesRead;
      budget.readBytes += bytesRead;
      if (budget.readBytes > total) throw new Stopped("budget");
      if (bytes > max) break;
      hash.update(buf.subarray(0, bytesRead));
      if (keep) parts.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return { sha256: hash.digest("hex"), bytes, ...(keep && bytes <= max ? { data: Buffer.concat(parts) } : {}) };
  } finally {
    // not awaited: a handle on storage that hangs must not hold the report
    void fh.close().catch(() => undefined);
  }
}

/** A run folder of which evidence is read. */
export interface EvidenceRun {
  runDir: string;
  dirName: string;
}

async function readSmall(path: string, budget: Budget, stop: Stop): Promise<TextProbe & { data?: Buffer }> {
  try {
    const r = await readFileBounded(path, EVIDENCE_FILE_MAX, budget, stop, true);
    return r.data ? { state: "ok", text: r.data.toString("utf8"), data: r.data } : { state: "unreadable" };
  } catch (e) {
    if (e instanceof Stopped) throw e;
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { state: "absent" } : { state: "unreadable" };
  }
}

const notVerified = (status: VerifyResult["status"], note: string): StoryMissing => ({ missing: "not-verified", status, note });

async function collect(run: EvidenceRun, budget: Budget, stop: Stop, runJson: string | undefined): Promise<StoryEvidence | StoryMissing> {
  const { runDir, dirName } = run;
  const flowText = runJson ?? (await readSmall(join(runDir, "run.json"), budget, stop).then((r) => (r.state === "ok" ? r.text : undefined)));
  const manifestProbe = await readSmall(join(runDir, EVIDENCE_MANIFEST_FILE), budget, stop);
  const eventsProbe = await readSmall(join(runDir, EVIDENCE_EVENTS_FILE), budget, stop);
  if (flowText === undefined || manifestProbe.state !== "ok" || eventsProbe.state !== "ok") return notVerified("absent", "the evidence files of the run are missing or too large");
  let flowDef: unknown;
  try {
    flowDef = (JSON.parse(flowText) as { flowDef?: unknown } | null)?.flowDef;
  } catch {
    flowDef = undefined;
  }
  const manifest = readRunEvidence(manifestProbe.text);
  if (manifest.state !== "ok") return notVerified("failed", "the manifest of the run cannot be read");
  const named = [...manifest.evidence.artifacts, ...(manifest.evidence.diff ? [manifest.evidence.diff] : [])];
  if (named.reduce((sum, a) => sum + a.bytes, 0) > VERIFY_RUN_MAX) return notVerified("failed", "the run's files are too large to verify within the limits of the report");
  // the events that are verified are the events that are used: one read of the file
  const chain = readEvidenceChain(splitEvidenceLines(eventsProbe.text).lines, dirName);
  const wanted = chain.ok ? wantedArtifacts(chain.events) : new Set<string>();
  const probes = new Map<string, FileProbe>();
  const texts = new Map<string, { sha256: string; bytes: number; text: string }>();
  let realRun: string;
  try {
    realRun = await orStop(realpath(runDir), stop);
  } catch (e) {
    if (e instanceof Stopped) throw e;
    return notVerified("absent", "the folder of the run cannot be read");
  }
  let room = VERIFY_RUN_MAX;
  for (const ref of named) {
    if (probes.has(ref.path)) continue;
    const full = join(runDir, ref.path);
    try {
      if ((await orStop(realpath(full), stop)) !== join(realRun, ref.path)) {
        probes.set(ref.path, { state: "unreadable" });
        continue;
      }
      const keep = wanted.has(ref.path) && ref.bytes <= ARTIFACT_MAX;
      // a file that grew is not read past the size the manifest names
      const r = await readFileBounded(full, Math.min(ref.bytes, room), budget, stop, keep);
      room = Math.max(0, room - r.bytes);
      probes.set(ref.path, { state: "ok", sha256: r.sha256, bytes: r.bytes });
      if (r.data) texts.set(ref.path, { sha256: r.sha256, bytes: r.bytes, text: r.data.toString("utf8") });
    } catch (e) {
      if (e instanceof Stopped) throw e;
      const code = (e as NodeJS.ErrnoException).code;
      probes.set(ref.path, { state: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable" });
    }
  }
  check(stop);
  const result = verifyEvidence({
    runId: dirName, manifest: manifestProbe, events: eventsProbe, incomplete: evidenceIncomplete(runDir), flowDef,
    file: (path) => probes.get(path) ?? { state: "unreadable" },
  });
  if (!result.verified || !chain.ok) return notVerified(result.status, result.explanation.slice(0, 500));
  if (result.manifest?.status !== "succeeded") return notVerified("failed", "the evidence does not say that the run succeeded");
  const read = (ref: ArtifactRef): string | undefined => {
    const t = texts.get(ref.path);
    return t && t.bytes === ref.bytes && t.sha256 === ref.sha256 ? t.text : undefined;
  };
  return { runId: dirName, status: result.status, explanation: result.explanation, events: chain.events, read };
}

const stoppedStory = (e: Stopped): StoryMissing => ({ missing: "not-checked", ...(e.why === "budget" ? { note: "the byte budget of the report is used up" } : {}) });

/**
 * The evidence of one run, verified and read once, without blocking the server; or why it is missing. Throws only when the report is
 * cancelled. `runJson`: the text of run.json when the caller has read it already.
 */
export async function collectStoryEvidence(run: EvidenceRun, budget: Budget = { readBytes: 0 }, stop: Stop = {}, runJson?: string): Promise<StoryEvidence | StoryMissing> {
  try {
    return await collect(run, budget, stop, runJson);
  } catch (e) {
    if (e instanceof Stopped) {
      if (e.why === "cancelled") throw e;
      return stoppedStory(e);
    }
    return notVerified("failed", "the evidence of the run cannot be read");
  }
}

/** The run a story's commit names, when it is a succeeded run of the same repository and issue. Only that run's folder is looked at. */
export async function storyRunOf(story: ReleaseStory, runsDir: string | undefined, repository: string, budget: Budget, stop: Stop): Promise<(EvidenceRun & { runJson: string }) | StoryMissing> {
  if (!story.runId) return { missing: "no-run", note: "the commit of this story names no run" };
  const runDir = runsDir ? runDirOf(runsDir, story.runId) : undefined;
  if (!runDir) return { missing: "no-run" };
  let runJson: string;
  let b: { status?: unknown; localTest?: unknown; vars?: { issue?: unknown; github_repo?: unknown } } | null;
  try {
    const r = await readSmall(join(runDir, "run.json"), budget, stop);
    if (r.state !== "ok") return { missing: "no-run", note: "the run.json of the run named by the commit cannot be read" };
    runJson = r.text;
    b = JSON.parse(runJson) as typeof b;
  } catch (e) {
    if (e instanceof Stopped) {
      if (e.why === "cancelled") throw e;
      return stoppedStory(e);
    }
    return { missing: "no-run", note: "the run.json of the run named by the commit cannot be read" };
  }
  const repo = b?.vars?.github_repo;
  const sameRepo = repository !== "" && typeof repo === "string" && repo.toLowerCase() === repository.toLowerCase();
  if (b?.status !== "succeeded" || b.localTest || b.vars?.issue !== String(story.issue) || !sameRepo) {
    return { missing: "no-run", note: "the run named by the commit is not a succeeded run of this story" };
  }
  return { runDir, dirName: story.runId, runJson };
}

/** The SHA-256 of the SBOM. Undefined when there is none, it is too large, not a plain file or could not be read in time. */
async function sbomDigest(path: string, stop: Stop): Promise<string | undefined> {
  try {
    const r = await readFileBounded(path, TOTAL_READ_MAX, { readBytes: 0 }, stop, false);
    return r.bytes <= TOTAL_READ_MAX ? r.sha256 : undefined;
  } catch (e) {
    if (e instanceof Stopped && e.why === "cancelled") throw e;
    return undefined;
  }
}

export interface SecurityReportInput {
  /** The folder of the release files the report is written into (and where the SBOM is). */
  dir: string;
  runDir: string;
  runId: string;
  runsDir?: string;
  source: ReleaseSource;
  signed: boolean;
  now: Date;
  signal?: AbortSignal;
  lost?: () => boolean;
  limitMs?: number;
  /** Tests: the clock, in milliseconds. */
  clock?: () => number;
}

/** Makes `security-report.json` in `dir`. Never throws: a fixed-text `failure` or the text. */
export async function makeSecurityReport(i: SecurityReportInput): Promise<{ text: string; complete: boolean; missing: number } | { failure: string }> {
  try {
    try {
      lstatSync(join(i.dir, SECURITY_REPORT_FILE));
      return { failure: REPORT_EXISTS };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { failure: REPORT_FAILED };
    }
    const snap = readStoriesSnapshot(i.runDir);
    const clock = i.clock ?? Date.now;
    const limit = i.limitMs ?? SECURITY_REPORT_LIMIT_MS;
    const deadline = clock() + limit;
    const cancelled = (): boolean => i.lost?.() === true || i.signal?.aborted === true;
    const timed = (ms: number): AbortSignal => AbortSignal.any([AbortSignal.timeout(Math.max(0, ms)), ...(i.signal ? [i.signal] : [])]);
    const stop: Stop = { signal: timed(limit), cancelled, late: () => clock() > deadline };
    const budget: Budget = { readBytes: 0 };
    const reports: StoryReport[] = [];
    if (snap.stories.known) {
      for (const story of snap.stories.stories) {
        await yieldLoop();
        if (cancelled()) return { failure: REPORT_CANCELLED };
        if (stop.late?.()) {
          reports.push(storyReport(story, { missing: "not-checked" }));
          continue;
        }
        const run = await storyRunOf(story, i.runsDir, i.source.repository, budget, stop);
        reports.push(storyReport(story, "runDir" in run ? await collectStoryEvidence(run, budget, stop, run.runJson) : run));
      }
    }
    // the SBOM is the release's own file: it has its own time, so late stories do not make it missing
    const sbom = await sbomDigest(join(i.dir, SBOM_FILE), { signal: timed(SECURITY_REPORT_LIMIT_MS), cancelled });
    if (cancelled()) return { failure: REPORT_CANCELLED };
    const report = assembleSecurityReport({
      release: {
        repository: i.source.repository, tag: i.source.tag, version: i.source.version, commit: i.source.sha,
        previousTag: snap.stories.known && snap.stories.previousTag !== "" ? snap.stories.previousTag : null, runId: i.runId, madeAt: i.now.toISOString(),
        storiesSha256: sha256Hex(snap.text),
      },
      stories: snap.stories,
      reports,
      sbom: { file: SBOM_FILE, ...(sbom ? { sha256: sbom } : {}) },
      signed: i.signed,
    });
    const text = fitSecurityReport(report);
    if (text === undefined) return { failure: REPORT_TOO_LARGE };
    writeAtomic(i.dir, SECURITY_REPORT_FILE, text);
    return { text, complete: report.complete, missing: report.missing.length };
  } catch (e) {
    return { failure: e instanceof Stopped && e.why === "cancelled" ? REPORT_CANCELLED : REPORT_FAILED };
  }
}

/** The server's own copy, for the run page: `<run>/provenance/security-report.json`. */
export function writeServerReport(runDir: string, text: string): void {
  writeAtomic(join(runDir, RUN_PROVENANCE_DIR), SECURITY_REPORT_FILE, text);
}
