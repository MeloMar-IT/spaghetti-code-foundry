import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { findLocalRepo, findOwnedProject, getRepo, repoIdsOf, type RepoRecord } from "../auth/repos.js";
import { isLocalRepoName } from "../auth/local-repo.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";
import { sonarUrl, type Config } from "../config.js";
import type { Flow, Step } from "../flow/schema.js";
import { appBase } from "../public-url.js";
import { sonarTokenForScan } from "../sonar.js";
import { holdInputContent, keptRecords, parseRecordOut, RECORD_MAX_KEYS, RECORD_OUT, RECORDS_IN, type SonarScanRecord } from "../sonar-hold.js";
import type { SonarUncheckedWhy } from "../sonar-create.js";
import { ensureSonarProject, readSonarProjects, sonarOn, sonarProjectName, type SonarEnsureResult } from "../sonar-project.js";
import { NOTE_NO_ANSWER, NOTE_NO_TOKEN, NOTE_TIMED_OUT, NOTE_TOKEN_REFUSED, recordScanOutcome, scanOutcomeOf } from "../sonar-unscanned.js";
import { isShippedFlow } from "./guards.js";

/**
 * The SonarQube grant of the daily release (#1224). The token of the Foundry-wide SonarQube account goes to two steps only:
 * `sonar_scan` and `sonar_fix_rescan` (#1404, the new scan of the fix loop), at the top level of the unchanged built-in
 * `release-daily`. The whole flow is compared with the shipped one, so a
 * repository's or user's flow of the same name, or one that keeps the step text, gets nothing. The step is sandboxed and cannot
 * read the credential store, so the engine reads the token here. Never throws: a problem is `FOUNDRY_SONAR=fail` with a fixed note.
 * The names are FOUNDRY_*, because the step harness takes FACTORY_* and SCF_* out of the environment it passes on.
 */
export const SONAR_SCAN_FLOW = "release-daily";
export const SONAR_SCAN_STEP = "sonar_scan";
export const SONAR_RESCAN_STEP = "sonar_fix_rescan";
const GRANTED: ReadonlySet<string> = new Set([SONAR_SCAN_STEP, SONAR_RESCAN_STEP]);

/**
 * An override that takes every `FOUNDRY_SONAR*` name out of an agent's environment (an undefined value removes the variable),
 * also one the server itself was started with.
 */
export function noSonarEnv(...envs: Record<string, string | undefined>[]): Record<string, undefined> {
  const names = envs.flatMap((e) => Object.keys(e)).filter((n) => n.startsWith("FOUNDRY_SONAR"));
  return Object.fromEntries(names.map((n) => [n, undefined]));
}

export interface SonarStepDeps {
  isShipped?: (flow: Flow) => boolean;
  record?: (githubRepo: string, owner: string | undefined) => RepoRecord | undefined;
  ensure?: (rec: RepoRecord, config: Pick<Config, "sonar">) => Promise<SonarEnsureResult>;
  token?: () => string | undefined | Promise<string | undefined>;
}

/** The note for each reason a recorded project could not be checked: fixed text. */
const UNCHECKED_NOTE: Record<SonarUncheckedWhy, string> = {
  "no-answer": NOTE_NO_ANSWER,
  timeout: NOTE_TIMED_OUT,
  "token-refused": NOTE_TOKEN_REFUSED,
  "no-token": NOTE_NO_TOKEN,
};

const NAMES = ["FOUNDRY_SONAR", "FOUNDRY_SONAR_NOTE", "FOUNDRY_SONAR_URL", "FOUNDRY_SONAR_PROJECT", "FOUNDRY_SONAR_SCANNER", "FOUNDRY_SONAR_IMAGE", "FOUNDRY_SONAR_TOKEN"] as const;
type Given = Record<(typeof NAMES)[number], string>;
const give = (state: "off" | "fail" | "on", note: string, more: Partial<Given> = {}): Given => ({
  FOUNDRY_SONAR: state,
  FOUNDRY_SONAR_NOTE: note,
  FOUNDRY_SONAR_URL: "",
  FOUNDRY_SONAR_PROJECT: "",
  FOUNDRY_SONAR_SCANNER: "",
  FOUNDRY_SONAR_IMAGE: "",
  FOUNDRY_SONAR_TOKEN: "",
  ...more,
});

/** The record of the run's repository: the run owner's first, else the first record of that GitHub repository. */
function recordOf(githubRepo: string, owner: string | undefined): RepoRecord | undefined {
  if (isLocalRepoName(githubRepo)) return owner ? findOwnedProject(owner, githubRepo) : findLocalRepo(githubRepo);
  if (owner) {
    const mine = findOwnedProject(owner, githubRepo);
    if (mine) return mine;
  }
  const id = repoIdsOf(githubRepo)[0];
  return id ? getRepo(id) : undefined;
}

