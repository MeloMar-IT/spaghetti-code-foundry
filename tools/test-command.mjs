// Turns a repository's test command into one that runs only some test targets, or all but some.
//
//   onlyCommand(cmd, targets, opts)    the command with its path selectors replaced by the targets
//   exceptCommand(cmd, targets, opts)  the command with the targets left out (its path selectors stay)
//   testRunner(cmd, opts)              { name, kind } of the runner, or null
//   commandReading(cmd)                for a settings check before a run: readable, unknown (shows at run time) or unreadable
//
// Runners: vitest, jest, pytest, Maven, Gradle (both directions) and Go ("only" only: `go test` cannot leave
// packages out). "All but": vitest `--exclude`, jest `--testPathIgnorePatterns`, pytest `--ignore`, Gradle the init
// script tools/gradle-exclude-tests.gradle with `-Dfactory.excludeTests`. Maven has no "all but": `-Dtest` replaces the
// default includes of Surefire, so `-Dtest='!A'` would also run classes that `mvn test` skips.
//
// Targets come from outside: each one is checked against a strict pattern of its runner and single-quoted. In strict
// mode (the default) one bad target gives no command; `skipBad` drops bad targets instead (only for "only") and
// also keeps the older, looser reading of flags that tools/failed-first.mjs always had.
// `oneWorker` (only): the runner is held to one worker; `pytestSpreads`: pytest's configuration sets workers;
// `complete` (only): "" when one target cannot be selected.
// The result is "" (the caller runs the full suite) for: an unknown runner, a command that cannot be read safely,
// an unknown flag, no usable target, a list over `max` targets or `maxChars` characters, or a runner for which the
// exclusion cannot be shown to keep the suite as it is:
//   - pytest: a file or node id named in the command is collected even when it is ignored.
//   - jest: a config that sets ignore patterns, roots or projects (`packageJson.jest`, `configFiles`, `-c`,
//     `--rootDir`) would be replaced or misread. `configFiles` lists the jest.config.* files that exist.
//   - maven: always (see above).
//   - vitest: `-r` / `--root`.
import { isAbsolute, posix } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_TARGETS = 500;
export const MAX_CHARS = 100_000;
const GRADLE_INIT = fileURLToPath(new URL("./gradle-exclude-tests.gradle", import.meta.url));

const SAFE_COMMAND = /^[A-Za-z0-9_./=:,@+ -]+$/;
const words = (s) => s.trim().split(/ +/).filter(Boolean);
const set = (s) => new Set(words(s));

/** The flags of a runner that are known: `plain` take no value, `value` take the next word, `refuse` rule out a focused run. */
const JS_FLAGS = {
  plain: set("--run --ci --coverage --silent --verbose --passWithNoTests --runInBand -i --forceExit --detectOpenHandles --globals --colors --color --runTestsByPath"),
  value: set("-c --config -r --root --dir --project --reporter --outputFile --environment --pool --testTimeout --hookTimeout --maxWorkers --minWorkers -w --rootDir --testEnvironment -t --testNamePattern"),
  refuse: set("--watch --watchAll --testPathPattern --testPathPatterns --findRelatedTests --reporters --selectProjects --roots --testMatch --coverageReporters --collectCoverageFrom"),
};
const PY_FLAGS = {
  plain: set("-q -qq -v -vv -x -s -l --quiet --verbose --exitfirst -ra -rA -rf -rfE --strict-markers --strict-config --disable-warnings --cache-clear --showlocals"),
  value: set("-k -m -p -c -n -o -W --rootdir --tb --maxfail --junitxml --junit-xml --durations --timeout --dist --cov-report --cov-config --ignore --ignore-glob --deselect --confcutdir --import-mode --color"),
  refuse: set("--pyargs"),
};
/** Go test flags: `plain` take no value, `value` take the next word (a path such as ./coverage.out is a value, not a package). */
const GO_PLAIN = set("-v -race -short -failfast -json -cover -a -n -x -c -msan -asan -trimpath -work");
const GO_VALUE = set("-run -skip -count -timeout -parallel -p -cpu -bench -benchtime -benchmem -shuffle -coverprofile -covermode -coverpkg -o -exec");

/**
 * Go test arguments: flags with their values are kept; the packages (`./…`, `.`) are dropped, since the targets
 * replace them. Null for a flag that is not known (it may take a value), `-args`, or a package not written as ./….
 * Strict: a `-flag=value` must name a known flag.
 */
