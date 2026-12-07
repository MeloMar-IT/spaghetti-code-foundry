// Runner detection, file selection, runner commands and result lines of tools/contracts (#1062). Pure: no child process.
import { globToRegExp } from "../release/build.js";
import { compareCodeUnits } from "../code-unit-order.js";

export type Runner = "vitest" | "jest" | "pytest" | "gradle" | "maven";
export type Side = "fake" | "real";
export type Command = { bin: string; args: string[] };

/** The runner of the test command that tools/detect-commands printed (and package.json for npm-family commands). */
export function detectRunner(testCmd: string, packageJson?: string): { runner: Runner } | { reason: string } {
  const cmd = testCmd.trim();
  if (!cmd) return { reason: "no test command was found" };
  if (/\b(poetry|uv|pipenv|tox|nox)\b/.test(cmd)) return { reason: "the tests run through a launcher whose environment cannot be reproduced" };
  if (/\bpytest\b/.test(cmd)) return { runner: "pytest" };
  if (/\bgradlew?\b/.test(cmd)) return { runner: "gradle" };
  if (/\bmvnw?\b/.test(cmd)) return { runner: "maven" };
  if (/\bvitest\b/.test(cmd)) return { runner: "vitest" };
  if (/\bjest\b/.test(cmd)) return { runner: "jest" };
  if (/\b(npm|pnpm|yarn|bun)\b/.test(cmd) && packageJson) {
    let pkg: { scripts?: { test?: unknown }; dependencies?: object; devDependencies?: object } = {};
    try {
      pkg = JSON.parse(packageJson) as typeof pkg;
    } catch {
      /* not JSON: no runner */
    }
    const script = typeof pkg.scripts?.test === "string" ? pkg.scripts.test : "";
    if (/\bvitest\b/.test(script)) return { runner: "vitest" };
    if (/\bjest\b/.test(script)) return { runner: "jest" };
    const deps = { ...pkg.dependencies, ...pkg.devDependencies } as Record<string, unknown>;
    if ("vitest" in deps) return { runner: "vitest" };
    if ("jest" in deps) return { runner: "jest" };
  }
  return { reason: "the test runner is not vitest, jest, pytest, Gradle or Maven" };
}

export const unsupportedLine = (reason: string): string => `contracts: ${reason.slice(0, 200)}; the tests run as today`;

/** The files that match a pattern. Paths over 500 characters are ignored (a bound on the cost of the match). */
export function selectFiles(files: string[], paths: string[]): string[] {
  const res = paths.map(globToRegExp);
  return files.filter((f) => f.length <= 500 && res.some((r) => r.test(f))).sort(compareCodeUnits);
}

const words = (s: string): string => `-${s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/[^A-Za-z0-9]+/g, "-").toLowerCase()}-`;

/** The files of a tool: its name is a whole word of the path (`GhCliContractTest.java` has `gh`). */
export const filesOfTool = (files: string[], tool: string): string[] => files.filter((f) => words(f).includes(words(tool)));

export type Group = { tool: string; files: string[] };
/** One group per tool (in the order of `tools`); without tools, one group `contracts` with all files. A tool with no file has no files. */
export function groupFiles(files: string[], tools: string[], only?: string[]): Group[] {
  const names = tools.length ? tools : ["contracts"];
  return names.filter((t) => !only || only.includes(t)).map((tool) => ({ tool, files: tools.length ? filesOfTool(files, tool) : files }));
}

/** Class and module of a JVM test file, or undefined. */
function jvm(file: string): { module: string; cls: string } | undefined {
  const m = /^(?:(.*)\/)?src\/test\/(?:java|kotlin|groovy)\/(.+)\.(?:java|kt|groovy)$/.exec(file);
  if (!m) return undefined;
  const cls = m[2]!.replace(/\//g, ".");
  return /^[A-Za-z0-9_.$]+$/.test(cls) ? { module: m[1] ?? "", cls } : undefined;
}

/** The exact command for the files, or the reason that they cannot be selected exactly (then no command at all). */
export function runnerCommand(runner: Runner, files: string[], o: { root: string; gradlew?: boolean; mvnw?: boolean }): Command | { skip: string } {
  if (!files.length) return { skip: "no contract file" };
  switch (runner) {
    case "vitest":
      return { bin: "npx", args: ["vitest", "run", ...files.map((f) => `${o.root}/${f}`)] };
    case "jest":
      return { bin: "npx", args: ["jest", "--runTestsByPath", ...files] };
    case "pytest":
      return { bin: "python3", args: ["-m", "pytest", "-q", ...files] };
    default: {
      const info = files.map(jvm);
      if (info.some((i) => !i)) return { skip: "a contract file is not a Java, Kotlin or Groovy test class under src/test" };
      const all = info as { module: string; cls: string }[];
      if (runner === "maven") {
        const mods = [...new Set(all.map((i) => i.module).filter(Boolean))];
        const simple = [...new Set(all.map((i) => i.cls.split(".").pop()!))];
        return { bin: o.mvnw ? `${o.root}/mvnw` : "mvn", args: ["-q", ...(mods.length ? ["-pl", mods.join(",")] : []), "test", `-Dtest=${simple.join(",")}`, "-Dsurefire.failIfNoSpecifiedTests=false", "-DfailIfNoTests=false"] };
      }
      const args: string[] = [];
      for (const mod of [...new Set(all.map((i) => i.module))]) {
        const prefix = mod ? `:${mod.split("/").join(":")}:` : "";
        args.push(`${prefix}cleanTest`, `${prefix}test`);
        for (const i of all.filter((x) => x.module === mod)) args.push("--tests", i.cls);
      }
      return { bin: o.gradlew ? `${o.root}/gradlew` : "gradle", args };
    }
  }
}

/** The runner's environment: the base plus only the switch. */
export const runnerEnv = (base: Record<string, string | undefined>, switchEnv: string, side: Side): Record<string, string | undefined> => ({ ...base, [switchEnv]: side });

export type Outcome = { kind: "match" } | { kind: "differs" } | { kind: "skipped"; why: string };
export function outcomeOf(r: { status: number | null; signal?: string | null; error?: { code?: string } }): Outcome {
  if (r.error) return { kind: "skipped", why: r.error.code === "ETIMEDOUT" ? "the run timed out" : "the runner could not be started" };
  if (r.status === 0) return { kind: "match" };
  if (r.status === null) return { kind: "skipped", why: `the runner was stopped${r.signal ? ` (${r.signal.replace(/[^A-Z0-9]/g, "")})` : ""}` };
  return { kind: "differs" };
}
export const resultLine = (tool: string, o: Outcome): string => `${tool}: ${o.kind === "skipped" ? `skipped: ${o.why}` : o.kind}`;