/** The environment for this step, or undefined for any step that is not a granted one. */
export async function sonarStepEnv(
  step: Pick<Step, "id" | "type">,
  depth: number,
  flow: Flow,
  summary: { vars: Record<string, string>; owner?: string },
  config: Pick<Config, "sonar">,
  log?: (message: string) => void,
  deps: SonarStepDeps = {},
): Promise<Given | undefined> {
  try {
    if (step.type !== "shell" || !GRANTED.has(step.id) || depth !== 0 || flow?.name !== SONAR_SCAN_FLOW) return undefined;
    if (!(deps.isShipped ?? isShippedFlow)(flow)) return undefined;
  } catch {
    return undefined;
  }
  try {
    const url = appBase(sonarUrl(config));
    if (!url) return give("off", "no SonarQube server is set");
    const name = summary.vars.github_repo ?? "";
    const rec = name ? (deps.record ?? recordOf)(name, summary.owner) : undefined;
    if (!rec) return give("off", "this repository is not known to the Foundry");
    if (!sonarOn(config, rec.settings)) return give("off", "SonarQube is switched off for this repository");
    const view = await (deps.ensure ?? ((r, c) => ensureSonarProject(r, c, { ...(log ? { log } : {}) })))(rec, config);
    if (view.state === "failed") return give("fail", view.message);
    if (view.state !== "created") return give("fail", "the SonarQube project could not be made");
    if (view.unverified === true) return give("fail", view.uncheckedWhy ? UNCHECKED_NOTE[view.uncheckedWhy] : "the SonarQube project could not be checked");
    const token = await (deps.token ?? (() => sonarTokenForScan(log)))();
    if (token === undefined) return give("fail", "no SonarQube token is stored");
    return give("on", "", {
      FOUNDRY_SONAR_URL: url,
      FOUNDRY_SONAR_PROJECT: view.key,
      FOUNDRY_SONAR_SCANNER: config.sonar.scanner,
      FOUNDRY_SONAR_IMAGE: config.sonar.scanner_image,
      FOUNDRY_SONAR_TOKEN: token,
    });
  } catch {
    log?.("sonar: the scan could not be prepared");
    return give("fail", "the scan could not be prepared");
  }
}

export interface SonarScanAfterDeps {
  record?: (githubRepo: string, owner: string | undefined) => RepoRecord | undefined;
  keep?: typeof recordScanOutcome;
  now?: () => Date;
}

/**
 * Records the result of the `sonar_scan` step for its repository (#2123): a recognized "not scanned" line opens or keeps the
 * period, a recognized "scanned" line closes it, anything else changes nothing. The output is only classified; its text is
 * never kept. Never throws: a problem is one fixed log line.
 */
export function sonarScanAfter(
  step: Pick<Step, "id">,
  summary: { vars: Record<string, string>; owner?: string },
  output: string,
  log?: (message: string) => void,
  deps: SonarScanAfterDeps = {},
): void {
  try {
    if (step.id !== SONAR_SCAN_STEP) return;
    const outcome = scanOutcomeOf(output);
    if (!outcome) return;
    const name = summary.vars.github_repo ?? "";
    const rec = name ? (deps.record ?? recordOf)(name, summary.owner) : undefined;
    if (!rec) return;
    const done = (deps.keep ?? recordScanOutcome)(rec.id, sonarProjectName(rec), outcome, (deps.now?.() ?? new Date()), log);
    if (done === "opened") log?.("sonar: not scanned — an item on Your turn tells the admin");
    else if (done === "closed") log?.("sonar: scanned — the item on Your turn is gone");
  } catch {
    log?.("sonar: the scan result could not be recorded");
  }
}

// ── The release hold (#1536) ──
// The step sonar_draft of the unchanged built-in release-daily cannot reach the data folder. The engine gives it the
// repository's switch and earlier scan records as a file of the run folder, and keeps the record the step leaves there.

export const SONAR_HOLD_STEP = "sonar_draft";
export const sonarRecordsPath = (): string => join(dataHome(), "sonar-records.json");
const MAX_RECORD_BYTES = 4 * 1024 * 1024;

const RecordSchema = z.object({ commit: z.string().max(40), at: z.string().max(40), keys: z.array(z.string().max(64)).max(RECORD_MAX_KEYS) });
// not strict: a field a later version adds must not stop this one
const RecordsSchema = z.object({
  version: z.literal(1),
  repos: z.record(z.string(), z.object({ project: z.string().max(64), records: z.array(RecordSchema).max(100) })),
});
type Store = z.infer<typeof RecordsSchema>;
const readStore = (): Store => readJsonFile(sonarRecordsPath(), RecordsSchema, { version: 1 as const, repos: {} as Store["repos"] });