function parseGoArgs(args, strict) {
  const kept = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-args" || a === "--args") return null;
    if (!a.startsWith("-")) {
      if (a === "." || a.startsWith("./")) continue;
      return null;
    }
    if (a.includes("=")) {
      const name = a.split("=")[0];
      if (strict && !GO_PLAIN.has(name) && !GO_VALUE.has(name)) return null;
      kept.push(a);
      continue;
    }
    if (GO_PLAIN.has(a)) {
      kept.push(a);
      continue;
    }
    if (!GO_VALUE.has(a) || args[i + 1] === undefined) return null;
    kept.push(a, args[i + 1]);
    i++;
  }
  return { kept };
}

const GRADLE_FLAGS = {
  plain: set("-q --quiet -i --info -s --stacktrace --daemon --no-daemon --continue --offline --rerun-tasks --parallel --no-parallel --build-cache --no-build-cache --configuration-cache"),
  value: set("-p --project-dir -x --exclude-task --console --max-workers -I --init-script"),
  refuse: set("--tests"),
  props: true,
};
const MAVEN_FLAGS = {
  plain: set("-q --quiet -B --batch-mode -e --errors -o --offline -U --update-snapshots -ntp --no-transfer-progress -am --also-make -X --debug"),
  value: set("-f --file -pl --projects -P --activate-profiles -s --settings -T --threads -gs --global-settings"),
  refuse: set(""),
  props: true,
};

/**
 * Splits arguments into the flags (with their values) and the other words. Null when a flag rules the run out, or when
 * it cannot be known whether a word is the value of a flag or a path. A flag at the end that may take a value would take
 * the first appended target, so that is refused too.
 * Loose (the older failed-first rules): an unknown flag followed by a flag, `-D…`, `-P…`, `--no-…` and any `--x=y` pass.
 * Strict: only known flags, `-D…` and `-P…` for Maven and Gradle, and `--x=y` for a known value flag.
 */
function parseArgs(args, flags, strict) {
  const kept = [];
  const others = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("-")) {
      others.push(a);
      continue;
    }
    const name = a.split("=")[0];
    if (flags.refuse.has(name)) return null;
    if (strict) {
      if (flags.props && (a.startsWith("-D") || a.startsWith("-P")) && a.length > 2) {
        kept.push(a);
      } else if (a.includes("=")) {
        if (!flags.value.has(name)) return null;
        kept.push(a);
      } else if (flags.plain.has(a)) kept.push(a);
      else if (flags.value.has(a)) {
        const next = args[i + 1];
        if (next === undefined || next.startsWith("-")) return null;
        kept.push(a, next);
        i++;
      } else return null;
      continue;
    }
    if (a.includes("=") || flags.plain.has(a)) {
      kept.push(a);
      continue;
    }
    const next = args[i + 1];
    if (flags.value.has(a)) {
      if (next === undefined || next.startsWith("-")) return null;
      kept.push(a, next);
      i++;
    } else if (next?.startsWith("-") || a.startsWith("-D") || a.startsWith("-P") || a.startsWith("--no-")) kept.push(a);
    else return null;
  }
  return { kept, others };
}

/** A direct vitest or jest call: the runner, what comes before its arguments, the arguments kept, and the paths it names. */
function jsCall(tokens, strict) {
  let i = 0;
  if (tokens[0] === "npx") {
    i = 1;
    while (["--no-install", "--no", "--yes", "-y"].includes(tokens[i])) i++;
  } else if (tokens[0] === "pnpm" && tokens[1] === "exec") i = 2;
  const runner = /^(?:(?:\.\/)?node_modules\/\.bin\/)?(vitest|jest)$/.exec(tokens[i] ?? "")?.[1];
  if (!runner) return null;
  const head = tokens.slice(0, i + 1);
  let args = tokens.slice(i + 1);
  if (runner === "vitest") {
    if (["watch", "dev", "bench", "list", "related", "init", "typecheck"].includes(args[0])) return null;
    if (args[0] === "run") {
      head.push("run");
      args = args.slice(1);
    }
  }
  const parsed = parseArgs(args, JS_FLAGS, strict);
  return parsed && { runner, head, ...parsed };
}

// ── one worker (the load check, tools/load-check.mjs) ──

/** The arguments without the flags that match; a `valued` one also takes the next word with it. */
function without(args, match, valued) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (!match.test(args[i])) out.push(args[i]);
    else if (valued?.test(args[i]) && args[i + 1] !== undefined && !args[i + 1].startsWith("-")) i++;
  }
  return out;
}

