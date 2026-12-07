// The rules of the quick-test swap of the test gate (_gate.mjs): may a full test run be replaced by `quick_test_cmd`?
// Only a call that clearly asks for the whole suite and nothing else is swapped. Everything not on a list is kept.
// Not a wrapper of a command.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const set = (text) => new Set(text.split(" ").filter(Boolean));

/** The reason a call is kept; `word` is what the gate does not allow. */
const kept = (word) => `selects its own tests or does more than test (${word})`;

/**
 * Splits `args` into plain words and allowed options. `value` options take `=v` or the next word. Returns the words, or
 * the first argument that is not allowed as `bad`.
 */
function parse(args, { flags = "", value = "", also } = {}) {
  const f = set(flags);
  const v = set(value);
  const words = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("-")) { words.push(a); continue; }
    if (f.has(a) || also?.test(a)) continue;
    const eq = a.indexOf("=");
    if (v.has(eq < 0 ? a : a.slice(0, eq))) {
      if (eq >= 0) continue;
      if (args[i + 1] !== undefined && !args[i + 1].startsWith("-")) { i++; continue; }
    }
    return { bad: a };
  }
  return { words };
}

/** Undefined when `args` holds allowed options and no other word. */
function noWords(args, rules) {
  const p = parse(args, rules);
  if (p.bad !== undefined) return kept(p.bad);
  return p.words.length ? kept(p.words[0]) : undefined;
}

/** Undefined when the words are allowed options and one or more of `allowed`. */
function only(args, rules, allowed) {
  const p = parse(args, rules);
  if (p.bad !== undefined) return kept(p.bad);
  const other = p.words.find((w) => !allowed.has(w));
  if (other !== undefined) return kept(other);
  return p.words.length ? undefined : kept("no task");
}

/** Undefined when the plain words are exactly `expected`. */
function exactly(args, rules, expected) {
  const p = parse(args, rules);
  if (p.bad !== undefined) return kept(p.bad);
  return p.words.join(" ") === expected ? undefined : kept(p.words.join(" "));
}

const PM_OPTS = { flags: "-s --silent -q --quiet --color --no-color", value: "--loglevel" };
const JS_OPTS = { flags: "--run --silent --ci --coverage --passWithNoTests --verbose", value: "--reporter" };
const PYTEST_OPTS = { flags: "--quiet --verbose --exitfirst --no-header", value: "--tb --color -n", also: /^-[qvxs]+$/ };
const GRADLE_OPTS = {
  flags: "-q --quiet -i --info --no-daemon --daemon --offline --build-cache --no-build-cache --parallel --no-parallel --continue --rerun-tasks -s --stacktrace",
  value: "--console",
  also: /^-Dorg\.gradle\.priority=/,
};
const MVN_OPTS = { flags: "-q --quiet -B --batch-mode -e --errors -o --offline -ntp --no-transfer-progress -U", value: "-T", also: /^-T\d+(\.\d+)?C?$/ };
const GO_OPTS = { flags: "-v -json -cover -failfast", value: "-count -timeout -p" };
const CARGO_OPTS = { flags: "-q --quiet -v --verbose --frozen --locked --offline --no-fail-fast", value: "--color -j --jobs" };

function packageTest(args) {
  const cut = args.indexOf("--");
  const own = parse(cut < 0 ? args : args.slice(0, cut), PM_OPTS);
  if (own.bad !== undefined) return kept(own.bad);
  const words = own.words.join(" ");
  if (!["test", "t", "tst", "run test", "run-script test"].includes(words)) return kept(words || "no script");
  return cut < 0 ? undefined : noWords(args.slice(cut + 1), JS_OPTS);
}

function npxTest(args) {
  let i = 0;
  while (["-y", "--yes", "--no-install"].includes(args[i])) i++;
  const runner = args[i];
  if (!["vitest", "jest", "mocha"].includes(runner)) return kept(runner ?? "no runner");
  i += runner === "vitest" && args[i + 1] === "run" ? 2 : 1;
  return noWords(args.slice(i), JS_OPTS);
}

function pythonTest(args) {
  let i = 0;
  while (args[i] === "-u" || args[i] === "-B") i++;
  if (args[i] !== "-m") return kept(args[i] ?? "no module");
  const rest = args.slice(i + 2);
  if (args[i + 1] === "pytest") return noWords(rest, PYTEST_OPTS);
  if (args[i + 1] !== "unittest") return kept(args[i + 1] ?? "no module");
  return noWords(rest[0] === "discover" ? rest.slice(1) : rest, { flags: "-v -q" });
}

/**
 * Undefined when `tool args` clearly asks for the whole test suite with nothing else, otherwise the reason it is kept.
 * `java` is not a tool here: the gate passes its Gradle or Maven start (see javaOptionsProblem for the options before).
 */
export function wholeSuite(tool, args) {
  switch (tool) {
    case "npm": case "pnpm": case "yarn": case "bun":
      return packageTest(args);
    case "npx": case "bunx":
      return npxTest(args);
    case "pytest": case "py.test":
      return noWords(args, PYTEST_OPTS);
    case "python": case "python3":
      return pythonTest(args);
    case "gradle":
      return only(args, GRADLE_OPTS, set("clean test check"));
    case "mvn":
      return only(args, MVN_OPTS, set("clean test verify")); // not `install`: it writes to the local repository
    case "go":
      return exactly(args, GO_OPTS, "test ./..."); // plain `go test` tests the current package only
    case "cargo": {
      const cut = args.indexOf("--");
      if (cut >= 0 && cut < args.length - 1) return kept(args.slice(cut).join(" "));
      return exactly(cut < 0 ? args : args.slice(0, cut), CARGO_OPTS, "test");
    }
    default:
      return kept(tool);
  }
}