/** The records of the repository that were made with the SonarQube project `project`. Throws when the file cannot be read. */
export function readSonarRecords(repoId: string, project: string): SonarScanRecord[] {
  const entry = readStore().repos[repoId];
  return entry?.project === project ? entry.records : [];
}

/** Keeps one record. Records of another project (made again, or on another server) are dropped: their keys mean nothing now. */
export function keepSonarRecord(repoId: string, project: string, next: SonarScanRecord, base: string): void {
  withAuthLock(() => {
    const store = readStore();
    const before = store.repos[repoId];
    const records = keptRecords(before?.project === project ? before.records : [], next, base);
    writeJsonFile(sonarRecordsPath(), { version: 1, repos: { ...store.repos, [repoId]: { project, records } } });
  });
}

/** What makes the keys of two scans comparable: the server, the project key, and when this project was made. */
export function sonarProjectIdentity(repoId: string, config: Pick<Config, "sonar">): string | undefined {
  const e = readSonarProjects()[repoId];
  if (e?.state !== "created" || e.server !== appBase(sonarUrl(config))) return undefined;
  return createHash("sha256").update(`${e.server}\n${e.key}\n${e.at}`).digest("hex").slice(0, 32);
}

export interface SonarHoldDeps {
  isShipped?: (flow: Flow) => boolean;
  record?: (githubRepo: string, owner: string | undefined) => RepoRecord | undefined;
  identity?: (repoId: string, config: Pick<Config, "sonar">) => string | undefined;
  readRecords?: (repoId: string, project: string) => SonarScanRecord[];
  keepRecord?: (repoId: string, project: string, next: SonarScanRecord, base: string) => void;
  now?: () => Date;
}

export interface SonarHoldGrant {
  repoId: string;
  /** Undefined: the project is not known, so nothing is compared or kept. */
  project: string | undefined;
}

/** Writes the input file of the step; undefined for any other step, or a repository that does not use SonarQube. Never throws. */
export function sonarHoldBefore(
  step: Pick<Step, "id" | "type">,
  depth: number,
  flow: Flow,
  summary: { vars: Record<string, string>; owner?: string },
  config: Pick<Config, "sonar">,
  runDir: string,
  log?: (message: string) => void,
  deps: SonarHoldDeps = {},
): SonarHoldGrant | undefined {
  try {
    if (step.type !== "shell" || step.id !== SONAR_HOLD_STEP || depth !== 0 || flow?.name !== SONAR_SCAN_FLOW) return undefined;
    if (!(deps.isShipped ?? isShippedFlow)(flow)) return undefined;
    // files of an earlier attempt, or of an earlier step, are never read
    for (const name of [RECORDS_IN, RECORD_OUT]) rmSync(join(runDir, name), { force: true });
    const name = summary.vars.github_repo ?? "";
    const rec = name ? (deps.record ?? recordOf)(name, summary.owner) : undefined;
    if (!rec || !sonarOn(config, rec.settings)) return undefined;
    const project = (deps.identity ?? sonarProjectIdentity)(rec.id, config);
    let records: SonarScanRecord[] | null = [];
    try {
      if (project) records = (deps.readRecords ?? readSonarRecords)(rec.id, project);
    } catch {
      records = null;
      log?.("sonar: the scan records could not be read");
    }
    const file = join(runDir, RECORDS_IN);
    const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, holdInputContent(rec.settings?.sonar_draft === "on", records), { mode: 0o600, flag: "wx" });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
    return { repoId: rec.id, project };
  } catch {
    log?.("sonar: the release hold could not be prepared");
    return undefined;
  }
}

/** Keeps the scan record the step left. Never throws: a problem is one log line. */
export function sonarHoldAfter(grant: SonarHoldGrant, runDir: string, log?: (message: string) => void, deps: SonarHoldDeps = {}): void {
  try {
    if (!grant.project) return;
    const file = join(runDir, RECORD_OUT);
    let size: number;
    try {
      const s = lstatSync(file);
      if (!s.isFile()) return;
      size = s.size;
    } catch {
      return; // the step left no record
    }
    const out = size <= MAX_RECORD_BYTES ? parseRecordOut(readFileSync(file, "utf8")) : undefined;
    if (!out) {
      log?.("sonar: the scan record is not valid and is not kept");
      return;
    }
    const at = (deps.now?.() ?? new Date()).toISOString();
    (deps.keepRecord ?? keepSonarRecord)(grant.repoId, grant.project, { commit: out.commit, at, keys: out.keys }, out.base);
    log?.("sonar: the scan record is kept");
  } catch {
    log?.("sonar: the scan record could not be kept");
  }
}