const ONE_WORKER = {
  vitest: {
    add: "--no-file-parallelism",
    has: /^--no-file-parallelism$/,
    drop: /^--(?:maxWorkers|minWorkers|max-workers|min-workers|fileParallelism|file-parallelism|no-file-parallelism|poolOptions\.[\w.-]+)(?:=.*)?$/,
    valued: /^--(?:maxWorkers|minWorkers|max-workers|min-workers)$/,
  },
  jest: {
    add: "--runInBand",
    has: /^(?:--runInBand|-i)$/,
    drop: /^(?:(?:--maxWorkers|--max-workers|--runInBand)(?:=.*)?|-w(?:=?[\d%]+)?|-i)$/,
    valued: /^(?:--maxWorkers|--max-workers|-w)$/,
  },
};

/** Every way to give pytest-xdist a number of workers: -n 4, -n=4, -n4, -nauto, --numprocesses[=]4, --maxprocesses. */
const PY_WORKERS = /^(?:-n(?:=?(?:\d+|auto|logical))?|--(?:numprocesses|maxprocesses)(?:=.*)?)$/;
const PY_WORKERS_VALUE = /^(?:-n|--numprocesses|--maxprocesses)$/;

const PACKAGE_SCRIPT = { "npm test": "npm test --", "npm run test": "npm run test --", "pnpm test": "pnpm test", "pnpm run test": "pnpm run test", "yarn test": "yarn test", "yarn run test": "yarn run test", "bun run test": "bun run test" };

const q = (t) => `'${t}'`;
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const flagNamed = (kept, names) => kept.some((a) => names.includes(a.split("=")[0]));
const refuse = () => "";

/** Jest and vitest "all but": their own exclusion flag, added last. Refuses when the flags or configuration forbid it. */
function jsExcept(js, base, opts) {
  if (js.runner === "vitest") {
    if (flagNamed(js.kept, ["-r", "--root"])) return refuse;
    return (list) => `${base} ${list.map((f) => `--exclude ${q(f)}`).join(" ")}`;
  }
  if (flagNamed(js.kept, ["-c", "--config", "--rootDir"]) || opts.packageJson?.jest || opts.configFiles?.length) return refuse;
  // `./a//b.ts` is written as the path jest matches against: `a/b.ts`.
  return (list) => `${base} --testPathIgnorePatterns '/node_modules/' ${list.map((f) => q(`<rootDir>/${escapeRegex(posix.normalize(f))}$`)).join(" ")}`;
}

/**
 * How the last part of a test command runs chosen targets: the runner and kind of target, `only` (the command for
 * targets already joined) and `except` (the command for a list of targets, "" when refused; missing for Go).
 */
