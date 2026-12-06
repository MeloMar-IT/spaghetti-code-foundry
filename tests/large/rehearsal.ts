// The update rehearsal's sandbox: a throw-away origin, an install checkout of the current working tree, its own data folder
// and HOME, and the real `serve` command under its real supervisor. No network, no GitHub, no real data folder or Keychain.
// Not in tests/helpers/, so a change here does not make `vitest --changed` run every test.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { localRepoName } from "../../src/auth/local-name.js";
import { addRepo } from "../../src/auth/repos.js";
import { createUser } from "../../src/auth/users.js";
import { loadFindings, type Finding } from "../../src/monitor/findings.js";
import { TESTED_DIR, testedKey } from "../../src/self-update-tests.js";
import { descendants, processTable, signalRows, type ProcRow } from "../../src/steps/proc-tree.js";

const REPO = resolve(import.meta.dirname, "../..");
const MIN = 60_000;
const PASSWORD = "fake-test-value";
const EMAIL = "admin@example.com";

/** Throws unless the environment of every child of the rehearsal stays inside `root`. */
export function assertSandboxed(env: NodeJS.ProcessEnv, root: string): void {
  for (const name of ["HOME", "FACTORY_HOME", "FACTORY_LOCK_DIR", "FACTORY_GH_BIN", "FACTORY_CLAUDE_BIN"]) {
    const value = env[name];
    if (!value || !resolve(value).startsWith(root + sep)) throw new Error(`rehearsal: ${name} is not inside the sandbox`);
  }
  for (const name of ["SCF_HOME", "SCF_LOCK_DIR", "SCF_GH_BIN"]) if (env[name] !== undefined) throw new Error(`rehearsal: ${name} must not be set`);
  for (const name of ["SCF_SECURITY_BIN", "SCF_TEST_KEYCHAIN_REFUSALS"]) if (!env[name]) throw new Error(`rehearsal: ${name} is missing`);
}

const freePort = () =>
  new Promise<number>((done, fail) => {
    const s = createServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => (a && typeof a === "object" ? done(a.port) : fail(new Error("no port"))));
    });
  });

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const rowKey = (r: ProcRow) => `${r.pid} ${r.start}`;

/** A file of the release commit: its text is put into dist/cli.js by the sandbox's build step (no hook in the shipped server). */
export const START_FILE = ".rehearsal-start";
export const START_MARK = "// rehearsal start code";
export const SLOW_BEGIN = "rehearsal: slow start";
export const SLOW_OVER = "rehearsal: slow start over";

/** Start code for a new server that never answers; the timer keeps it alive. */
export const NEVER_ANSWERS = `${START_MARK}\nif (process.env.FACTORY_SUPERVISED === "1") await new Promise(() => setInterval(() => {}, 1000));\n`;

/** Start code for a new server that is slow for `ms` but sends progress every 2 s. */
export function slowStart(ms: number): string {
  if (!Number.isInteger(ms) || ms < 1000 || ms > 600_000) throw new Error("rehearsal: the slow start must be a whole number from 1000 to 600000 ms");
  return `${START_MARK}
if (process.env.FACTORY_SUPERVISED === "1") {
  process.stdout.write("${SLOW_BEGIN}, ${ms} ms with progress\\n");
  const beat = setInterval(() => {
    if (process.send && process.connected) process.send({ type: "beat" }, undefined, undefined, () => {});
  }, 2000);
  await new Promise((r) => setTimeout(r, ${ms}));
  clearInterval(beat);
  process.stdout.write("${SLOW_OVER}\\n");
}
`;
}

/** Run by the build step after `npm run build`: puts the release's start code after the shebang of dist/cli.js. */
const INSERT_SCRIPT = `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const code = ${JSON.stringify(START_FILE)};
const mark = ${JSON.stringify(START_MARK)};
if (existsSync(code) && existsSync("dist/cli.js")) {
  const cli = readFileSync("dist/cli.js", "utf8");
  if (!cli.includes(mark)) {
    const at = cli.startsWith("#!") ? cli.indexOf("\\n") + 1 : 0;
    writeFileSync("dist/cli.js", cli.slice(0, at) + readFileSync(code, "utf8") + "\\n" + cli.slice(at));
  }
}
`;

export interface RunView {
  status: string;
  reason?: string;
  resumes?: number;
  resumeLog?: { at: string; from: string }[];
}

