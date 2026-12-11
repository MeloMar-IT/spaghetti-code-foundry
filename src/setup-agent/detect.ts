/**
 * Reads a checked-out repository and returns what the setup agent needs to know: main language, build and test
 * commands, test runners, CI files, branches and the number of test files.
 *
 * Read-only and bounded: no process, no network, no write; symlinks are never followed; every limit can only be
 * lowered (DETECT_LIMITS). Text from the repository reaches the result only through strict patterns (identifiers,
 * branch names, relative paths), but it stays untrusted when it goes into a prompt.
 *
 * "No tests": a test command that only follows from a build file (go.mod, Cargo.toml, gradlew, pom.xml) is given
 * only when test files were seen. A test command written down by a person (package.json script, Makefile target,
 * pyproject, pinned in config) is kept. Test files are found by file name, so inline tests (Rust) are not counted.
 */
import { lstatSync, opendirSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { dependenciesIn, commandsIn, type RawFinding } from "../skills/repo-profile-detect.js";
import { languageOf, skipDir, skipFile } from "../skills/repo-profile-rules.js";
import { cmp, guardedRead, readBranches, type ByteBudget } from "./detect-git.js";
import {
  ciSystemOf, DETECT_LIMITS, isTestFile, NON_CODE_LANGUAGES, runnerOfConfig, runnerOfDependency, runnersOfTestScript,
  type DetectLimitName,
} from "./detect-rules.js";

export { readBranches } from "./detect-git.js";

const int = z.number().int().nonnegative();
const name = z.string().min(1).max(64);

export const DetectedCommandSchema = z
  .object({ name: z.enum(["build", "test", "lint"]), command: z.string().min(1).max(120), path: z.string().min(1).max(200), detector: z.string().min(1).max(64) })
  .strict();

export const RepoDetectionSchema = z
  .object({
    version: z.literal(1),
    language: z.string().nullable(),
    languages: z.array(z.object({ name, files: int }).strict()).max(30),
    build: DetectedCommandSchema.nullable(),
    test: DetectedCommandSchema.nullable(),
    commands: z.array(DetectedCommandSchema).max(20),
    testRunners: z.array(z.object({ name, path: z.string().min(1).max(200), reason: z.string().min(1).max(120) }).strict()).max(20),
    ci: z.array(z.object({ system: name, path: z.string().min(1).max(200) }).strict()).max(50),
    branches: z
      .object({
        git: z.boolean(),
        current: z.string().nullable(),
        detached: z.boolean(),
        default: z.string().nullable(),
        local: z.array(z.string().max(200)).max(500),
        remote: z.array(z.string().max(200)).max(500),
      })
      .strict(),
    testSuite: z.object({ files: int }).strict(),
    stats: z.object({ files: int, directories: int, bytesRead: int }).strict(),
    truncated: z.object({ files: z.boolean(), bytes: z.boolean(), refs: z.boolean(), output: z.boolean() }).strict(),
  })
  .strict();

export type RepoDetection = z.infer<typeof RepoDetectionSchema>;
export type DetectedCommand = z.infer<typeof DetectedCommandSchema>;

export interface DetectOptions {
  /** Can only lower a limit; a value that is not a positive whole number is ignored. */
  limits?: Partial<Record<DetectLimitName, number>>;
}

type Limits = { -readonly [K in DetectLimitName]: number };

const lower = (v: unknown, max: number) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? Math.min(v, max) : max);

function effectiveLimits(o: DetectOptions["limits"]): Limits {
  const l: Limits = { ...DETECT_LIMITS };
  if (o) for (const k of Object.keys(DETECT_LIMITS) as DetectLimitName[]) l[k] = lower(o[k], DETECT_LIMITS[k]);
  return l;
}

const OUT = { languages: 30, commands: 20, runners: 20, ci: 50 } as const;
const PATH_MAX = 200;
const CONFIG_PATH = ".claude-factory/config.yaml";
const READ_FILE = /^(?:package\.json|composer\.json|go\.mod|Cargo\.toml|pyproject\.toml|requirements[\w.-]*\.txt|pom\.xml|build\.gradle(?:\.kts)?|Gemfile|Makefile)$/;
const SEE_FILE = /^(?:pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|gradlew)$/;
const NO_TEST = /no test specified/;
const BAD_NAME = /[\u0000-\u001f\u007f\\]/;
/** Commands that come from a build file alone: they show tooling, not tests. */
const IMPLIED = new Set(["command-go", "command-cargo", "command-gradle", "command-maven"]);

const dirOf = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf("/")));
const baseOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const depthOf = (p: string) => (p === "" ? 0 : p.split("/").length);