function runnerOf(part, direction, opts) {
  const { packageJson, strict } = opts;
  const tokens = words(part);
  const script = PACKAGE_SCRIPT[tokens.join(" ")];
  if (script) {
    // `bun test` is not here: it is bun's own test runner, not the script.
    const test = packageJson?.scripts?.test;
    if (typeof test !== "string" || !SAFE_COMMAND.test(test)) return null;
    const call = jsCall(words(test), strict);
    // A path inside the script cannot be replaced, and the files appended to it would run next to everything under it.
    // Leaving files out does not widen the run, so "all but" may keep it.
    if (!call || (direction === "only" && call.others.length)) return null;
    let only = (t) => `${script} ${t}`;
    if (opts.oneWorker) {
      const one = ONE_WORKER[call.runner];
      // worker settings inside the script cannot be replaced
      if (call.kept.some((a) => one.drop.test(a) && !one.has.test(a))) return null;
      const add = call.kept.some((a) => one.has.test(a)) ? "" : `${one.add} `;
      only = (t) => `${script} ${add}${t}`;
    }
    return { name: call.runner, kind: "file", only, except: jsExcept(call, script, opts) };
  }
  const js = jsCall(tokens, strict);
  if (js) {
    let kept = js.kept;
    let add = [];
    if (opts.oneWorker) {
      const one = ONE_WORKER[js.runner];
      kept = without(kept, one.drop, one.valued);
      add = [one.add];
    }
    return { name: js.runner, kind: "file", only: (t) => [...js.head, ...kept, ...add, t].join(" "), except: jsExcept(js, tokens.join(" "), opts) };
  }

  const py = /^(?:pytest|py\.test|python[\d.]* -m pytest)(?= |$)/.exec(tokens.join(" "))?.[0];
  if (py) {
    let args = tokens.slice(words(py).length);
    let workers = [];
    if (opts.oneWorker) {
      // other ways of spreading tests over processes cannot be set to one
      if (args.some((a) => /^(?:-d$|--tx(?:=|$))/.test(a))) return null;
      const rest = without(args, PY_WORKERS, PY_WORKERS_VALUE);
      // -n is only given when the command already had it, or when the configuration or the environment sets workers
      // (a command-line -n 0 comes after those settings and overrides them). Without pytest-xdist the flag is not known.
      if (rest.length !== args.length || opts.pytestSpreads) workers = ["-n", "0"];
      args = rest;
    }
    const parsed = parseArgs(args, PY_FLAGS, strict);
    if (!parsed) return null;
    // pytest collects a file or node id named on the command line even when it is ignored.
    const explicit = parsed.others.some((o) => o.includes("::") || o.endsWith(".py"));
    return {
      name: "pytest",
      kind: "python",
      only: (t) => [py, ...parsed.kept, ...workers, t].join(" "),
      except: (list) => (explicit ? "" : `${tokens.join(" ")} ${list.map((f) => `--ignore=${q(f)}`).join(" ")}`),
    };
  }
  if (tokens[0] === "go" && tokens[1] === "test") {
    const parsed = parseGoArgs(tokens.slice(2), strict);
    if (!parsed) return null;
    let kept = parsed.kept;
    if (opts.oneWorker) {
      kept = [...without(kept, /^--?p(?:=.*)?$/, /^--?p$/), "-p", "1"];
      // a result from Go's test cache is not a run
      if (!kept.some((a) => /^--?count(?:=|$)/.test(a))) kept.push("-count=1");
    }
    return { name: "go", kind: "go", only: (t) => ["go", "test", ...kept, t].join(" ") };
  }
  if (/^(?:\.\/gradlew|gradle)$/.test(tokens[0] ?? "")) {
    const parsed = parseArgs(tokens.slice(1), GRADLE_FLAGS, strict);
    // --tests belongs to the one test task before it.
    if (!parsed || parsed.others.length !== 1 || !/^(?::?[\w-]+:)*:?test$/.test(parsed.others[0])) return null;
    const task = parsed.others[0];
    const init = opts.initScript ?? GRADLE_INIT;
    const gkept = !opts.oneWorker ? parsed.kept : [...without(parsed.kept, /^(?:--max-workers(?:=.*)?|--parallel|-Dorg\.gradle\.(?:workers\.max|parallel)(?:=.*)?)$/, /^--max-workers$/), "--max-workers=1"];
    return {
      name: "gradle",
      kind: "java",
      only: (t) => [tokens[0], ...gkept, task, t].join(" "),
      join: (list) => list.map((c) => `--tests '${c}'`).join(" "),
      except: (list) => (/^\/[\w./@+-]+$/.test(init) && !init.split("/").includes("..") ? `${tokens.join(" ")} -I ${q(init)} -Dfactory.excludeTests=${q(list.join(","))}` : ""),
    };
  }
  if (/^(?:\.\/mvnw|mvn)$/.test(tokens[0] ?? "")) {
    if (tokens.some((a) => a.startsWith("-Dtest="))) return null;
    const parsed = parseArgs(tokens.slice(1), MAVEN_FLAGS, strict);
    if (!parsed || !parsed.others.includes("test") || parsed.others.some((g) => g !== "test" && g !== "clean")) return null;
    let all = tokens;
    if (opts.oneWorker) {
      const forks = tokens.some((a) => /^-DforkCount(?:=|$)/.test(a)) ? ["-DforkCount=1"] : [];
      all = [...without(tokens, /^(?:-T.*|--threads(?:=.*)?|-D(?:forkCount|parallel)(?:=.*)?)$/, /^(?:-T|--threads)$/), "-T", "1", ...forks];
    }
    return {
      name: "maven",
      kind: "java",
      only: (t) => `${all.join(" ")} ${t}`,
      join: (list) => `-Dtest='${list.join(",")}' -Dsurefire.failIfNoSpecifiedTests=false`,
      // No "all but": see the header. The "!" form would drop Surefire's default includes.
      except: refuse,
    };
  }
  return null;
}

const plainPath = (t) => /^[\w./@+-]+$/.test(t) && !t.startsWith("-") && !isAbsolute(t) && !t.split("/").includes("..");
/** The pattern of a target of each kind. */
const SHAPE = {
  file: (t) => plainPath(t),
  python: (t) => t.endsWith(".py") && plainPath(t),
  go: (t) => /^[\w./-]+$/.test(t) && plainPath(t),
  java: (t) => /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(t),
};
const NEEDS_FILE = new Set(["file", "python"]);

function split(cmd) {
  // What comes before the last " && " (an install) stays as it is.
  const at = cmd.lastIndexOf(" && ");
  return { prefix: at < 0 ? "" : cmd.slice(0, at + 4), part: at < 0 ? cmd : cmd.slice(at + 4) };
}

