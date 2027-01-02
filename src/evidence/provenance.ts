import { execFile } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanEnv } from "../engine/diff.js";
import type { RunPolicy } from "../engine/policy-hooks.js";
import type { RunSummary } from "../engine/state.js";
import { compareCodeUnits } from "../code-unit-order.js";
import { dataHome } from "../auth/store.js";
import { blockDir, parseBlock } from "../flow/blocks.js";
import { SKILL_LOCK_FILE } from "../skills/lock.js";
import { claudePathVersionText, resolveClaudeBinAsync } from "../steps/claude.js";
import { resolveCodexBin } from "../steps/codex.js";
import { inheritedEnv } from "../steps/process.js";
import { canonicalJson } from "./canonical.js";
import { storedFlowHash } from "./finalize.js";
import { CommitSchema, sha256Hex } from "./identity.js";
import { BLOCK_ID_RE, PROVENANCE_SKILL_LOCK_FILES, ProvenanceFieldsSchema, type ProvenanceFields } from "./schema.js";
import { readPlainBytes } from "./stream.js";

/**
 * What a run records about its own setup (`run.provenance`, #2108). Gathering is made so that it can never hurt a run:
 * - it never throws, and it never waits for a process: the programs are asked in the background, once per program, and a value
 *   that is not ready when the event is written is "unknown";
 * - every program has a timeout (SIGKILL when it passes) and a small output cap;
 * - every fact is read on its own, so one that cannot be read is "unknown" and the others stay;
 * - the result is checked against the schema before it is handed over. Only version numbers, commit ids, hashes and ids go in.
 */

export const PROVENANCE_UNKNOWN = "unknown";
export const VERSION_PROBE_TIMEOUT_MS = 5_000;
const OUTPUT_CAP = 64 * 1024;
/** The most a block file or a lock file may be to be hashed here; a bigger one is "unknown" or left out. */
const FILE_MAX_BYTES = 256 * 1024;
/** The most entries of one block folder that are looked at. */
const BLOCK_ENTRIES_MAX = 200;

let packageVersion: string | undefined;

/** The version in package.json, or "unknown". Read once per process. */
export function foundryVersion(): string {
  if (packageVersion !== undefined) return packageVersion;
  try {
    const v = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown }).version;
    packageVersion = typeof v === "string" ? v : PROVENANCE_UNKNOWN;
  } catch {
    packageVersion = PROVENANCE_UNKNOWN;
  }
  return packageVersion;
}

/** The first release number (2.1.0, 0.46.0-alpha.1) in the first line of a program's output, or "unknown". */
export function versionNumberOf(text: string | undefined): string {
  if (typeof text !== "string") return PROVENANCE_UNKNOWN;
  const line = text.split("\n", 1)[0]!.slice(0, 200);
  return /(?<![\d.])(\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.]{1,40})?)/.exec(line)?.[1] ?? PROVENANCE_UNKNOWN;
}

export interface ProvenanceProbeDeps {
  /** Runs a program and gives what it printed. Must end by itself (a timeout) and reject on a failure. */
  run(bin: string, args: string[], cwd?: string): Promise<string>;
  codexBin(): string;
  claudePath(): Promise<string | null>;
  claudeBin(): Promise<string>;
  foundryDir: string;
  readPackageVersion(): string;
}

function defaultRun(bin: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      args,
      { encoding: "utf8", timeout: VERSION_PROBE_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: OUTPUT_CAP, ...(cwd ? { cwd } : {}), env: bin === "git" ? cleanEnv() : inheritedEnv() },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
    child.stdin?.end();
  });
}

const defaultDeps = (): ProvenanceProbeDeps => ({
  run: defaultRun,
  codexBin: resolveCodexBin,
  claudePath: () => claudePathVersionText(),
  claudeBin: () => resolveClaudeBinAsync(),
  foundryDir: join(dirname(fileURLToPath(import.meta.url)), "..", ".."),
  readPackageVersion: foundryVersion,
});

interface ProbeState {
  version: string;
  commit: string;
  codex: string;
  claude: string;
  /** Chosen programs: key `${agent}\0${bin}` → version; "unknown" until its probe ends. At most CHOSEN_PROGRAMS_MAX. */
  chosen: Map<string, string>;
  /** The deps probes may use; undefined when probes are off. */
  deps?: ProvenanceProbeDeps;
  pending: Promise<void>[];
}

/** The most chosen programs asked per process; a program beyond that is "unknown" and not started. */
const CHOSEN_PROGRAMS_MAX = 16;

// each probe keeps its result when it ends; nothing waits for it
function startJob(state: ProbeState, job: () => Promise<void>): void {
  try {
    state.pending.push(job().catch(() => undefined));
  } catch {
    // a probe that cannot be started stays "unknown"
  }
}

