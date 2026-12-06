#!/usr/bin/env node
// The test gate of agent steps. The folder of this file is first on the PATH of an agent step, with a small wrapper per
// command (npm, npx, pytest, …). A wrapper calls: _gate.mjs <name> [args…].
// A test command runs through tools/test-slot, so a test run an agent starts itself counts against the machine's test
// slots and runs at low priority, like the test steps of a flow. Every other command runs unchanged.
// A narrow run (a few test files, or only what changed; see isNarrowTestRun) takes no slot and never waits. A full run
// that gets no machine slot within the wait does not start: test-slot refuses it with exit code 75.
// Inside a slot (FACTORY_IN_TEST_SLOT is set, e.g. `npm test` calling `npx vitest`) nothing is gated again.
// `java` is gated too: a wrapper (./gradlew, ./mvnw) started by its path never looks up a command name, but it ends in
// `java` with the Gradle or Maven main class. The agent's JAVA_HOME points to a stand-in JDK (src/agents/java-gate.ts)
// whose bin/java calls this gate with `--real <real java>`, started by its real path. A `java` found on the PATH is not
// redirected: it keeps the PATH's own resolution.
// `security` is wrapped too: the subcommands that read or delete Keychain items, and interactive mode, are refused (see
// keychainRefusal). Every other subcommand runs unchanged. A call by an absolute path never reaches this gate.
// A Gradle test run gets -Dorg.gradle.priority=low (also inside a slot), so it never lands in a normal-priority daemon.
// Test tiers: before test_develop, a full run that clearly asks for the whole suite and nothing else runs the quick tests
// instead, in `narrow` mode (no slot); the rules are in _quick.mjs. The gate prints one `test gate:` line, also when it
// keeps a full run. A quick command that cannot run (exit 126 or 127) is replaced by the full call.
// Env: FACTORY_TEST_SLOTS_DIR (the slots folder; without it nothing is gated), FACTORY_AGENT_TEST_WAIT_SEC (longest wait
//      for a slot; default 300, then a full run is refused), FACTORY_VAR_TEST_SLOTS (slots; see test-slot).
//      FACTORY_AGENT_QUICK_TEST_CMD (the quick tests), FACTORY_AGENT_QUICK_TEST_DIR (the project folder, where they run),
//      FACTORY_AGENT_QUICK_TEST_NOTE (why full runs are kept): set by testGateEnv (src/agents/run.ts), empty when unused.
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { quickSwap } from "./_quick.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const TOOLS = resolve(here, "..");

/** The runners and words that start tests. */
const JS_RUNNERS = /^(vitest|jest|mocha|ava|tap|playwright|karma|cypress)$/;
const SCRIPT_TEST = /^test(:|$)|^(e2e|unit|integration)(:|$)/;
const BUILD_TEST = /^(test|check|build|verify|integrationTest|connectedCheck|install)$/;

/** The mark file of a stand-in JDK folder; src/agents/java-gate.ts uses the same name (a test checks it). */
export const STAND_IN_MARK = "factory-java-stand-in";

const GRADLE_MAINS = new Set(["org.gradle.wrapper.GradleWrapperMain", "org.gradle.launcher.GradleMain"]);
const MAVEN_MAINS = new Set(["org.apache.maven.wrapper.MavenWrapperMain", "org.codehaus.plexus.classworlds.launcher.Launcher"]);
/** Java launcher options that take their value as the next argument. */
const JAVA_OPERAND_OPTS = new Set([
  "-cp", "-classpath", "--class-path", "-p", "--module-path", "--upgrade-module-path", "--add-modules", "--limit-modules",
  "--add-reads", "--add-exports", "--add-opens", "--patch-module", "--describe-module", "-d", "--enable-native-access", "--source",
]);

/**
 * The Gradle or Maven start of a `java` call: the tool and the index where its own arguments begin. The launcher options
 * are parsed up to the entry point, so a class name in the application's arguments or in a classpath does not count.
 * Undefined for any other program (also a module, a source file, an @argfile). Exported for the tests.
 */
export function javaLaunch(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-jar") return /^gradle-wrapper.*\.jar$/.test(basename(args[i + 1] ?? "")) ? { tool: "gradle", at: i + 2 } : undefined;
    if (a === "-m" || a === "--module" || a.startsWith("@")) return undefined;
    if (a.startsWith("-")) { if (JAVA_OPERAND_OPTS.has(a)) i++; continue; }
    if (GRADLE_MAINS.has(a)) return { tool: "gradle", at: i + 1 };
    if (MAVEN_MAINS.has(a)) return { tool: "mvn", at: i + 1 };
    return undefined;
  }
  return undefined;
}