function build(direction, cmd, targets, opts) {
  const { packageJson = null, exists = () => false, max = MAX_TARGETS, maxChars = MAX_CHARS, skipBad = false, initScript, configFiles, oneWorker = false, pytestSpreads = false, complete = false } = opts;
  if (typeof cmd !== "string") return "";
  const { prefix, part } = split(cmd);
  if (!SAFE_COMMAND.test(part)) return "";
  const runner = runnerOf(part, direction, { packageJson, strict: !skipBad, initScript, configFiles, oneWorker, pytestSpreads });
  if (!runner) return "";
  const all = [...new Set(targets.map((x) => (typeof x === "string" ? x : x.target)))];
  let usable;
  if (skipBad) usable = all.filter((t) => SHAPE[runner.kind](t) && (!NEEDS_FILE.has(runner.kind) || exists(t)));
  else {
    if (!all.every((t) => SHAPE[runner.kind](t))) return "";
    usable = all.filter((t) => !NEEDS_FILE.has(runner.kind) || exists(t));
  }
  if (!usable.length || usable.length > max || (complete && usable.length !== all.length)) return "";
  let out;
  if (direction === "only") out = runner.only(runner.join ? runner.join(usable) : usable.map(q).join(" "));
  else out = runner.except ? runner.except(usable) : "";
  if (!out || out.length > maxChars) return "";
  return prefix + out;
}

/** The test command that runs only the targets; "" when there is no safe one. */
export function onlyCommand(cmd, targets, opts = {}) {
  return build("only", cmd, targets, opts);
}

/** The test command that runs everything it ran, but not the targets; "" when there is no safe one. */
export function exceptCommand(cmd, targets, opts = {}) {
  return build("except", cmd, targets, { ...opts, skipBad: false });
}

/** The vitest or jest call behind the command (directly or as the test script): { runner, kept }, or null. */
export function jsRunnerCall(cmd, { packageJson = null } = {}) {
  const { part } = split(cmd);
  if (!SAFE_COMMAND.test(part)) return null;
  const script = PACKAGE_SCRIPT[words(part).join(" ")] ? packageJson?.scripts?.test : part;
  return typeof script === "string" && SAFE_COMMAND.test(script) ? jsCall(words(script), true) : null;
}

/** The runner of the part after the last " && ": { name, kind }, or null. */
export function testRunner(cmd, { packageJson = null } = {}) {
  const { part } = split(cmd);
  if (!SAFE_COMMAND.test(part)) return null;
  const r = runnerOf(part, "except", { packageJson, strict: true });
  return r && { name: r.name, kind: r.kind };
}

/** The runner these words name, from the first of them only: no flag is read. */
function namedRunner(tokens) {
  let i = 0;
  if (tokens[0] === "npx") {
    i = 1;
    while (tokens[i]?.startsWith("-")) i++;
  } else if (tokens[0] === "pnpm" && tokens[1] === "exec") i = 2;
  const js = /^(?:(?:\.\/)?node_modules\/\.bin\/)?(vitest|jest)$/.exec(tokens[i] ?? "")?.[1];
  if (js) return js;
  if (/^(?:pytest|py\.test|python[\d.]* -m pytest)(?= |$)/.test(tokens.join(" "))) return "pytest";
  if (tokens[0] === "go" && tokens[1] === "test") return "go";
  if (/^(?:\.\/gradlew|gradle)$/.test(tokens[0] ?? "")) return "gradle";
  if (/^(?:\.\/mvnw|mvn)$/.test(tokens[0] ?? "")) return "maven";
  return [2, 3].some((n) => Object.hasOwn(PACKAGE_SCRIPT, tokens.slice(0, n).join(" "))) ? "package script" : undefined;
}

/**
 * What can be said about a test command before a run, without the repository's files:
 * "readable" (testRunner reads it), "unknown" (a package test script, or a runner without a reader here: it shows at run
 * time) or "unreadable" (it names a runner, but testRunner cannot read it). `shellSigns`: the reason is a shell sign.
 */
export function commandReading(cmd) {
  const { part } = split(cmd);
  if (Object.hasOwn(PACKAGE_SCRIPT, words(part).join(" "))) return { reading: "unknown" };
  // shell operators also end a word here, so `pytest; true` still names pytest
  const runner = namedRunner(part.split(/[\s;|&<>()]+/).filter(Boolean));
  if (!runner) return { reading: "unknown" };
  if (testRunner(cmd)) return { reading: "readable", runner };
  return { reading: "unreadable", runner, shellSigns: !SAFE_COMMAND.test(part) };
}