/** Java options the Gradle and Maven start scripts pass before the main class. Any other may select tests or a project. */
const JVM_OPTS = {
  flags: "-ea -server",
  value: "--add-opens --add-exports --add-reads --enable-native-access",
  also: /^(-X.+|-D(file\.encoding|user\.(language|country|variant)|org\.gradle\.(appname|priority)|maven\.(home|multiModuleProjectDirectory)|classworlds\.conf|library\.(jansi|jline)\.path)(=.*)?)$/,
};

/** Undefined when the options of a `java` call before its main class (or -jar) are harmless, otherwise the reason. */
export function javaOptionsProblem(options) {
  const rest = [];
  for (let i = 0; i < options.length; i++) {
    if (["-cp", "-classpath", "--class-path"].includes(options[i])) i++;
    else rest.push(options[i]);
  }
  return noWords(rest, JVM_OPTS);
}

const PACKAGE_MANAGERS = set("npm pnpm yarn bun");
const SHELL_SIGNS = /[;&|<>()`$]/;

/**
 * Undefined when the quick command is fine. A package script that does not exist exits 1 like a failing test, so a
 * package-manager call must name a script of `dir`/package.json, in a form where nothing changes the folder or project.
 */
export function quickScriptProblem(cmd, dir) {
  const [pm, ...words] = cmd.trim().split(/\s+/);
  if (!PACKAGE_MANAGERS.has(pm)) return undefined;
  // `bun test` is Bun's own test runner, not a package script: there is no script to check.
  if (pm === "bun" && ["test", "t", "tst"].includes(words[0])) return undefined;
  const unchecked = `quick_test_cmd starts with ${pm} in a form the gate cannot check`;
  let script;
  let rest = [];
  if (words[0] === "run" || words[0] === "run-script") {
    script = words[1]?.replace(/^(['"])(.*)\1$/, "$2");
    rest = words.slice(2);
  } else if (["test", "t", "tst"].includes(words[0])) {
    script = "test";
    rest = words.slice(1);
  }
  if (!script || script.startsWith("-") || /['"]/.test(script) || SHELL_SIGNS.test(script)) return unchecked;
  // The package manager reads its options up to `--`; what follows goes to the script.
  const cut = rest.indexOf("--");
  const own = parse(cut < 0 ? rest : rest.slice(0, cut), PM_OPTS);
  if (own.bad !== undefined || own.words.length || rest.some((w) => SHELL_SIGNS.test(w))) return unchecked;
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    return "quick_test_cmd runs a package script, but package.json cannot be read";
  }
  return typeof pkg?.scripts?.[script] === "string" ? undefined : `quick_test_cmd runs the script ${script}, which package.json does not have`;
}

function sameFolder(a, b) {
  try { return realpathSync(a) === realpathSync(b); } catch { return false; }
}

/** `quick_test_cmd: auto`: the tests the change affects (tools/affected-tests.mjs), or the full run and why. */
function affected(env, dir) {
  const tools = (name) => fileURLToPath(new URL(`../${name}`, import.meta.url));
  // the selector and what it starts are not gated again
  const options = { cwd: dir, encoding: "utf8", env: { ...env, FACTORY_IN_TEST_SLOT: "1", FACTORY_VAR_DEVELOP_BRANCH: env.FACTORY_AGENT_QUICK_TEST_BASE } };
  let suite = env.FACTORY_AGENT_QUICK_TEST_SUITE;
  if (!suite || suite === "auto") suite = spawnSync(tools("detect-commands"), ["test"], options).stdout?.trim();
  if (!suite) return { keep: "no test command was found to pick the affected tests from" };
  const out = mkdtempSync(join(tmpdir(), "affected-"));
  try {
    const file = join(out, "command");
    const r = spawnSync(process.execPath, [tools("affected-tests.mjs"), "select", env.FACTORY_AGENT_QUICK_TEST_RUN_DIR, suite, file], options);
    if (r.stdout) process.stderr.write(r.stdout);
    try {
      return { run: readFileSync(file, "utf8") };
    } catch {
      return { keep: "the affected tests could not be picked here" };
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/**
 * What the gate does with a full test run: `{ run }` the quick command instead, `{ keep }` the full run and why, or
 * undefined when there are no test tiers. `jvm`: the options before the main class of a `java` start.
 */
export function quickSwap(tool, args, env, cwd, jvm = []) {
  const cmd = env.FACTORY_AGENT_QUICK_TEST_CMD?.trim();
  if (!cmd) return env.FACTORY_AGENT_QUICK_TEST_NOTE ? { keep: env.FACTORY_AGENT_QUICK_TEST_NOTE } : undefined;
  const call = javaOptionsProblem(jvm) ?? wholeSuite(tool, args);
  if (call) return { keep: `this call ${call}` };
  const dir = env.FACTORY_AGENT_QUICK_TEST_DIR;
  if (!dir || !sameFolder(cwd, dir)) return { keep: "this call does not start in the project folder, where quick_test_cmd runs" };
  if (cmd === "auto") return affected(env, dir);
  const script = quickScriptProblem(cmd, dir);
  return script ? { keep: script } : { run: cmd };
}
