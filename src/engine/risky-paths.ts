// Risky paths (#1127): the `risky_paths` list of .claude-factory/config.yaml, which areas a story touches, and the proof
// report of their chain tests. tools/risky-check.mjs runs the tests; no test is run here. `loadRepoVars` is not involved.
//
// The required areas are the union of the config at the story's base, at HEAD and in the working tree, so a story cannot
// remove its own check. Errors name a field, never a value: the config is repository text.
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { RELIABILITY_RESULTS } from "../evidence/schema.js";
import { cleanEnv, SAFE_OPTIONS } from "./diff.js";
import { compareCodeUnits } from "../code-unit-order.js";

export const RISKY_CONFIG_PATH = ".claude-factory/config.yaml";
export const RISKY_REPORT_FILE = "risky-check.json";
export const RISKY_LIMITS = { areas: 30, paths: 50, tests: 20, name: 40, path: 200, notes: 10, listed: 20, text: 300 } as const;
/** The prefixes one area can have: the union of the three configs that are read. */
const MAX_UNION_PATHS = 3 * RISKY_LIMITS.paths;
export const RISKY_CONFIG_MAX_BYTES = 1024 * 1024;
export const RISKY_REPORT_MAX_BYTES = 4 * 1024 * 1024;
/** All the tests one valid config can name; a union of configs may not name more. */
const MAX_REQUIRED = RISKY_LIMITS.areas * RISKY_LIMITS.tests;

export interface RiskyArea {
  name: string;
  paths: string[];
  chain_tests: string[];
}

export class RiskyConfigError extends Error {
  constructor(
    readonly field: string,
    reason: string,
  ) {
    super(`${field} ${reason}`);
  }
}

const NOT_SAFE = "is not a safe path";
/** A path inside the repository, with "/" between its parts; a prefix may end in "/". */
export function safePath(path: string, prefix: boolean): boolean {
  if (!/^[A-Za-z0-9_./@+-]+$/.test(path)) return false;
  const body = prefix && path.endsWith("/") ? path.slice(0, -1) : path;
  return body.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}
const pathSchema = (prefix: boolean) => z.string().max(RISKY_LIMITS.path).refine((p) => safePath(p, prefix), NOT_SAFE);

const AreaSchema = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  paths: z.array(pathSchema(true)).min(1).max(RISKY_LIMITS.paths),
  chain_tests: z.array(pathSchema(false)).min(1).max(RISKY_LIMITS.tests),
});
const AreasSchema = z.array(AreaSchema).max(RISKY_LIMITS.areas);

const fieldName = (path: readonly PropertyKey[]): string =>
  path.reduce<string>((out, key) => (typeof key === "number" ? `${out}[${key}]` : `${out}.${String(key)}`), "risky_paths");

// Fixed texts per kind of problem: a message of zod may quote values or key names.
const REASONS: Record<string, string> = {
  unrecognized_keys: "has an unknown field",
  invalid_type: "has the wrong type or is missing",
  too_small: "is empty",
  too_big: "is too long",
  invalid_format: "is not a valid name",
  custom: NOT_SAFE,
};

/** The areas of a config file's text; [] when it has no `risky_paths`. Throws RiskyConfigError. */
export function parseRiskyPaths(text: string): RiskyArea[] {
  let doc: unknown;
  try {
    doc = parse(text, { logLevel: "error" });
  } catch {
    throw new RiskyConfigError("(file)", "is not valid YAML");
  }
  if (doc === null || doc === undefined) return [];
  if (typeof doc !== "object" || Array.isArray(doc)) throw new RiskyConfigError("(file)", "is not a list of settings");
  if (!Object.hasOwn(doc, "risky_paths")) return [];
  const res = AreasSchema.safeParse((doc as Record<string, unknown>)["risky_paths"]);
  if (!res.success) {
    const issue = res.error.issues[0];
    throw new RiskyConfigError(fieldName(issue?.path ?? []), REASONS[issue?.code ?? ""] ?? "is not valid");
  }
  const seen = new Set<string>();
  res.data.forEach((area, i) => {
    if (seen.has(area.name)) throw new RiskyConfigError(fieldName([i, "name"]), "is used twice");
    seen.add(area.name);
  });
  return res.data;
}

