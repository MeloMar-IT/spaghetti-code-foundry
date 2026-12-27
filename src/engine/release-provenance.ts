import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config.js";
import type { ReleaseTransport } from "../containers/release-copy.js";
import { deliverySigningKey, type SigningKeyState } from "../delivery/write.js";
import { publicKeyLine } from "../delivery/sshsig.js";
import type { Flow } from "../flow/schema.js";
import { CommitSchema } from "../evidence/identity.js";
import { RELEASE_BUILD_FLOW } from "../release/auto-build.js";
import { parseReleaseSource, provenanceStatement, provenanceText, releaseSubjects, signProvenance, verifyProvenance, type ReleaseSource, type Subject } from "../release/provenance.js";
import { PROVENANCE_FILE, PROVENANCE_SIG_FILE, SECURITY_REPORT_FILE } from "../release/upload.js";
import { foundryDir } from "../self-update-state.js";
import { isShippedFlow } from "./guards.js";
import { readPlainFile, RUN_PROVENANCE_DIR } from "./os-sandbox.js";
import { makeSecurityReport, writeServerReport, writeStoriesSnapshot } from "./release-security-report.js";

/** The server's record of the source, in `<run>/provenance/`. */
export const RUN_PROVENANCE_SOURCE = "source.json";

const HASH_LIMIT_MS = 10 * 60_000;
const CLEANUP_MS = 60_000;
/** The server-only marker: the statement is being written into the container; the runner removes it after the step is recorded. */
const PUBLISHING_MARKER = "publishing";
/** The server's own copy of the container's `release/out` while it is hashed. */
const STAGING_DIR = "release-out";

export interface ProvenanceInput {
  flow: string;
  flowDef: Flow | undefined;
  stepId: string;
  ok: boolean;
  runDir: string;
  runId: string;
  startedAt: string;
  vars: Record<string, string>;
  /** Set for a run in a container: how the server reaches the container's release folder (#1787). */
  container?: ReleaseTransport;
  delivery: Pick<Config["delivery"], "signing_key_path">;
  dataDir: string;
  /** The folder of the runs, where the runs of the stories are (#1725). */
  runsDir?: string;
  signal?: AbortSignal;
  lost?: () => boolean;
  /** Tests: is the flow the shipped one? */
  shipped?: (f: Flow) => boolean;
  builderVersion?: () => string;
  hashLimitMs?: number;
  /** Tests: the rename that publishes a file. */
  rename?: (from: string, to: string) => void;
}

export interface ProvenanceOutcome {
  line?: string;
  failure?: string;
}

const SOURCE_FAIL = "provenance: the source of the release could not be recorded";
const BUILD_FAIL = "provenance: the build provenance could not be made; nothing was published";
const COPY_FAIL = "provenance: the release files could not be copied out of the run container; nothing was published";