export interface SandboxOptions {
  healthMs: number;
  /** The longest wait for a new version that reports progress (FACTORY_SELF_UPDATE_MAX_HEALTH_MS). */
  maxHealthMs?: number;
  /** Over the sandbox's environment (for the test of the check itself). */
  env?: NodeJS.ProcessEnv;
  /** Called with the root as soon as it exists. */
  onRoot?: (root: string) => void;
  /** `claude` and `gh` in bin/ run the fakes of tests/fixtures/ (else they refuse every call). */
  fakes?: boolean;
  /** The test step of an update fails on every try. */
  failingTests?: boolean;
  /** A local project to file the self-update's bug story in (FACTORY_SELF_UPDATE_STORY_TO); never GitHub. */
  storyStore?: boolean;
  /** More YAML for config.yaml. */
  config?: string;
}

export function sandbox(o: SandboxOptions) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "scf-rehearsal-"));
  try {
    return build(root, o);
  } catch (e) {
    rmSync(root, { recursive: true, force: true });
    throw e;
  }
}
export interface HealthBody {
  version?: { commit?: string };
  update?: { waiting?: boolean; commit?: string; text?: string };
}
export type Sandbox =ReturnType<typeof sandbox>;

function build(root: string, o: SandboxOptions) {
  o.onRoot?.(root);
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  const install = join(root, "install");
  const data = join(root, "data");
  const bin = join(root, "bin");
  const work = join(root, "work");
  const marker = join(root, "tests-ran");
  const builds = join(root, "builds");
  const insertScript = join(root, "insert-start.mjs");
  writeFileSync(insertScript, INSERT_SCRIPT);
  // the test command must be plain text, or no release record can ever match it
  if (!/^[A-Za-z0-9_./+-]+$/.test(root)) throw new Error("rehearsal: the temporary folder has a name the test command cannot hold");
  const testArgs = ["dist/cli.js", marker];
  const testCmd = `cp ${testArgs.join(" ")}`;
  const steps = {
    // reuses the repository's modules, so nothing is downloaded
    install: { cmd: "ln", args: ["-sfn", join(REPO, "node_modules"), "node_modules"], timeoutMs: MIN },
    build: { cmd: "sh", args: ["-c", 'npm run build && node "$2" && echo "$(git rev-parse HEAD) $(pwd -P)" >> "$1"', "sh", builds, insertScript], timeoutMs: 3 * MIN },
    test: o.failingTests
      ? { cmd: "sh", args: ["-c", 'echo "rehearsal: the tests fail on purpose" >&2; exit 1'], timeoutMs: MIN }
      : { cmd: "cp", args: testArgs, timeoutMs: MIN },
  };
  const project = join(root, "project");
  const storiesDir = join(root, "stories");

  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ["SCF_HOME", "SCF_LOCK_DIR", "SCF_GH_BIN", "FACTORY_SUPERVISED", "SCF_SUPERVISED", "FACTORY_NO_SUPERVISE", "SCF_NO_SUPERVISE"]) delete env[k];
  Object.assign(env, {
    HOME: join(root, "home"),
    FACTORY_HOME: data,
    FACTORY_LOCK_DIR: join(data, "locks"),
    FACTORY_GH_BIN: join(bin, "gh"),
    FACTORY_CLAUDE_BIN: join(bin, "claude"),
    FAKE_GH_LOG: join(root, "gh.log"),
    FACTORY_SELF_UPDATE_RETRY_MS: "2000",
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    FACTORY_NO_OPEN: "1",
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    FACTORY_SELF_UPDATE_CHECK_MS: "1000",
    FACTORY_SELF_UPDATE_HEALTH_MS: String(o.healthMs),
    ...(o.maxHealthMs !== undefined ? { FACTORY_SELF_UPDATE_MAX_HEALTH_MS: String(o.maxHealthMs) } : {}),
    FACTORY_SELF_UPDATE_STEPS: JSON.stringify(steps),
    FACTORY_SELF_UPDATE_ORIGIN: origin,
    ...o.env,
  });
  assertSandboxed(env, root); // before the first subprocess

  const run = (cwd: string, cmd: string, args: string[], timeout = MIN) =>
    execFileSync(cmd, args, { cwd, env, timeout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16_000_000 });
  const git = (cwd: string, ...args: string[]) => run(cwd, "git", args).trim();

  for (const dir of [join(root, "home"), data, bin, work, seed]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, "gitconfig"), "");
  // no GitHub and no agent: anything that asks is refused
  for (const name of ["gh", "claude", "codex"]) {
    writeFileSync(join(bin, name), "#!/bin/sh\necho 'not available in the rehearsal' >&2\nexit 1\n");
    chmodSync(join(bin, name), 0o755);
  }
  if (o.fakes) {
    // the fixtures of the test suite, through small wrappers inside the sandbox
    writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${join(REPO, "tests/fixtures/fake-claude.mjs")}" "$@"\n`);
    writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec "${join(REPO, "tests/fixtures/fake-gh.sh")}" "$@"\n`);
    for (const name of ["claude", "gh"]) chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(data, "config.yaml"), `self_update:\n  enabled: true\n  repo: acme/foundry\n  channel: early\n${o.config ?? ""}`);
  // small git repositories: the folder a run works in, and the local story store
  for (const dir of o.storyStore ? [project, storiesDir] : [project]) {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "README.md"), "rehearsal\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "init");
  }
  let storyName = "";

  // the seed holds the current working tree: tracked files and new files that are not ignored
  const files = run(REPO, "git", ["-c", `safe.directory=${REPO}`, "ls-files", "-z", "--cached", "--others", "--exclude-standard"])
    .split("\0")
    .filter((f) => f && f !== "node_modules");
  for (const f of files) {
    const from = join(REPO, f);
    if (!lstatSync(from, { throwIfNoEntry: false })) continue; // deleted, not committed yet
    mkdirSync(dirname(join(seed, f)), { recursive: true });
    cpSync(from, join(seed, f), { recursive: true, verbatimSymlinks: true });
  }
  git(root, "init", "--bare", "-b", "main", origin);
  git(seed, "init", "-b", "main");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "current");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "-q", "origin", "main", "main:develop");
  git(root, "clone", "-q", origin, install);
  symlinkSync(join(REPO, "node_modules"), join(install, "node_modules"), "dir");
  // .gitignore names the folder `node_modules/`, which does not cover a link
  mkdirSync(join(install, ".git", "info"), { recursive: true });
  appendFileSync(join(install, ".git", "info", "exclude"), "node_modules\n");
  run(install, "npm", ["run", "build"], 5 * MIN);

  let server: ChildProcess | undefined;
  let exited = false;
  let output = "";
  let base = "";
  let cookie = "";
  let csrf = "";
  let killGroup = () => {};
  const teardown = new AbortController();
  const request = (path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, { ...init, signal: AbortSignal.any([AbortSignal.timeout(5_000), teardown.signal]) });
  const tail = () => output.split("\n").slice(-80).join("\n");

  /** Waits until `check` gives a value. A request that fails while the server restarts counts as "not yet". */
  async function until<T>(what: string, ms: number, check: () => T | undefined | Promise<T | undefined>): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      let value: T | undefined;
      try {
        value = await check();
      } catch {
        value = undefined;
      }
      if (value !== undefined) return value;
      const why = exited ? "the server ended" : Date.now() >= end ? `not within ${Math.round(ms / 1000)} s` : undefined;
      if (why) throw new Error(`rehearsal: waiting for ${what}: ${why}\n${tail()}`);
      await pause(200);
    }
  }

  async function signIn(): Promise<void> {
    const res = await request("/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: EMAIL, password: PASSWORD }) });
    if (res.status !== 200) throw new Error(`sign-in failed with ${res.status}`);
    cookie = res.headers.getSetCookie()[0]!.split(";")[0]!;
    csrf = ((await res.json()) as { csrfToken?: string }).csrfToken ?? "";
  }

  /** An authenticated request. A post carries the CSRF token and the origin; a 401 (the session went with a restart) signs in again once. */
  async function api(path: string, init: RequestInit = {}): Promise<Response> {
    const send = async () => {
      if (!cookie) await signIn();
      const post = (init.method ?? "GET") !== "GET";
      const headers = { ...(init.headers as Record<string, string> | undefined), cookie, ...(post ? { "x-csrf-token": csrf, origin: base, "content-type": "application/json" } : {}) };
      return request(path, { ...init, headers });
    };
    let res = await send();
    if (res.status === 401) {
      cookie = "";
      res = await send();
    }
    return res;
  }

  /** The running commit as GET /api/health says it. */
  async function health(): Promise<HealthBody | undefined> {
    if (!cookie) await signIn();
    const res = await request("/api/health", { headers: { cookie } });
    if (res.status === 401) cookie = "";
    if (res.status !== 200) return undefined;
    return (await res.json()) as HealthBody;
  }
  async function healthCommit(): Promise<string | undefined> {
    return (await health())?.version?.commit;
  }

  async function prepareData(): Promise<void> {
    const before = { FACTORY_HOME: process.env.FACTORY_HOME, FACTORY_LOCK_DIR: process.env.FACTORY_LOCK_DIR };
    process.env.FACTORY_HOME = data;
    process.env.FACTORY_LOCK_DIR = join(data, "locks");
    try {
      const admin = await createUser({ name: "Rehearsal Admin", email: EMAIL, password: PASSWORD, role: "admin" });
      if (o.storyStore && !storyName) {
        storyName = localRepoName(addRepo(admin.id, { url: storiesDir, method: "local" }));
        env.FACTORY_SELF_UPDATE_STORY_TO = storyName;
      }
    } finally {
      Object.assign(process.env, before);
    }
  }

  return {
    root,
    install,
    marker,
    builds: () => (existsSync(builds) ? readFileSync(builds, "utf8").split("\n").filter(Boolean) : []),
    output: () => output,
    head: () => git(install, "rev-parse", "HEAD"),
    record: () =>
      JSON.parse(readFileSync(join(data, "self-update.json"), "utf8")) as {
        pending?: unknown;
        updated?: { to: string };
        failed?: { commit: string; stage: string; back?: string; backOk?: boolean; startTries?: number; tries?: number };
        reports?: { commit: string; story?: { repo: string; issue: number } }[];
      },
    project,
    storiesDir,
    /** The local project that gets the bug story (with `storyStore`). */
    storyRepo: () => storyName,
    /** The lines the fake gh logged. */
    ghCalls: () => (existsSync(join(root, "gh.log")) ? readFileSync(join(root, "gh.log"), "utf8").split("\n").filter(Boolean) : []),
    /** What the monitor found, as it saved it. */
    findings: (): Finding[] => loadFindings(join(data, "monitor-findings.json")).findings,
    api,
    /** Starts a flow as an admin (POST /api/runs) in the project folder; gives the run id. */
    async startRun(yaml: string, task: string): Promise<string> {
      const res = await api("/api/runs", { method: "POST", body: JSON.stringify({ yaml, task, repo: project }) });
      if (res.status !== 201) throw new Error(`rehearsal: starting the run gave ${res.status}: ${await res.text()}`);
      return ((await res.json()) as { runId: string }).runId;
    },
    /** The run as GET /api/runs/:id shows it. */
    async run(id: string): Promise<RunView> {
      const res = await api(`/api/runs/${id}`);
      if (res.status !== 200) throw new Error(`rehearsal: the run gave ${res.status}`);
      return (await res.json()) as RunView;
    },
    read: (file: string) => readFileSync(join(seed, file), "utf8"),
    until,
    health,
    healthCommit,

    /** Commits `change` in the seed and pushes it to main. `recorded`: the release record of its tree is written first. */
    publish(change: Record<string, string>, opts: { recorded?: boolean } = {}): string {
      for (const [name, text] of Object.entries(change)) writeFileSync(join(seed, name), text);
      git(seed, "add", "-A");
      git(seed, "commit", "-q", "-m", "release");
      if (opts.recorded) {
        const tree = git(seed, "rev-parse", "HEAD^{tree}");
        mkdirSync(join(data, TESTED_DIR), { recursive: true });
        writeFileSync(join(data, TESTED_DIR, testedKey(tree, testCmd)), `run rehearsal-1, ${new Date().toISOString().slice(0, 16)}Z, tree ${tree}\n`);
      }
      git(seed, "push", "-q", "origin", "main");
      return git(seed, "rev-parse", "HEAD");
    },

    /** Starts `serve` as a person does (its supervisor included) and waits until health shows the installed commit. */
    async start(): Promise<void> {
      assertSandboxed(env, root);
      await prepareData();
      const port = await freePort();
      base = `http://127.0.0.1:${port}`;
      // a process group of its own, so everything can be stopped
      const child = spawn(process.execPath, [join(install, "dist", "cli.js"), "serve", "--port", String(port), "--repo", work], { cwd: work, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      server = child;
      killGroup = () => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          // gone
        }
      };
      process.on("exit", killGroup);
      const take = (b: Buffer) => (output += b.toString());
      child.stdout.on("data", take);
      child.stderr.on("data", take);
      child.once("exit", () => (exited = true));
      child.once("error", (e) => {
        output += `${e.message}\n`;
        exited = true;
      });
      const commit = git(install, "rev-parse", "HEAD");
      await until("the first start", 2 * MIN, async () => ((await healthCommit()) === commit ? true : undefined));
    },

    /** Stops the whole process tree. Throws when force was needed: the Foundry then left something behind. */
    async stop(): Promise<void> {
      teardown.abort();
      const child = server;
      if (!child?.pid) return;
      server = undefined;
      // noted before the stop: update steps run in groups of their own
      const tree = descendants(processTable() ?? [], child.pid);
      const left = () => {
        const now = new Set((processTable() ?? []).map(rowKey));
        return tree.filter((r) => now.has(rowKey(r)));
      };
      const gone = async (ms: number) => {
        const end = Date.now() + ms;
        while (!exited || left().length) {
          if (Date.now() >= end) return false;
          await pause(200);
        }
        return true;
      };
      if (!exited) child.kill("SIGTERM");
      const clean = await gone(15_000);
      let dead = true;
      if (!clean) {
        killGroup();
        signalRows(left(), "SIGKILL");
        dead = await gone(10_000);
      }
      process.off("exit", killGroup);
      if (!clean) throw new Error(`rehearsal: processes had to be killed${dead ? "" : " and some are still running"}\n${tail()}`);
    },

    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}