/**
 * The program a chosen name means, as the steps of the run find it: a bare name is looked up on PATH; a path with a folder part
 * is taken from the run's workspace (where the steps run). Undefined when that folder is not known.
 */
function chosenPath(bin: string, cwd: string | undefined): string | undefined {
  if (!bin.includes("/") || isAbsolute(bin)) return bin;
  return cwd !== undefined && isAbsolute(cwd) ? resolve(cwd, bin) : undefined;
}

/** The version of a chosen program: what is cached, else "unknown" while one bounded background probe runs. Never throws. */
function chosenVersion(state: ProbeState, agent: "claude" | "codex", bin: string, cwd: string | undefined): string {
  try {
    if (bin === "") return PROVENANCE_UNKNOWN;
    const target = chosenPath(bin, cwd);
    if (target === undefined) return PROVENANCE_UNKNOWN;
    const key = `${agent}\0${target}`;
    const known = state.chosen.get(key);
    if (known !== undefined) return known;
    const d = state.deps;
    if (!d || state.chosen.size >= CHOSEN_PROGRAMS_MAX) return PROVENANCE_UNKNOWN;
    state.chosen.set(key, PROVENANCE_UNKNOWN); // before the probe starts, so it is started once
    startJob(state, async () => {
      const text = agent === "claude" && target === "claude" ? await d.claudePath() : await d.run(target, ["--version"]);
      state.chosen.set(key, versionNumberOf(text ?? undefined));
    });
  } catch {
    // stays "unknown"
  }
  return PROVENANCE_UNKNOWN;
}

let probes: ProbeState | undefined;

/** The commit of the install folder, when that folder is the top of a git checkout (the output is "toplevel\nHEAD"). */
function installCommit(out: string, foundryDir: string): string {
  const [top, head] = out.trim().split("\n");
  if (!top || !CommitSchema.safeParse(head).success) return PROVENANCE_UNKNOWN;
  try {
    return realpathSync(top) === realpathSync(foundryDir) ? head! : PROVENANCE_UNKNOWN;
  } catch {
    return PROVENANCE_UNKNOWN;
  }
}

/**
 * Asks, in the background, for the versions a run records. Runs once per process (later calls do nothing) and never throws.
 * `FACTORY_NO_VERSION_PROBE=1` starts no program (tests), unless the caller gives its own `run`.
 */
export function startProvenanceProbes(deps?: Partial<ProvenanceProbeDeps>): void {
  if (probes) return;
  const state: ProbeState = { version: PROVENANCE_UNKNOWN, commit: PROVENANCE_UNKNOWN, codex: PROVENANCE_UNKNOWN, claude: PROVENANCE_UNKNOWN, chosen: new Map(), pending: [] };
  probes = state;
  try {
    const d: ProvenanceProbeDeps = { ...defaultDeps(), ...deps };
    state.version = versionNumberOf(d.readPackageVersion());
    if (process.env.FACTORY_NO_VERSION_PROBE === "1" && !deps?.run) return;
    state.deps = d;
    const start = (job: () => Promise<void>) => startJob(state, job);
    start(async () => {
      state.codex = versionNumberOf(await d.run(d.codexBin(), ["--version"]));
    });
    start(async () => {
      state.commit = installCommit(await d.run("git", ["rev-parse", "--show-toplevel", "HEAD"], d.foundryDir), d.foundryDir);
    });
    start(async () => {
      // the program a step would run: `claude` on PATH (the shared probe), or a chosen or bundled one, asked once with the bounded probe
      const bin = await d.claudeBin();
      const text = bin === "claude" ? await d.claudePath() : await d.run(bin, ["--version"]);
      state.claude = versionNumberOf(text ?? undefined);
    });
  } catch {
    // nothing is recorded that could not be read
  }
}

/** Tests: forget what the probes found, so the next start asks again. */
export function resetProvenanceProbes(): void {
  probes = undefined;
}

/** Tests only: resolves when every probe that was started has ended. */
export async function provenanceProbesSettled(): Promise<void> {
  await Promise.all(probes?.pending ?? []);
}

const safely = <T>(f: () => T, fallback: T): T => {
  try {
    return f();
  } catch {
    return fallback;
  }
};

/** What of a run the setup is read from. */
export type ProvenanceRun = Pick<RunSummary, "flow" | "flowDef" | "runDir" | "repo" | "roles" | "rolePins">;

type Hashed<K extends string> = { [P in K]: string } & { sha256: string };

