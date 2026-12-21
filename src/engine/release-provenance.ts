import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config.js";
import { deliverySigningKey } from "../delivery/write.js";
import { publicKeyLine } from "../delivery/sshsig.js";
import type { Flow } from "../flow/schema.js";
import { CommitSchema } from "../evidence/identity.js";
import { RELEASE_BUILD_FLOW } from "../release/auto-build.js";
import { parseReleaseSource, provenanceStatement, provenanceText, releaseSubjects, signProvenance, verifyProvenance, type ReleaseSource } from "../release/provenance.js";
import { PROVENANCE_FILE, PROVENANCE_SIG_FILE } from "../release/upload.js";
import { foundryDir } from "../self-update-state.js";
import { isShippedFlow } from "./guards.js";
import { readPlainFile, RUN_PROVENANCE_DIR } from "./os-sandbox.js";

/** The server's record of the source, in `<run>/provenance/`. */
export const RUN_PROVENANCE_SOURCE = "source.json";

const HASH_LIMIT_MS = 10 * 60_000;
const CONTAINER_LINE = "  provenance: skipped, this run builds in a run container and the server cannot read its release files there; the release has no build provenance";

export interface ProvenanceInput {
  flow: string;
  flowDef: Flow | undefined;
  stepId: string;
  ok: boolean;
  runDir: string;
  runId: string;
  startedAt: string;
  vars: Record<string, string>;
  container: boolean;
  delivery: Pick<Config["delivery"], "signing_key_path">;
  dataDir: string;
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

function version(): string {
  try {
    const v = (JSON.parse(readFileSync(join(foundryDir(), "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof v === "string" && v ? v : "unknown";
  } catch {
    return "unknown";
  }
}

/** The plan of the release as the server reads it: a valid commit, and the skip note when there is one. */
function readPlan(runDir: string): { sha: string; skip: boolean; tag: string; version: string; recipeSource: string } | undefined {
  try {
    const p = JSON.parse(readPlainFile(join(runDir, "release", "plan.json"))) as Record<string, unknown>;
    const sha = CommitSchema.safeParse(p.sha);
    if (!sha.success) return undefined;
    const str = (v: unknown): string => (typeof v === "string" ? v : "");
    // the same test as the build and upload tools: any value that is truthy skips the release
    return { sha: sha.data, skip: Boolean(p.skip), tag: str(p.tag), version: str(p.version), recipeSource: str(p.recipeSource) };
  } catch {
    return undefined;
  }
}

function recordSource(i: ProvenanceInput, now: Date): ProvenanceOutcome {
  const plan = readPlan(i.runDir);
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

async function makeProvenance(i: ProvenanceInput, now: Date): Promise<ProvenanceOutcome> {
  const plan = readPlan(i.runDir);
  if (!plan) return { failure: "provenance: the plan of the release is missing or not readable" };
  if (plan.skip) return {};
  const source = parseReleaseSource(readPlainFile(join(i.runDir, RUN_PROVENANCE_DIR, RUN_PROVENANCE_SOURCE)));
  if (!source) return { failure: "provenance: the source record of the release is missing or not valid" };
  if (source.sha !== plan.sha) return { failure: "provenance: the commit of the plan changed after it was resolved" };
  const key = deliverySigningKey(i.delivery, i.dataDir);
  if (key.kind === "unusable") return { failure: "provenance: the delivery signing key is set but cannot be used (delivery.signing_key_path); nothing was published" };

  const outDir = join(i.runDir, "release", "out");
  const lim = limited(i.signal, i.hashLimitMs ?? HASH_LIMIT_MS);
  const written: string[] = [];
  let checked = false;
  try {
    if (!lstatSync(join(i.runDir, "release")).isDirectory()) return { failure: "provenance: the release folder is not a plain folder" };
    const subjects = await releaseSubjects(outDir, { signal: lim.signal, alsoKnown: key.kind === "key" ? [PROVENANCE_FILE, PROVENANCE_SIG_FILE] : [PROVENANCE_FILE] });
    if (i.lost?.() || lim.signal.aborted) return { failure: "provenance: cancelled or timed out while the release files were read; nothing was published" };
    const text = provenanceText(
      provenanceStatement({ subjects, source, runId: i.runId, flow: i.flow, startedAt: i.startedAt, finishedAt: now.toISOString(), builderVersion: (i.builderVersion ?? version)() }),
    );
    const sig = key.kind === "key" ? signProvenance(text, key.key) : undefined;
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
    const n = `${subjects.length} ${subjects.length === 1 ? "file" : "files"}`;
    return { line: key.kind === "key" ? `  provenance: ${PROVENANCE_FILE} for ${n}, signed` : `  provenance: ${PROVENANCE_FILE} for ${n}, not signed: no delivery signing key is set (delivery.signing_key_path)` };
  } catch {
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
    if (i.stepId === "resolve") return i.container ? {} : recordSource(i, new Date());
    if (i.container) return { line: CONTAINER_LINE };
    return await makeProvenance(i, new Date());
  } catch {
    return { failure: i.stepId === "resolve" ? SOURCE_FAIL : BUILD_FAIL };
  }
}