/** The union of the lists, by area name, in first-seen order. */
export function mergeAreas(...lists: RiskyArea[][]): RiskyArea[] {
  const byName = new Map<string, { paths: Set<string>; tests: Set<string> }>();
  for (const area of lists.flat()) {
    const e = byName.get(area.name) ?? { paths: new Set<string>(), tests: new Set<string>() };
    for (const p of area.paths) e.paths.add(p);
    for (const t of area.chain_tests) e.tests.add(t);
    byName.set(area.name, e);
  }
  return [...byName].map(([name, e]) => ({ name, paths: [...e.paths], chain_tests: [...e.tests] }));
}

export interface TouchedArea {
  name: string;
  changed: string[];
  /** The path prefixes of the area that match a changed file. */
  paths: string[];
}

/** The areas that a changed file belongs to. A path is a prefix of the file name. */
export function touchedAreas(areas: RiskyArea[], changed: readonly string[]): TouchedArea[] {
  return areas
    .map((a) => ({
      name: a.name,
      changed: changed.filter((f) => a.paths.some((p) => f.startsWith(p))),
      paths: a.paths.filter((p) => changed.some((f) => f.startsWith(p))),
    }))
    .filter((a) => a.changed.length > 0);
}

export interface RequiredTest {
  file: string;
  areas: string[];
}

/** The chain tests of the touched areas, each once. */
export function requiredTests(areas: RiskyArea[], touched: { name: string }[]): RequiredTest[] {
  const names = new Set(touched.map((t) => t.name));
  const byFile = new Map<string, string[]>();
  for (const area of areas) {
    if (!names.has(area.name)) continue;
    for (const file of area.chain_tests) byFile.set(file, [...(byFile.get(file) ?? []), area.name]);
  }
  return [...byFile].map(([file, list]) => ({ file, areas: list }));
}

// ── git ──

export type RiskyGit = (args: readonly string[]) => { status: number | null; stdout: Buffer };