function version(): string {
  try {
    const v = (JSON.parse(readFileSync(join(foundryDir(), "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof v === "string" && v ? v : "unknown";
  } catch {
    return "unknown";
  }
}

interface Plan {
  sha: string;
  skip: boolean;
  tag: string;
  version: string;
  recipeSource: string;
}

/** The text of the plan: read from the run folder on the host, through the container in a run container. */
async function planText(i: ProvenanceInput): Promise<string> {
  if (i.container) return (await i.container.readPlan(i.signal)) ?? "";
  return readPlainFile(join(i.runDir, "release", "plan.json"));
}

/** The plan of the release as the server reads it: a valid commit, and the skip note when there is one. */
function parsePlan(text: string): Plan | undefined {
  try {
    const p = JSON.parse(text) as Record<string, unknown>;
    const sha = CommitSchema.safeParse(p.sha);
    if (!sha.success) return undefined;
    const str = (v: unknown): string => (typeof v === "string" ? v : "");
    // the same test as the build and upload tools: any value that is truthy skips the release
    return { sha: sha.data, skip: Boolean(p.skip), tag: str(p.tag), version: str(p.version), recipeSource: str(p.recipeSource) };
  } catch {
    return undefined;
  }
}

async function recordSource(i: ProvenanceInput, now: Date): Promise<ProvenanceOutcome> {
  const text = await planText(i);
  const plan = parsePlan(text);
  if (!plan || plan.skip) return {};
  const dir = join(i.runDir, RUN_PROVENANCE_DIR);
  try {
    // a folder, a link or a file a step left there is removed (a link itself, never what it points at)
    try {
      lstatSync(dir);
      rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    mkdirSync(dir, { mode: 0o700 });
    const source: ReleaseSource = {
      repository: i.vars.github_repo ?? "",
      ref: i.vars.ref || "main",
      sha: plan.sha,
      tag: plan.tag,
      version: plan.version,
      recipeSource: plan.recipeSource,
      recordedAt: now.toISOString(),
    };
    if (!parseReleaseSource(JSON.stringify(source))) throw new Error("source");
    const tmp = join(dir, `.${RUN_PROVENANCE_SOURCE}.${randomBytes(6).toString("hex")}`);
    writeFileSync(tmp, JSON.stringify(source, null, 2), { flag: "wx", mode: 0o600 });
    renameSync(tmp, join(dir, RUN_PROVENANCE_SOURCE));
    // the stories of the release as they are now: a build step cannot change them (#1725)
    writeStoriesSnapshot(i.runDir, text);
  } catch {
    return { failure: SOURCE_FAIL };
  }
  return { line: `  provenance: commit ${plan.sha.slice(0, 7)} recorded` };
}

/** A signal that ends with the engine's signal or after `ms`, made by hand (no AbortSignal.any). */
function limited(parent: AbortSignal | undefined, ms: number): { signal: AbortSignal; done: () => void } {
  const c = new AbortController();
  const onAbort = () => c.abort();
  if (parent?.aborted) c.abort();
  else parent?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(onAbort, ms);
  return {
    signal: c.signal,
    done: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onAbort);
    },
  };
}

type Key = Exclude<SigningKeyState, { kind: "unusable" }>;

async function makeProvenance(i: ProvenanceInput, now: Date): Promise<ProvenanceOutcome> {
  const plan = parsePlan(await planText(i));
  if (!plan) return { failure: "provenance: the plan of the release is missing or not readable" };
  if (plan.skip) return {};
  const source = parseReleaseSource(readPlainFile(join(i.runDir, RUN_PROVENANCE_DIR, RUN_PROVENANCE_SOURCE)));
  if (!source) return { failure: "provenance: the source record of the release is missing or not valid" };
  if (source.sha !== plan.sha) return { failure: "provenance: the commit of the plan changed after it was resolved" };
  const key = deliverySigningKey(i.delivery, i.dataDir);
  if (key.kind === "unusable") return { failure: "provenance: the delivery signing key is set but cannot be used (delivery.signing_key_path); nothing was published" };
  return i.container ? containerProvenance(i, i.container, now, source, key) : hostProvenance(i, now, source, key);
}

const summaryLine = (subjects: number, key: Key): string => {
  const n = `${subjects} ${subjects === 1 ? "file" : "files"}`;
  return key.kind === "key" ? `  provenance: ${PROVENANCE_FILE} for ${n}, signed` : `  provenance: ${PROVENANCE_FILE} for ${n}, not signed: no delivery signing key is set (delivery.signing_key_path)`;
};

const alsoKnownOf = (key: Key): string[] => (key.kind === "key" ? [PROVENANCE_FILE, PROVENANCE_SIG_FILE] : [PROVENANCE_FILE]);

/** The security report of the release (#1725), written into `dir`; a one-line summary for the log. */
async function reportOf(i: ProvenanceInput, dir: string, now: Date, source: ReleaseSource, key: Key, signal: AbortSignal): Promise<{ text: string; line: string } | { failure: string }> {
  // a copy of an earlier attempt must not be shown as this one's report
  try {
    rmSync(join(i.runDir, RUN_PROVENANCE_DIR, SECURITY_REPORT_FILE), { force: true });
  } catch {
    // not a file: keepServerCopy says that the copy cannot be saved
  }
  const r = await makeSecurityReport({ dir, runDir: i.runDir, runId: i.runId, ...(i.runsDir ? { runsDir: i.runsDir } : {}), source, signed: key.kind === "key", now, signal, ...(i.lost ? { lost: i.lost } : {}) });
  if ("failure" in r) return r;
  const line = r.complete ? `  security report: ${SECURITY_REPORT_FILE}, complete` : `  security report: ${SECURITY_REPORT_FILE}, incomplete: ${r.missing} ${r.missing === 1 ? "piece" : "pieces"} of evidence missing`;
  return { text: r.text, line };
}

/** The server's own copy for the run page; tried twice. The release does not depend on it, so a failure is a line in the log, not a failed step. */
function keepServerCopy(runDir: string, text: string): string {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeServerReport(runDir, text);
      return "";
    } catch {
      // tried once more below
    }
  }
  return `\n  security report: the copy for the run page could not be saved; the report in ${SECURITY_REPORT_FILE} is the one that is published`;
}

/** The statement text and its signature, from the subjects of the copy or the folder. */
function statementOf(i: ProvenanceInput, now: Date, source: ReleaseSource, key: Key, subjects: Subject[]): { text: string; sig: string | undefined } {
  const text = provenanceText(provenanceStatement({ subjects, source, runId: i.runId, flow: i.flow, startedAt: i.startedAt, finishedAt: now.toISOString(), builderVersion: (i.builderVersion ?? version)() }));
  return { text, sig: key.kind === "key" ? signProvenance(text, key.key) : undefined };
}

const sha256Hex = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

/** A run in a container (#1787): the release files are copied out through the container, hashed there on the server, and the statement is written back. */
async function containerProvenance(i: ProvenanceInput, transport: ReleaseTransport, now: Date, source: ReleaseSource, key: Key): Promise<ProvenanceOutcome> {
  const names = key.kind === "key" ? [PROVENANCE_FILE, PROVENANCE_SIG_FILE, SECURITY_REPORT_FILE] : [PROVENANCE_FILE, SECURITY_REPORT_FILE];
  const base = join(i.runDir, RUN_PROVENANCE_DIR);
  const marker = join(base, PUBLISHING_MARKER);
  const staging = join(base, STAGING_DIR);
  const lim = limited(i.signal, i.hashLimitMs ?? HASH_LIMIT_MS);
  // own signal: an aborted run signal would stop the request before it starts
  const cleanup = async (): Promise<boolean> => {
    const c = limited(undefined, CLEANUP_MS);
    try {
      return await transport.remove([PROVENANCE_FILE, PROVENANCE_SIG_FILE, SECURITY_REPORT_FILE], c.signal);
    } catch {
      return false;
    } finally {
      c.done();
    }
  };
  try {
    // an earlier publication that was interrupted before the step was recorded: its files are not build output
    if (existsSync(marker)) {
      if (!(await cleanup())) return { failure: BUILD_FAIL };
      rmSync(marker, { force: true });
    }
    try {
      lstatSync(staging);
      rmSync(staging, { recursive: true, force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    mkdirSync(staging, { mode: 0o700 });
    try {
      await transport.copyOut(staging, { signal: lim.signal, timeoutMs: i.hashLimitMs ?? HASH_LIMIT_MS });
    } catch {
      return { failure: COPY_FAIL };
    }
    // the security report is made first, so that the statement covers it (#1725)
    const report = await reportOf(i, staging, now, source, key, lim.signal);
    if ("failure" in report) return { failure: report.failure };
    const subjects = await releaseSubjects(staging, { signal: lim.signal, alsoKnown: alsoKnownOf(key) });
    if (i.lost?.() || lim.signal.aborted) return { failure: "provenance: cancelled or timed out while the release files were read; nothing was published" };
    const { text, sig } = statementOf(i, now, source, key, subjects);
    const files: Record<string, string> = { [SECURITY_REPORT_FILE]: report.text, [PROVENANCE_FILE]: text, ...(sig === undefined ? {} : { [PROVENANCE_SIG_FILE]: sig }) };
    // written before the first byte goes into the container, removed by the runner once the step is recorded
    writeFileSync(marker, "", { flag: "w", mode: 0o600 });
    try {
      const back = await transport.put(files, i.signal);
      for (const [name, content] of Object.entries(files)) if (back[name] !== sha256Hex(content)) throw new Error("read back");
      if (Object.keys(back).length !== names.length) throw new Error("read back");
    } catch {
      if (await cleanup()) rmSync(marker, { force: true });
      return { failure: BUILD_FAIL };
    }
    const copyNote = keepServerCopy(i.runDir, report.text);
    return { line: `${summaryLine(subjects.length, key)}\n${report.line}${copyNote}` };
  } catch {
    return { failure: BUILD_FAIL };
  } finally {
    lim.done();
    try {
      rmSync(staging, { recursive: true, force: true });
    } catch {
      // the run's folder goes with the run
    }
  }
}

/** The step a resume must start at instead of `from` (#1832): "resolve" for a shipped release build about to run `build`
 *  without the server's source record (a run resolved by a version before #1723), else undefined. Never throws. */
export function releaseSourceRestart(o: { flow: string; flowDef: Flow | undefined; runDir: string; from: string; shipped?: (f: Flow) => boolean }): "resolve" | undefined {
  try {
    if (o.flow !== RELEASE_BUILD_FLOW || o.from !== "build" || !o.flowDef) return undefined;
    if (!(o.shipped ?? isShippedFlow)(o.flowDef) || !o.flowDef.steps.some((s) => s.id === "resolve")) return undefined;
    lstatSync(join(o.runDir, RUN_PROVENANCE_DIR, RUN_PROVENANCE_SOURCE));
    return undefined;
  } catch (e) {
    const code = e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined;
    return code === "ENOENT" || code === "ENOTDIR" ? "resolve" : undefined;
  }
}

/** The removal of the marker, after the step is recorded (the runner); a crash before it is recovered by the next build. */
export function clearPublishingMarker(runDir: string): void {
  try {
    rmSync(join(runDir, RUN_PROVENANCE_DIR, PUBLISHING_MARKER), { force: true });
  } catch {
    // the next build removes the files again, which is harmless
  }
}

async function hostProvenance(i: ProvenanceInput, now: Date, source: ReleaseSource, key: Key): Promise<ProvenanceOutcome> {
  const outDir = join(i.runDir, "release", "out");
  const lim = limited(i.signal, i.hashLimitMs ?? HASH_LIMIT_MS);
  const written: string[] = [];
  let checked = false;
  let reportMade = false;
  const dropReport = (): void => {
    if (reportMade) rmSync(join(outDir, SECURITY_REPORT_FILE), { force: true });
  };
  try {
    if (!lstatSync(join(i.runDir, "release")).isDirectory()) return { failure: "provenance: the release folder is not a plain folder" };
    if (!lstatSync(outDir).isDirectory()) return { failure: "provenance: the release files folder is not a plain folder" };
    // the security report is made first, so that the statement covers it (#1725)
    const report = await reportOf(i, outDir, now, source, key, lim.signal);
    if ("failure" in report) return { failure: report.failure };
    reportMade = true;
    const subjects = await releaseSubjects(outDir, { signal: lim.signal, alsoKnown: alsoKnownOf(key) });
    if (i.lost?.() || lim.signal.aborted) {
      dropReport();
      return { failure: "provenance: cancelled or timed out while the release files were read; nothing was published" };
    }
    const { text, sig } = statementOf(i, now, source, key, subjects);
    // from here `release/out` was checked to be a plain folder: only now may a failure remove files in it
    checked = true;
    const move = i.rename ?? renameSync;
    const put = (name: string, content: string): void => {
      const tmp = join(outDir, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
      written.push(tmp);
      writeFileSync(tmp, content, { flag: "wx", mode: 0o644 });
      written.push(join(outDir, name));
      move(tmp, join(outDir, name));
    };
    if (sig !== undefined) put(PROVENANCE_SIG_FILE, sig);
    put(PROVENANCE_FILE, text);
    // what is in the folder is read back and checked
    if (readPlainFile(join(outDir, PROVENANCE_FILE), 64 * 1024 * 1024) !== text) throw new Error("read back");
    if (key.kind === "key") {
      const back = readPlainFile(join(outDir, PROVENANCE_SIG_FILE));
      if (!verifyProvenance(text, back, publicKeyLine(key.key)).ok) throw new Error("read back");
    }
    const copyNote = keepServerCopy(i.runDir, report.text);
    return { line: `${summaryLine(subjects.length, key)}\n${report.line}${copyNote}` };
  } catch {
    dropReport();
    if (checked) {
      for (const f of written) rmSync(f, { force: true });
      for (const f of [PROVENANCE_FILE, PROVENANCE_SIG_FILE]) rmSync(join(outDir, f), { force: true });
    }
    return { failure: BUILD_FAIL };
  } finally {
    lim.done();
  }
}

/**
 * The build provenance of a release (#1723). After `resolve` of the unchanged release-build flow the server records the commit
 * in `<run>/provenance/source.json`; after `build` it writes `provenance.intoto.json` (and its signature) into `release/out`.
 * The key never reaches a step. Never rejects: a problem is a fixed-text `failure` that fails the step.
 */
export async function releaseProvenanceAfterStep(i: ProvenanceInput): Promise<ProvenanceOutcome> {
  try {
    if (i.flow !== RELEASE_BUILD_FLOW || !i.ok || (i.stepId !== "resolve" && i.stepId !== "build")) return {};
    if (!i.flowDef || !(i.shipped ?? isShippedFlow)(i.flowDef)) return {};
    if (i.stepId === "resolve") return await recordSource(i, new Date());
    return await makeProvenance(i, new Date());
  } catch {
    return { failure: i.stepId === "resolve" ? SOURCE_FAIL : BUILD_FAIL };
  }
}