/** The arguments a test command is started with: a Gradle run gets a low-priority daemon, unless the call sets a priority. */
export function gatedArgs(name, args) {
  let at = -1;
  if (name === "gradle") at = 0;
  else if (name === "java") { const l = javaLaunch(args); if (l?.tool === "gradle") at = l.at; }
  if (at < 0 || args.some((a) => a.startsWith("-Dorg.gradle.priority=") || a === "--priority" || a.startsWith("--priority="))) return args;
  return [...args.slice(0, at), "-Dorg.gradle.priority=low", ...args.slice(at)];
}

/** True when `name args` starts a test run. Exported for the tests. */
export function isTestCommand(name, args) {
  const words = args.filter((a) => !a.startsWith("-"));
  const first = words[0] ?? "";
  switch (name) {
    case "npm": case "pnpm": case "yarn": case "bun":
      if (first === "test" || first === "t" || first === "tst") return true;
      if ((first === "run" || first === "run-script") && SCRIPT_TEST.test(words[1] ?? "")) return true;
      if (first === "exec" || first === "dlx" || first === "x") return JS_RUNNERS.test(words[1] ?? "");
      return name !== "npm" && SCRIPT_TEST.test(first); // `yarn test:unit`, `pnpm test`
    case "npx": case "bunx":
      return JS_RUNNERS.test(first);
    case "pytest": case "py.test":
      return true;
    case "python": case "python3": {
      const m = args.indexOf("-m");
      return m >= 0 && /^(pytest|unittest)$/.test(args[m + 1] ?? "");
    }
    case "gradle": case "mvn":
      return words.some((w) => BUILD_TEST.test(w.split(":").pop() ?? w));
    case "java": {
      const l = javaLaunch(args);
      return !!l && isTestCommand(l.tool, args.slice(l.at));
    }
    case "go": case "cargo":
      return first === "test";
    default:
      return false;
  }
}

/** The most test files a narrow run names; more could be a shell glob that covers the whole suite. */
const NARROW_MAX_FILES = 5;
const set = (text) => new Set(text.split(" "));
/**
 * What the gate knows about the options of each runner: `value` options take the next word, `flags` take none, `narrow`
 * options select only what changed, `full` options undo that, `subs` are the subcommands. An option that is in no list
 * and is followed by a word is ambiguous (the word may be its value), so the run counts as full. Options that take
 * several words are left out on purpose.
 */
const RUNNER_OPTS = {
  vitest: {
    value: set("-c --config -r --root --dir --project --workspace --outputFile --reporter --exclude -t --testNamePattern --environment --mode --pool --testTimeout --retry --bail --shard --maxWorkers --minWorkers --setupFiles --globalSetup"),
    flags: set("--run --silent --globals --coverage --passWithNoTests"),
    narrow: set("--changed"),
    subs: set("run watch dev"),
  },
  jest: {
    value: set("-c --config --rootDir --outputFile -t --testNamePattern --env --testTimeout -w --maxWorkers --globalSetup"),
    flags: set("--ci --coverage --silent --verbose -i --runInBand --passWithNoTests --colors --watch --runTestsByPath --forceExit --detectOpenHandles -u --updateSnapshot"),
    narrow: set("--onlyChanged -o --findRelatedTests"),
    full: set("--all --watchAll"),
  },
  playwright: {
    value: set("-c --config --reporter -g --grep --workers -j --retries --timeout --output"),
    flags: set("--headed --debug --ui --list -x"),
    subs: set("test"),
  },
  pytest: {
    value: set("-c --rootdir --confcutdir -p -k -m -o --override-ini -W --tb --junitxml --deselect --ignore --ignore-glob -n --maxfail"),
    flags: set("--verbose --quiet --exitfirst --lf --ff --no-header --showlocals"),
    shortFlags: /^-[qvxsl]+$/,
    full: set("--pyargs"),
  },
  // The script behind `npm test`: its runner is unknown, so only the long options that mean one thing are known.
  script: { narrow: set("--changed --onlyChanged --findRelatedTests") },
};