/** Git with a clean environment, no hooks, no monitor and no fetch. */
export function riskyGit(cwd: string, extraEnv: Record<string, string> = {}): RiskyGit {
  const env = cleanEnv({ GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", ...extraEnv });
  return (args) => {
    const r = spawnSync("git", [...SAFE_OPTIONS, "-c", "protocol.allow=never", ...args], {
      cwd,
      env,
      timeout: 30_000,
      killSignal: "SIGKILL",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { status: r.error ? null : r.status, stdout: r.stdout ?? Buffer.alloc(0) };
  };
}

/** The merge base with the develop, main or default branch: the first of these that exists and has one. */
export function storyBase(git: RiskyGit, develop?: string): string | undefined {
  const own = develop && /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(develop) ? develop : "develop";
  const refs = [`refs/remotes/origin/${own}`, `refs/heads/${own}`, "refs/remotes/origin/main", "refs/heads/main", "refs/remotes/origin/HEAD"];
  for (const ref of refs) {
    if (git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).status !== 0) continue;
    const r = git(["merge-base", "HEAD", ref]);
    if (r.status === 0) return r.stdout.toString("utf8").trim();
  }
  return undefined;
}

export type ConfigText = { text?: string } | { error: string };

const NOT_A_FILE = "the config is not a regular file";
const TOO_BIG = "the config is too large";
const UNREADABLE = "the config cannot be read";

/** The config file of a commit; no text when the commit has none. */
export function configAt(git: RiskyGit, rev: string): ConfigText {
  const entry = (path: string): { mode: string; sha: string } | undefined | null => {
    const r = git(["ls-tree", "-z", rev, "--", path]);
    if (r.status !== 0) return null;
    const m = /^(\d+) \w+ ([0-9a-f]+)\t/.exec(r.stdout.toString("utf8"));
    return m ? { mode: m[1]!, sha: m[2]! } : undefined;
  };
  // A link in place of the folder would hide the file from ls-tree.
  const folder = entry(".claude-factory");
  if (folder === null) return { error: UNREADABLE };
  if (folder && folder.mode !== "040000") return { error: NOT_A_FILE };
  const file = entry(RISKY_CONFIG_PATH);
  if (file === null) return { error: UNREADABLE };
  if (!file) return {};
  if (file.mode !== "100644" && file.mode !== "100755") return { error: NOT_A_FILE };
  const blob = git(["cat-file", "blob", file.sha]);
  if (blob.status !== 0) return { error: UNREADABLE };
  return blob.stdout.length > RISKY_CONFIG_MAX_BYTES ? { error: TOO_BIG } : { text: blob.stdout.toString("utf8") };
}

/** The config file of the working tree; links are not followed. */
export function workingConfig(cwd: string): ConfigText {
  try {
    if (!lstatSync(join(cwd, ".claude-factory")).isDirectory()) return { error: NOT_A_FILE };
    const path = join(cwd, RISKY_CONFIG_PATH);
    const stat = lstatSync(path);
    if (!stat.isFile()) return { error: NOT_A_FILE };
    if (stat.size > RISKY_CONFIG_MAX_BYTES) return { error: TOO_BIG };
    return { text: readFileSync(path, "utf8") };
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? {} : { error: UNREADABLE };
  }
}

/**
 * Everything changed since the base: committed, staged, unstaged and untracked; a rename counts as both names. Each part
 * is read on its own: a committed change that the working tree took back would not show in a diff against the base.
 */
export function changedFiles(git: RiskyGit, base: string): string[] | undefined {
  const diff = ["diff", "--name-only", "-z", "--no-renames", "--no-relative", "--no-ext-diff", "--no-textconv"];
  const parts = [[...diff, base, "HEAD", "--"], [...diff, "--cached", "HEAD", "--"], [...diff, "--"], ["ls-files", "-z", "--others", "--exclude-standard"]];
  const out = new Set<string>();
  for (const args of parts) {
    const r = git(args);
    if (r.status !== 0) return undefined;
    for (const name of r.stdout.toString("utf8").split("\0")) if (name) out.add(name);
  }
  return [...out].sort(compareCodeUnits);
}

// ── the plan ──

export interface RiskyPlan {
  status: "none" | "check" | "cannot-check";
  base?: string;
  head?: string;
  notes: string[];
  /** Something that never lets the check pass, whatever the tests say. */
  blocked: boolean;
  touched: TouchedArea[];
  tests: RequiredTest[];
}

/** What has to be checked in the repository at `cwd` (its top folder). */
export function planRiskyCheck(cwd: string, env: NodeJS.ProcessEnv = process.env): RiskyPlan {
  const plan: RiskyPlan = { status: "cannot-check", notes: [], blocked: false, touched: [], tests: [] };
  const fail = (note: string): RiskyPlan => ({ ...plan, status: "cannot-check", blocked: true, notes: [...plan.notes, note] });
  const areasOf = (config: ConfigText, where: string): RiskyArea[] | undefined => {
    try {
      if ("error" in config) throw new Error(config.error);
      return config.text === undefined ? [] : parseRiskyPaths(config.text);
    } catch (e) {
      plan.notes.push(`${RISKY_CONFIG_PATH} ${where}: ${(e as Error).message}`);
      return undefined;
    }
  };
  const working = areasOf(workingConfig(cwd), "in the working tree");
  if (!working) plan.blocked = true;

  const git = riskyGit(cwd);
  const prefix = git(["rev-parse", "--show-prefix"]);
  if (prefix.status !== 0 || prefix.stdout.toString("utf8").trim()) return fail("this folder is not the top of a git repository");
  const headRun = git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (headRun.status !== 0) return fail("HEAD cannot be read");
  plan.head = headRun.stdout.toString("utf8").trim();
  const head = areasOf(configAt(git, plan.head), "at HEAD");
  if (!head) return fail("the config at HEAD is not valid");

  plan.base = storyBase(git, env["FACTORY_VAR_DEVELOP_BRANCH"]);
  if (!plan.base) {
    if (head.length || working?.length || plan.blocked) return fail("no merge base with a develop, main or default branch");
    return { ...plan, status: "none", notes: ["no merge base with a develop, main or default branch; no risky paths are configured"] };
  }
  const base = areasOf(configAt(git, plan.base), "at the story base");
  if (!base) return fail("the config at the story base is not valid");

  const areas = mergeAreas(base, head, working ?? []);
  if (!areas.length) return { ...plan, status: plan.blocked ? "cannot-check" : "none" };
  if (areas.length > RISKY_LIMITS.areas) return fail("the configs together name too many areas");
  const changed = changedFiles(git, plan.base);
  if (!changed) return fail("the changed files cannot be read");
  plan.touched = touchedAreas(areas, changed);
  const tests = requiredTests(areas, plan.touched);
  if (tests.length > MAX_REQUIRED) return fail("the configs together name too many chain tests");
  plan.tests = tests;
  plan.status = tests.length ? "check" : plan.blocked ? "cannot-check" : "none";
  return plan;
}

// ── the report ──

const RESULTS = RELIABILITY_RESULTS;
const STATUSES = ["running", "none", "ok", "missing", "cannot-check"] as const;
export type RiskyTestResult = (typeof RESULTS)[number];
export type RiskyStatus = Exclude<(typeof STATUSES)[number], "running">;

const short = z.string().max(RISKY_LIMITS.text);
const areaName = z.string().max(RISKY_LIMITS.name);
const ReportSchema = z.strictObject({
  version: z.literal(1),
  status: z.enum(STATUSES),
  base: z.string().max(64).optional(),
  head: z.string().max(64).optional(),
  notes: z.array(short).max(RISKY_LIMITS.notes),
  blocked: z.boolean(),
  areas: z
    .array(
      z.strictObject({
        name: areaName,
        // absent in a report of an older tool
        paths: z.array(z.string().max(RISKY_LIMITS.path)).max(MAX_UNION_PATHS).optional(),
        changed: z.array(short).max(RISKY_LIMITS.listed),
        more: z.number().int().min(0),
      }),
    )
    .max(RISKY_LIMITS.areas),
  tests: z
    .array(z.strictObject({ file: z.string().max(RISKY_LIMITS.path), areas: z.array(areaName).max(RISKY_LIMITS.areas), result: z.enum(RESULTS), detail: short }))
    .max(MAX_REQUIRED),
});
export type RiskyReport = z.infer<typeof ReportSchema>;

/** The report of a plan before any test ran. Long texts are cut so they fit. */
export function newRiskyReport(plan: RiskyPlan): RiskyReport {
  const cut = (s: string) => s.slice(0, RISKY_LIMITS.text);
  return {
    version: 1,
    status: "running",
    ...(plan.base ? { base: plan.base } : {}),
    ...(plan.head ? { head: plan.head } : {}),
    notes: plan.notes.slice(0, RISKY_LIMITS.notes).map(cut),
    blocked: plan.blocked,
    areas: plan.touched.map((a) => ({
      name: a.name,
      paths: a.paths,
      changed: a.changed.slice(0, RISKY_LIMITS.listed).map(cut),
      more: Math.max(0, a.changed.length - RISKY_LIMITS.listed),
    })),
    tests: plan.tests.map((t) => ({ file: t.file, areas: t.areas, result: "pending", detail: "" })),
  };
}

/**
 * The verdict. A check that is incomplete (no slot, out of time, not finished) is never "missing": it must not cost a
 * code-fix round. The single results stay in the report.
 */
export function riskyStatus(r: Pick<RiskyReport, "tests" | "blocked">): RiskyStatus {
  const has = (...results: RiskyTestResult[]) => r.tests.some((t) => results.includes(t.result));
  if (!r.tests.length) return r.blocked ? "cannot-check" : "none";
  if (has("pending", "no-slot", "timeout")) return "cannot-check";
  if (has("failed", "not-run")) return "missing";
  return has("no-proof") || r.blocked ? "cannot-check" : "ok";
}

/** Writes <run-dir>/risky-check.json through a temp file; throws when it is not valid, too large or cannot be written. */
export function writeRiskyReport(runDir: string, report: RiskyReport): void {
  const text = `${JSON.stringify(ReportSchema.parse(report))}\n`;
  if (Buffer.byteLength(text) > RISKY_REPORT_MAX_BYTES) throw new Error("the report is too large");
  mkdirSync(runDir, { recursive: true });
  const path = join(runDir, RISKY_REPORT_FILE);
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** The report; undefined when it is missing, not a file, over the limit or not valid. */
export function readRiskyReport(runDir: string): RiskyReport | undefined {
  try {
    const path = join(runDir, RISKY_REPORT_FILE);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > RISKY_REPORT_MAX_BYTES) return undefined;
    const res = ReportSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return res.success ? res.data : undefined;
  } catch {
    return undefined;
  }
}