/** The blocks of this run: those whose steps are all steps of the flow it runs, with the hash of the file. A repository block hides a built-in one of the same id. */
function blockHashes(run: ProvenanceRun):Hashed<"id">[] | typeof PROVENANCE_UNKNOWN {
  const steps = run.flowDef?.steps;
  if (!Array.isArray(steps)) return [];
  const inFlow = new Set(steps.map((s) => canonicalJson(s)));
  const seen = new Set<string>();
  const out: Hashed<"id">[] = [];
  for (const scope of ["repo", "global", "builtin"] as const) {
    if (scope === "repo" && !run.repo) continue;
    let names: string[];
    try {
      names = readdirSync(blockDir(scope, run.repo)).sort(compareCodeUnits).slice(0, BLOCK_ENTRIES_MAX);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      return PROVENANCE_UNKNOWN;
    }
    for (const file of names) {
      if (extname(file) !== ".yaml" && extname(file) !== ".yml") continue;
      const id = basename(file, extname(file));
      if (seen.has(id)) continue;
      seen.add(id);
      try {
        const bytes = readPlainBytes(join(blockDir(scope, run.repo), file), FILE_MAX_BYTES);
        if (!bytes || !BLOCK_ID_RE.test(id)) continue;
        const block = parseBlock(bytes.toString("utf8"), id);
        if (block.steps.every((s) => inFlow.has(canonicalJson(s)))) out.push({ id, sha256: sha256Hex(bytes) });
      } catch {
        // a block that cannot be read or parsed is not one this run can use
      }
    }
  }
  return out.sort((a, b) => compareCodeUnits(a.id, b.id)).slice(0, BLOCK_ENTRIES_MAX);
}

/** The skill locks of the run: its own `skill-lock.json` (once it exists) and the install's `skills.lock.json`. None when the flow has skills off. */
function skillLockHashes(run: ProvenanceRun): { file: (typeof PROVENANCE_SKILL_LOCK_FILES)[number]; sha256: string }[] {
  if (run.flowDef?.skills?.mode === "off") return [];
  const files: [(typeof PROVENANCE_SKILL_LOCK_FILES)[number], string][] = [
    ["skill-lock.json", join(run.runDir, "skill-lock.json")],
    ["skills.lock.json", join(dataHome(), SKILL_LOCK_FILE)],
  ];
  const out: { file: (typeof PROVENANCE_SKILL_LOCK_FILES)[number]; sha256: string }[] = [];
  for (const [file, path] of files) {
    try {
      const bytes = readPlainBytes(path, FILE_MAX_BYTES);
      if (bytes) out.push({ file, sha256: sha256Hex(bytes) });
    } catch {
      out.push({ file, sha256: PROVENANCE_UNKNOWN }); // there, but not a plain file of a size that is read here
    }
  }
  return out;
}

/**
 * The setup of this start of a run. Sync, never throws, never waits: a program that has not answered yet is "unknown".
 * `inContainer`: the steps run in the run's container, so the programs of this machine are not the ones that run them.
 */
export function gatherProvenance(run: ProvenanceRun, o: { inContainer: boolean; policy?: Pick<RunPolicy, "packHashes">; claudeBin?: string; codexBin?: string; cwd?: string }): ProvenanceFields {
  startProvenanceProbes();
  const state = probes;
  const agentVersion = (name: "claude" | "codex", bin: string | undefined): string => {
    if (o.inContainer || !state) return PROVENANCE_UNKNOWN;
    if (bin === undefined) return state[name];
    return chosenVersion(state, name, bin, o.cwd);
  };
  const unknown = PROVENANCE_UNKNOWN;
  const fields = {
    foundry: { version: state?.version ?? unknown, commit: state?.commit ?? unknown },
    node: versionNumberOf(process.versions.node),
    agents: { claude: agentVersion("claude", o.claudeBin), codex: agentVersion("codex", o.codexBin) },
    flow: { name: run.flow, sha256: safely(() => storedFlowHash(run), unknown) },
    blocks: safely(() => blockHashes(run), unknown),
    skillLocks: safely<ProvenanceFields["skillLocks"]>(() => skillLockHashes(run), unknown),
    policyPacks: safely<ProvenanceFields["policyPacks"]>(() => (o.policy ? o.policy.packHashes().sort((a, b) => compareCodeUnits(a.id, b.id)).slice(0, 100) : []), unknown),
  };
  const checked = ProvenanceFieldsSchema.safeParse(fields);
  if (checked.success) return checked.data;
  // a list that is not valid becomes "unknown" on its own; only then the whole event
  const lists = ProvenanceFieldsSchema.safeParse({ ...fields, blocks: unknown, skillLocks: unknown, policyPacks: unknown });
  if (lists.success) return lists.data;
  const flowName = ProvenanceFieldsSchema.shape.flow.shape.name.safeParse(run.flow);
  return {
    foundry: { version: unknown, commit: unknown },
    node: unknown,
    agents: { claude: unknown, codex: unknown },
    flow: { name: flowName.success ? flowName.data : unknown, sha256: unknown },
    blocks: unknown,
    skillLocks: unknown,
    policyPacks: unknown,
  };
}