function listDir(abs: string, max: number): { names: string[]; more: boolean } | undefined {
  let d;
  try {
    d = opendirSync(abs);
  } catch {
    return undefined;
  }
  const names: string[] = [];
  let more = false;
  try {
    for (let e = d.readSync(); e; e = d.readSync()) {
      if (names.length >= max) {
        more = true;
        break;
      }
      names.push(e.name);
    }
  } catch {
    /* keep what was read */
  } finally {
    try {
      d.closeSync();
    } catch {
      /* ignore */
    }
  }
  return { names, more };
}

interface Walk {
  languages: Map<string, number>;
  ci: { system: string; path: string }[];
  testPaths: string[];
  configRunners: { name: string; path: string }[];
  toRead: string[];
  files: number;
  dirs: number;
  truncated: boolean;
}

function walk(root: string, L: Limits): Walk {
  const w: Walk = { languages: new Map(), ci: [], testPaths: [], configRunners: [], toRead: [], files: 0, dirs: 0, truncated: false };
  const queue: { rel: string; depth: number }[] = [{ rel: "", depth: 0 }];
  for (let qi = 0; qi < queue.length; qi++) {
    const { rel, depth } = queue[qi]!;
    if (w.dirs >= L.directories) {
      w.truncated = true;
      break;
    }
    w.dirs++;
    const listing = listDir(rel ? join(root, rel) : root, L.dirEntries);
    if (!listing) continue;
    if (listing.more) {
      w.truncated = true; // which entries come first depends on the file system: leave the folder out whole
      continue;
    }
    const names = listing.names.filter((n) => !BAD_NAME.test(n) && (rel ? rel.length + 1 + n.length : n.length) <= PATH_MAX).sort(cmp);
    for (const n of names) {
      const r = rel ? `${rel}/${n}` : n;
      let st;
      try {
        st = lstatSync(join(root, r));
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (skipDir(n)) continue;
        if (depth + 1 > L.depth) w.truncated = true;
        else queue.push({ rel: r, depth: depth + 1 });
      } else if (st.isFile()) {
        if (w.files >= L.files) {
          w.truncated = true;
          return w;
        }
        w.files++;
        if (skipFile(r)) continue;
        collect(w, r, n);
      }
    }
  }
  return w;
}

function collect(w: Walk, r: string, n: string): void {
  const lang = languageOf(r);
  if (lang && !NON_CODE_LANGUAGES.has(lang)) w.languages.set(lang, (w.languages.get(lang) ?? 0) + 1);
  const ci = ciSystemOf(r);
  if (ci) w.ci.push({ system: ci, path: r });
  if (isTestFile(r)) w.testPaths.push(r);
  const rc = runnerOfConfig(r);
  if (rc) w.configRunners.push({ name: rc, path: r });
  if (READ_FILE.test(n) || SEE_FILE.test(n) || r === CONFIG_PATH) w.toRead.push(r);
}

function primaryLanguages(counts: Map<string, number>): { name: string; files: number }[] {
  return [...counts].map(([n, files]) => ({ name: n, files })).sort((a, b) => b.files - a.files || cmp(a.name, b.name));
}

function toCommand(f: RawFinding, fallbackPath: string): DetectedCommand | undefined {
  if (f.value === undefined || (f.name !== "build" && f.name !== "test" && f.name !== "lint")) return undefined;
  const path = f.path ?? fallbackPath;
  if (path === "" || path.length > PATH_MAX || f.detector.length > 64) return undefined;
  return { name: f.name, command: f.value, path, detector: f.detector };
}

/** Test files that belong to the folder `dir` (or any folder, for the root) and fit the ecosystem of a build file detector. */
const TEST_OF: Record<string, RegExp> = {
  "command-go": /_test\.go$/,
  "command-cargo": /\.rs$/,
  "command-gradle": /\.(?:java|kt|scala|groovy)$/,
  "command-maven": /\.(?:java|kt|scala|groovy)$/,
};
const inDir = (p: string, dir: string) => dir === "" || p.startsWith(`${dir}/`);
function hasTestsFor(w: Walk, dir: string, detector: string): boolean {
  const re = TEST_OF[detector];
  return re !== undefined && w.testPaths.some((p) => inDir(p, dir) && re.test(p));
}

