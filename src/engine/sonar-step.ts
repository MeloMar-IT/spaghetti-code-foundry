import { findLocalRepo, findOwnedProject, getRepo, repoIdsOf, type RepoRecord } from "../auth/repos.js";
import { isLocalRepoName } from "../auth/local-repo.js";
import { sonarUrl, type Config } from "../config.js";
import type { Flow, Step } from "../flow/schema.js";
import { appBase } from "../public-url.js";
import { sonarTokenForScan } from "../sonar.js";
import { ensureSonarProject, sonarOn, type SonarEnsureResult } from "../sonar-project.js";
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
    if (view.unverified === true) return give("fail", "the SonarQube project could not be checked");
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