/** The runner of a test call and the arguments it gets; undefined when the gate cannot tell. */
function runnerCall(name, args) {
  const at = args.flatMap((a, i) => (a.startsWith("-") ? [] : [i]));
  const direct = (i) => (i !== undefined && JS_RUNNERS.test(args[i]) ? { runner: args[i], rest: args.slice(i + 1), at: i } : undefined);
  switch (name) {
    case "pytest": case "py.test":
      return { runner: "pytest", rest: args };
    case "python": case "python3": {
      const m = args.indexOf("-m");
      return m >= 0 && args[m + 1] === "pytest" ? { runner: "pytest", rest: args.slice(m + 2) } : undefined;
    }
    case "npx": case "bunx":
      return direct(at[0]);
    case "npm": case "pnpm": case "yarn": case "bun": {
      const first = args[at[0]] ?? "";
      let call;
      if (first === "exec" || first === "dlx" || first === "x") call = direct(at[1]);
      else {
        const i = first === "run" || first === "run-script" ? at[1] : at[0];
        if (i !== undefined) call = { runner: "script", rest: args.slice(i + 1), at: i };
      }
      if (!call || name !== "npm") return call;
      const sep = args.indexOf("--");
      if (sep >= 0 && sep < call.at) return call; // `npm exec -- vitest …`: the runner gets everything
      // npm keeps the options before `--` for itself, and a word next to one may be its value.
      const cut = call.rest.indexOf("--");
      const own = cut < 0 ? call.rest : call.rest.slice(0, cut);
      const plain = own.filter((a) => !a.startsWith("-"));
      if (plain.length && plain.length < own.length) return undefined;
      return { ...call, rest: [...plain, ...(cut < 0 ? [] : call.rest.slice(cut + 1))] };
    }
    default:
      return undefined;
  }
}

/**
 * True when `word` names one existing test file: not a folder, a glob, a pattern, a missing path or a bare file name.
 * Vitest and Jest match a filter as a part of the path, so a bare `index.test.ts` selects every such file in the repo;
 * a path with its folder is the narrowest selection the gate can check without reading the runner's own file list.
 */
function isTestFile(word) {
  const path = word.split("::")[0];
  if (!/\.([cm]?[jt]sx?|py)$/.test(path) || /[*?[\]{}()|^$!+\\]/.test(path)) return false;
  if (!path.includes("/") || basename(path).startsWith(".") || /^(test|spec)\.[^./]+$/.test(path)) return false;
  try { return statSync(path).isFile(); } catch { return false; }
}

/**
 * True when a test run is narrow: it selects only what changed or is related, or every word that selects tests names a
 * test file and there are 1 to 5 of them. Anything the gate is not sure about is a full run. Exported for the tests.
 */
export function isNarrowTestRun(name, args) {
  const call = runnerCall(name, args);
  if (!call) return false;
  const opts = RUNNER_OPTS[call.runner] ?? {};
  const selectors = [];
  let narrowed = false;
  let unclear = false;
  let open = false; // the last argument was an unknown option, which may take the next word
  for (let i = 0; i < call.rest.length; i++) {
    const a = call.rest[i];
    if (a === "--") { open = false; continue; }
    if (!a.startsWith("-")) {
      if (open) unclear = true;
      open = false;
      selectors.push(a);
      continue;
    }
    open = false;
    const eq = a.indexOf("=");
    const opt = eq < 0 ? a : a.slice(0, eq);
    if (opts.full?.has(opt)) return false;
    if (opts.narrow?.has(opt)) {
      if (eq < 0 || a.slice(eq + 1) !== "false") narrowed = true;
      // `--changed main`: the word is the option's own value
      if (a === "--changed" && call.rest[i + 1] && !call.rest[i + 1].startsWith("-")) i++;
    } else if (eq >= 0 || opts.flags?.has(a) || opts.shortFlags?.test(a) || a.startsWith("--no-")) continue;
    else if (opts.value?.has(a)) i++;
    else open = true;
  }
  if (opts.subs?.has(selectors[0])) selectors.shift();
  if (narrowed || (call.runner === "vitest" && selectors[0] === "related")) return true;
  return !unclear && selectors.length >= 1 && selectors.length <= NARROW_MAX_FILES && selectors.every(isTestFile);
}

/** The `security` subcommands agent steps may not run; KEYCHAIN_SUBCOMMANDS of src/steps/claude.ts (a test checks it). */
export const KEYCHAIN_NEVER = ["dump-keychain", "find-generic-password", "find-internet-password", "delete-"];

/**
 * Why `security args` is refused, or undefined when it may run. Strict on purpose: global options before the subcommand
 * are walked, an unknown one is refused, and so is an abbreviation or another case of a refused subcommand.
 */
export function keychainRefusal(args) {
  let help = false;
  let i = 0;
  for (; i < args.length && args[i].startsWith("-"); i++) {
    const a = args[i];
    if (a === "--") { i++; break; }
    if (/^-[hlqv]+$/.test(a)) { help ||= a.includes("h"); continue; }
    if (a.startsWith("-p") || /^-[^-]*i/.test(a)) return "interactive mode";
    return `unknown option ${a.slice(0, 40)}`;
  }
  if (i >= args.length) return help ? undefined : "interactive mode";
  const word = args[i].toLowerCase();
  const refused = word.startsWith("delete-") || (word !== "" && KEYCHAIN_NEVER.some((n) => n.startsWith(word)));
  return refused ? "reads or deletes Keychain items" : undefined;
}

