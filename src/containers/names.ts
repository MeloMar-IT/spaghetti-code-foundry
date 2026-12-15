import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { RUN_ID_RE, runFile } from "../engine/state.js";
import { ContainerRefusal, type RunNames, checkRunNames } from "./args.js";

/**
 * The readable names of a run's Docker objects (#1512): `scf-<repository>-<story>-<ending>`, or `scf-<flow>-<ending>` when the run has
 * no story. The repository, the flow and the story are text from the run's own record, so they are untrusted: only `a-z0-9` and `-`
 * are kept and every part is short. The ending keeps two runs, and two installs, apart.
 */

export interface RunNameParts {
  repo?: string;
  issue?: string;
  flow?: string;
}

/** The longest a repository or flow part gets, and how much of the input is looked at. */
export const NAME_PART_MAX = 24;
const INPUT_MAX = 200;
const STORY_RE = /^\d{1,9}$/;
/** The most tries to find a name that Docker does not hold already. */
export const NAME_ATTEMPTS = 3;
const MAX_RUN_FILE_BYTES = 4 * 1024 * 1024;

/** Cuts `-` from both ends (string methods: no regular expression that can run long). */
function trimDashes(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && s[a] === "-") a++;
  while (b > a && s[b - 1] === "-") b--;
  return s.slice(a, b);
}

/** A safe part of a name: lower-case `a-z0-9` with single `-` between; empty when nothing is left. */
export function namePart(text: unknown): string {
  if (typeof text !== "string") return "";
  const dashed = text.slice(0, INPUT_MAX).toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return trimDashes(trimDashes(dashed).slice(0, NAME_PART_MAX));
}

/** The first 6 hex characters of SHA-256 over `<install id>\n<run id>\n<attempt>`. */
export function runEnding(installId: string, runId: string, attempt = 0): string {
  return createHash("sha256").update(`${installId}\n${runId}\n${attempt}`).digest("hex").slice(0, 6);
}

/** The repository's own name: the part after the last `/` of `owner/name`. */
function repoName(repo: string | undefined): string {
  if (typeof repo !== "string") return "";
  return namePart(repo.slice(repo.lastIndexOf("/") + 1));
}

/** The names of a run's container, network and proxy. Throws `ContainerRefusal` for an install id or run id that is not valid. */
export function runNames(installId: string, runId: string, parts: RunNameParts = {}, attempt = 0): RunNames {
  if (typeof installId !== "string" || !/^[\w.-]+$/.test(installId)) throw new ContainerRefusal("not a valid install id");
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId) || runId.length > 128) throw new ContainerRefusal("not a valid run id");
  const story = typeof parts.issue === "string" && STORY_RE.test(parts.issue) ? parts.issue : "";
  const flow = namePart(parts.flow);
  const repo = repoName(parts.repo);
  const first = story !== "" && repo !== "" ? repo : flow || "run";
  const container = ["scf", first, ...(story === "" ? [] : [story]), runEnding(installId, runId, attempt)].join("-");
  return checkRunNames(Object.freeze({ container, network: container, proxy: `${container}-proxy` }));
}

export const containerName = (installId: string, runId: string, parts: RunNameParts = {}, attempt = 0): string => runNames(installId, runId, parts, attempt).container;
export const proxyName = (installId: string, runId: string, parts: RunNameParts = {}, attempt = 0): string => runNames(installId, runId, parts, attempt).proxy;

const asObject = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** The name parts from the run's own record. Never throws: a record that cannot be read gives `{}`. */
export function runNameParts(runDir: string): RunNameParts {
  try {
    const file = runFile(runDir);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_RUN_FILE_BYTES) return {};
    const rec = asObject(JSON.parse(readFileSync(file, "utf8")));
    if (!rec) return {};
    const vars = asObject(rec.vars);
    const parts: RunNameParts = {};
    if (typeof rec.flow === "string") parts.flow = rec.flow;
    if (typeof vars?.github_repo === "string") parts.repo = vars.github_repo;
    if (typeof vars?.issue === "string") parts.issue = vars.issue;
    return parts;
  } catch {
    return {};
  }
}