/** Pinned commands first, then the commands of each folder: root, then by depth, then by path. */
function findCommands(texts: Map<string, string | undefined>, w: Walk): { all: DetectedCommand[]; build: DetectedCommand | null; test: DetectedCommand | null } {
  const dirs = new Map<string, Map<string, string | undefined>>();
  for (const [p, t] of texts) {
    if (p === CONFIG_PATH) continue;
    const d = dirOf(p);
    if (!dirs.has(d)) dirs.set(d, new Map());
    dirs.get(d)!.set(p, t);
  }
  const cands: DetectedCommand[] = [];
  const cfg = texts.get(CONFIG_PATH);
  if (cfg !== undefined) {
    for (const f of commandsIn("", new Map([[CONFIG_PATH, cfg]]))) {
      const c = toCommand(f, CONFIG_PATH);
      if (c) cands.push(c);
    }
  }
  const order = [...dirs.keys()].sort((a, b) => depthOf(a) - depthOf(b) || cmp(a, b));
  for (const d of order) {
    for (const f of commandsIn(d, dirs.get(d)!)) {
      const c = toCommand(f, d);
      // A test command that follows from a build file alone needs test files of its own ecosystem in its folder.
      const implied = c !== undefined && c.name === "test" && IMPLIED.has(c.detector);
      if (c && !(implied && !hasTestsFor(w, dirOf(c.path), c.detector))) cands.push(c);
    }
  }
  const build = cands.find((c) => c.name === "build") ?? null;
  const test = cands.find((c) => c.name === "test") ?? null;
  return { all: cands, build, test };
}

function findRunners(texts: Map<string, string | undefined>, w: Walk): { name: string; path: string; reason: string }[] {
  const found = new Map<string, { name: string; path: string; reason: string }>();
  const put = (n: string, path: string, reason: string) => {
    if (!found.has(n)) found.set(n, { name: n, path, reason });
  };
  for (const c of w.configRunners) put(c.name, c.path, "config file");
  const paths = [...texts.keys()].sort((a, b) => depthOf(dirOf(a)) - depthOf(dirOf(b)) || cmp(a, b));
  for (const p of paths) {
    const t = texts.get(p);
    if (t === undefined) continue;
    const b = baseOf(p);
    if (b === "go.mod" && hasTestsFor(w, dirOf(p), "command-go")) put("go-test", p, "go.mod and _test.go files");
    if (b === "Cargo.toml" && hasTestsFor(w, dirOf(p), "command-cargo")) put("cargo-test", p, "Cargo.toml and test files");
    if (b === "package.json") {
      try {
        const scripts = (JSON.parse(t) as { scripts?: Record<string, unknown> } | null)?.scripts;
        const body = scripts && typeof scripts === "object" ? scripts.test : undefined;
        if (typeof body === "string" && !NO_TEST.test(body)) for (const r of runnersOfTestScript(body)) put(r, p, "test script");
      } catch {
        /* not JSON */
      }
    }
    for (const d of dependenciesIn(p, t)) {
      const r = runnerOfDependency(d.name);
      if (r) put(r, p, "dependency");
    }
  }
  return [...found.values()].sort((a, b) => cmp(a.name, b.name));
}

/** Reads the folder; writes nothing, starts no process. Throws Error("not a folder") only when root is not a directory. */
export function detectRepository(root: string, opts: DetectOptions = {}): RepoDetection {
  let isDir = false;
  try {
    isDir = statSync(root).isDirectory();
  } catch {
    /* not a folder */
  }
  if (!isDir) throw new Error("not a folder");
  const L = effectiveLimits(opts.limits);
  const w = walk(root, L);
  const budget: ByteBudget = { used: 0, truncated: false };

  const texts = new Map<string, string | undefined>();
  for (const p of [...w.toRead].sort((a, b) => depthOf(dirOf(a)) - depthOf(dirOf(b)) || cmp(a, b))) {
    const see = SEE_FILE.test(baseOf(p));
    texts.set(p, see ? undefined : guardedRead(join(root, p), L.fileBytes, budget, L.totalBytes));
  }

  const cmds = findCommands(texts, w);
  const runners = findRunners(texts, w);
  const languages = primaryLanguages(w.languages);
  const ci = [...w.ci].sort((a, b) => cmp(a.path, b.path));

  // Output caps: the chosen build and test commands stay, the rest is cut in discovery order.
  const chosen = [cmds.build, cmds.test].filter((c): c is DetectedCommand => c !== null);
  const rest = cmds.all.filter((c) => !chosen.includes(c));
  const commands = [...chosen, ...rest].slice(0, OUT.commands);
  const outputCut =
    languages.length > OUT.languages || cmds.all.length > OUT.commands || runners.length > OUT.runners || ci.length > OUT.ci;

  const git = readBranches(root, L, budget);
  const { truncated: refsCut, ...branches } = git;

  return RepoDetectionSchema.parse({
    version: 1,
    language: languages[0]?.name ?? null,
    languages: languages.slice(0, OUT.languages),
    build: cmds.build,
    test: cmds.test,
    commands,
    testRunners: runners.slice(0, OUT.runners),
    ci: ci.slice(0, OUT.ci),
    branches,
    testSuite: { files: w.testPaths.length },
    stats: { files: w.files, directories: w.dirs, bytesRead: budget.used },
    truncated: { files: w.truncated, bytes: budget.truncated, refs: refsCut, output: outputCut },
  });
}