/** The command `name` on the PATH, leaving out this folder. */
function realCommand(name) {
  let me;
  try { me = realpathSync(here); } catch { me = here; }
  for (const d of (process.env.PATH ?? "").split(delimiter)) {
    if (!d) continue;
    let rd;
    try { rd = realpathSync(d); } catch { continue; }
    if (rd === me) continue;
    if (existsSync(join(rd, "..", STAND_IN_MARK))) continue; // the bin/ of a stand-in JDK: it calls this gate
    const p = join(d, name);
    try {
      if (statSync(p).isFile()) { accessSync(p, constants.X_OK); return p; }
    } catch { /* not here */ }
  }
  return undefined;
}

/**
 * The real java. A call through a stand-in JDK names its real java with `--real <path>` (first arguments of the gate);
 * a call through the PATH keeps the PATH's own resolution, so a java on the PATH is not swapped for the JAVA_HOME one.
 */
function realJava(viaStandIn) {
  if (viaStandIn) {
    try { accessSync(viaStandIn, constants.X_OK); return viaStandIn; } catch { /* fall back to the PATH */ }
  }
  return realCommand("java");
}

let current; // the child that gets the signals
function run(cmd, args, env, onExit = (code) => process.exit(code)) {
  if (!current) for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { current.kill(sig); });
  const child = spawn(cmd, args, { stdio: "inherit", env });
  current = child;
  child.on("error", (e) => { console.error(`${args[0] ?? cmd}: ${e.message}`); process.exit(127); });
  child.on("exit", (code, signal) => onExit(code ?? (signal ? 1 : 0)));
}

/** quickSwap for the call; a `java` start is looked at as its Gradle or Maven call, with the options before it. */
function swapFor(name, args) {
  const java = name === "java" ? javaLaunch(args) : undefined;
  if (!java) return quickSwap(name, args, process.env, process.cwd());
  const options = args.slice(0, args[java.at - 2] === "-jar" ? java.at - 2 : java.at - 1);
  return quickSwap(java.tool, args.slice(java.at), process.env, process.cwd(), options);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let rest = process.argv.slice(2);
  let standInJava;
  if (rest[0] === "--real") { standInJava = rest[1]; rest = rest.slice(2); }
  const [name, ...args] = rest;
  // before the real command is looked up: a refusal does not depend on what is on the PATH
  if (name === "security") {
    const why = keychainRefusal(args);
    if (why) {
      console.error(`security ${args.join(" ").replace(/\s+/g, " ").slice(0, 200)}: refused in an agent step (${why}): agent steps may not read or delete Keychain items. To test code that uses the Keychain, put a fake \`security\` first on the PATH (a fake Keychain).`);
      process.exit(1);
    }
  }
  const real = name ? (name === "java" ? realJava(standInJava) : realCommand(name)) : undefined;
  if (!real) {
    console.error(`${name ?? "_gate"}: command not found`);
    process.exit(127);
  }
  const dir = process.env.FACTORY_TEST_SLOTS_DIR;
  if (!dir || !isTestCommand(name, args)) run(real, args, process.env);
  else if (process.env.FACTORY_IN_TEST_SLOT) run(real, gatedArgs(name, args), process.env); // no second slot, but the same daemon priority
  else {
    const wait = /^\d+$/.test(process.env.FACTORY_AGENT_TEST_WAIT_SEC ?? "") ? process.env.FACTORY_AGENT_TEST_WAIT_SEC : "300";
    const mode = isNarrowTestRun(name, args) ? "narrow" : "full";
    const slotted = (command, agentMode, onExit) =>
      run(process.execPath, [join(TOOLS, "test-slot"), dir, ...command], { ...process.env, FACTORY_TEST_SLOT_WAIT_SEC: wait, FACTORY_TEST_SLOT_AGENT: agentMode }, onExit);
    const full = () => slotted([real, ...gatedArgs(name, args)], mode);
    const swap = mode === "full" ? swapFor(name, args) : undefined;
    if (swap?.run) {
      console.error(`test gate: running the quick tests instead of this full run: ${swap.run} (quick_test_cmd) — the full suite runs once on the merged develop (test_develop)`);
      // the command is one argument of sh, never part of a shell line built here
      slotted(["/bin/sh", "-c", swap.run], "narrow", (code) => {
        if (code !== 126 && code !== 127) process.exit(code);
        console.error(`test gate: the quick test command could not run (exit ${code}) — running the full suite`);
        full();
      });
    } else {
      if (swap) console.error(`test gate: full test run through a test slot — ${swap.keep}`);
      full();
    }
  }
}
