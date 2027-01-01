// A short flow in run containers on a real Docker Engine (#2079). Run by the "container run" job of
// .github/workflows/image-budget.yml, on Linux only. Needs `npm run build` and the image scf-run:<version>.
// Usage: node container-check.mjs run <empty absolute folder>   |   node container-check.mjs cleanup <folder>
// Exit code: 0 passed, 1 the check failed, 2 it could not run (bad arguments, not Linux, setup failed).
// Everything lives in the folder it is given: a throwaway data folder, a key file, a fake sign-in for a repository that
// does not exist. Nothing is pushed, and nothing is printed of the fake password or token.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CHECK_REPO = "scf-container-check/no-such-repo";
export const CHECK_STEPS = ["keep_file", "tool", "github_step", "after_github"];
export const DOCKER_TIMEOUT_MS = 60_000;
export const SERVICE_READY_MS = 60_000;
export const RUN_TIMEOUT_MS = 15 * 60_000;
export const STOP_WAIT_MS = 30_000;

const FILE_TEST = `test "$(cat "{{run.dir}}/scf-check.txt")" = scf-container-check`;

export const CHECK_FLOW = `name: container-check
description: A short flow in run containers, checked on a real Docker Engine (#2079).
workspace: empty
steps:
  - id: keep_file
    type: shell
    run: |
      set -eu
      printf '%s\\n' scf-container-check > "{{run.dir}}/scf-check.txt"
  - id: tool
    type: shell
    run: |
      set -eu
      ${FILE_TEST}
      git init -q repo
      cd repo
      printf 'x\\n' > a.txt
      node "$FACTORY_TOOLS/commit-guard.mjs"
      git diff --cached --name-only | grep -qx a.txt
  - id: github_step
    type: shell
    repo_access: true
    run: |
      set -eu
      ${FILE_TEST}
      test "$SCF_GIT_USERNAME" = x-access-token
      test -n "$SCF_GIT_PASSWORD"
      sleep 3
      echo "the step ran with the repository's sign-in"
  - id: after_github
    type: shell
    run: |
      set -eu
      ${FILE_TEST}
`;

export const SAMPLE_MS = 250;
const GITHUB_STEP_DONE_RE = /^✔ github_step \(/;
const INSTALL_ID_RE = /^[\w.-]{1,64}$/;
const RUN_ID_RE = /^[\w-]{1,128}$/;
const FULL_ID_RE = /^[a-f0-9]{64}$/;

/** The two `docker` listings (containers, networks) of everything the run labelled. Throws on an id that is not safe. */
export function leftoverArgs(installId, runId) {
  if (!INSTALL_ID_RE.test(installId)) throw new Error("bad install id");
  if (!RUN_ID_RE.test(runId)) throw new Error("bad run id");
  const filters = ["--filter", `label=scf.install=${installId}`, "--filter", `label=scf.run=${runId}`];
  return {
    containers: ["ps", "-a", "--no-trunc", "--format", "{{.ID}} {{.Names}}", ...filters],
    networks: ["network", "ls", "--no-trunc", "--format", "{{.ID}} {{.Name}}", ...filters],
  };
}

const lines = (s) => String(s).split("\n").map((l) => l.trim()).filter((l) => l !== "");

/** One problem per leftover. A listing that failed (timeout, spawn error, non-zero exit) is a problem, never "nothing left". */
export function leftoverProblems(ps, net) {
  const problems = [];
  for (const [what, r] of [["container", ps], ["network", net]]) {
    if (r.code !== 0) problems.push(`could not list the ${what}s of the run (exit ${r.code}): ${String(r.stderr).trim().slice(0, 200)}`);
    else for (const l of lines(r.stdout)) problems.push(`a ${what} of the run is left: ${l}`);
  }
  return problems;
}

/** What a finished run must show: status succeeded and every step of CHECK_STEPS ok. */
export function runProblems(summary) {
  const problems = [];
  if (summary.status !== "succeeded") problems.push(`the run ended ${summary.status}${summary.reason ? `: ${summary.reason}` : ""}`);
  for (const id of CHECK_STEPS) {
    const rec = summary.history.find((h) => h.id === id);
    if (!rec) problems.push(`step ${id} did not run`);
    else if (!rec.ok) problems.push(`step ${id} failed`);
  }
  return problems;
}

/**
 * The container states over the run (C1). `timeline` holds `{ at: "sample", ok, containers: [{ role, state }] }` in the order
 * they were taken, and `{ at: "github_done" }` when the log showed the github step's result (its GitHub container is already
 * stopped by then). Needs: the run container paused while the GitHub container ran, and nothing of the GitHub container or a
 * paused run container after the step's result, and at least one look after it.
 */
export function githubProblems(timeline) {
  const problems = [];
  let done = false;
  let looksAfter = 0;
  let pausedWithGithub = false;
  for (const e of timeline) {
    if (e.at === "github_done") {
      done = true;
      continue;
    }
    if (!e.ok) {
      problems.push("could not look at the containers of the run");
      continue;
    }
    const paused = e.containers.some((c) => c.role === "run" && c.state === "paused");
    const github = e.containers.filter((c) => c.role === "github");
    if (!done) {
      if (paused && github.some((c) => c.state === "running")) pausedWithGithub = true;
      continue;
    }
    looksAfter++;
    if (github.length > 0) problems.push("the GitHub container of the step is still there after the step");
    if (paused) problems.push("the run container is still paused after the GitHub step");
  }
  if (!pausedWithGithub) problems.push("never saw the run container paused while its GitHub container ran");
  if (!done) problems.push("the log did not show the result of github_step");
  else if (looksAfter === 0) problems.push("no look at the containers after github_step");
  return problems;
}

/** `docker ps` lines (`<state> <role>`) to `{ role, state }`. */
export function parseStates(out) {
  return lines(out).map((l) => {
    const [state = "", role = ""] = l.split(" ");
    return { state, role };
  });
}

/** What the container service must have logged for the run. */
export function serviceLogProblems(log, runId) {
  const all = lines(log);
  const problems = [];
  for (const want of [`started the container of run ${runId}`, `started the GitHub container of run ${runId}`]) {
    if (!all.some((l) => l.includes(want))) problems.push(`the service log has no "${want}"`);
  }
  for (const l of all) if (l.includes("could not remove")) problems.push(`the service log says: ${l.slice(0, 200)}`);
  return problems;
}

/** Ids from the label listings that cleanup may remove: full 64-hex ids only. */
export function cleanupTargets(ps, net) {
  const ids = (s) => lines(s).map((l) => l.split(" ")[0] ?? "").filter((id) => FULL_ID_RE.test(id));
  return { containers: ids(ps), networks: ids(net) };
}

/**
 * Is this the container service of this check? The command line must be `…dist/cli.js containers` and, when `environ`
 * and `home` are given, the process must have been started with SCF_HOME=<home> (a service of another install is not ours).
 */
export function isServiceProcess(cmdline, environ, home) {
  const args = String(cmdline).split("\0");
  const i = args.findIndex((a) => a.endsWith("dist/cli.js"));
  if (i < 0 || args[i + 1] !== "containers") return false;
  if (environ === undefined || home === undefined) return true;
  return String(environ).split("\0").includes(`SCF_HOME=${home}`);
}

/** `docker` with a time limit. Never rejects: `code` is -1 when it could not start or ran out of time. */
export function dockerCall(args, timeoutMs = DOCKER_TIMEOUT_MS) {
  return new Promise((done) => {
    execFile("docker", args, { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
      done({ code, stdout: String(stdout), stderr: error && code === -1 ? `${stderr}${error.message}` : String(stderr) });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One look at the containers of the install: their states and roles. Never throws. */
async function sampleStates(installId) {
  const r = await dockerCall(["ps", "-a", "--no-trunc", "--filter", `label=scf.install=${installId}`, "--format", '{{.State}} {{.Label "scf.role"}}']);
  return r.code === 0 ? { at: "sample", ok: true, containers: parseStates(r.stdout) } : { at: "sample", ok: false, containers: [] };
}

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Stops the service: SIGTERM, a wait, SIGKILL. Resolves when it has exited. */
async function stopService(child, exited) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([exited, sleep(STOP_WAIT_MS)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([exited, sleep(5000)]);
  }
}

/** Best effort and never throws: stops our service if it is still ours, then removes every container and network of the install. */
async function cleanup(dir, o) {
  const home = join(dir, "home");
  try {
    const pid = Number.parseInt(readText(join(dir, "service.pid")) ?? "", 10);
    if (Number.isSafeInteger(pid) && pid > 1) {
      const cmd = readText(`/proc/${pid}/cmdline`);
      if (cmd !== undefined && isServiceProcess(cmd, readText(`/proc/${pid}/environ`) ?? "", home)) process.kill(pid, "SIGKILL");
    }
  } catch (e) {
    o.err(`cleanup: could not stop the service: ${e.message}\n`);
  }
  let id;
  try {
    id = JSON.parse(readText(join(home, "install.json")) ?? "{}").id;
  } catch {
    id = undefined;
  }
  if (typeof id !== "string" || !INSTALL_ID_RE.test(id)) return;
  const filter = ["--filter", `label=scf.install=${id}`];
  const ps = await dockerCall(["ps", "-a", "--no-trunc", "-q", ...filter]);
  const net = await dockerCall(["network", "ls", "--no-trunc", "-q", ...filter]);
  if (ps.code !== 0 || net.code !== 0) o.err("cleanup: could not list the containers or networks\n");
  const targets = cleanupTargets(ps.code === 0 ? ps.stdout : "", net.code === 0 ? net.stdout : "");
  for (const c of targets.containers) {
    const r = await dockerCall(["rm", "-f", "-v", c]);
    if (r.code !== 0) o.err(`cleanup: could not remove container ${c.slice(0, 12)}\n`);
  }
  for (const n of targets.networks) {
    const r = await dockerCall(["network", "rm", n]);
    if (r.code !== 0) o.err(`cleanup: could not remove network ${n.slice(0, 12)}\n`);
  }
}

function startService(dir, env) {
  const cli = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
  const child = spawn(process.execPath, [cli, "containers"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const state = { log: "" };
  const exited = new Promise((r) => child.once("close", r));
  const spawned = new Promise((resolveSpawn, rejectSpawn) => {
    child.once("error", rejectSpawn);
    child.once("spawn", resolveSpawn);
  });
  const ready = new Promise((resolveReady) => {
    const take = (b) => {
      state.log += b.toString("utf8");
      if (state.log.includes("The container service is listening on")) resolveReady(true);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    exited.then(() => resolveReady(false));
  });
  // bookkeeping for the external cleanup; a failed write must not stop the check, `finally` stops the child anyway
  try {
    writeFileSync(join(dir, "service.pid"), `${child.pid}\n`);
  } catch {
    /* the finally block of the run still stops the child */
  }
  return { child, state, exited, ready, spawned };
}

async function runMode(dir, o) {
  const home = join(dir, "home");
  const keyFile = join(dir, "key");
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
  writeFileSync(join(home, "config.yaml"), 'containers:\n  runs: "on"\n  max_minutes: 15\n');
  const env = { ...process.env, SCF_HOME: home, FACTORY_HOME: home, SCF_CREDENTIAL_KEY_FILE: keyFile };
  Object.assign(process.env, { SCF_HOME: home, FACTORY_HOME: home, SCF_CREDENTIAL_KEY_FILE: keyFile });

  const dist = (p) => import(new URL(`../dist/${p}`, import.meta.url).href);
  const [{ createUser }, { addRepo }, { parseFlow }, { runFlow }, { ensureInstall }] = await Promise.all([
    dist("auth/users.js"), dist("auth/repos.js"), dist("flow/load.js"), dist("engine/runner.js"), dist("data/install.js"),
  ]);
  const install = ensureInstall(home);
  if (!install) throw new Error("no install id");
  const user = await createUser({ name: "Container check", email: "container-check@example.com", password: randomBytes(24).toString("hex"), role: "admin" });
  addRepo(user.id, { url: `https://github.com/${CHECK_REPO}`, method: "github-token", token: `github_pat_${randomBytes(20).toString("hex")}` });

  const svc = startService(dir, env);
  let summary;
  const problems = [];
  try {
    await svc.spawned;
    const up = await Promise.race([svc.ready, sleep(SERVICE_READY_MS).then(() => false)]);
    if (!up) {
      o.err(`the container service did not start:\n${svc.state.log.slice(-2000)}\n`);
      return 2;
    }
    // C1: the container states are sampled while the run goes on, and the result line of github_step marks the boundary
    const timeline = [];
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        timeline.push(await sampleStates(install.id));
        await sleep(SAMPLE_MS);
      }
    })();
    const summaryOrError = await Promise.resolve().then(() => runFlow(parseFlow(CHECK_FLOW, "container-check"), {
      task: "container check",
      repo: home,
      runsDir: join(home, "runs"),
      vars: { github_repo: CHECK_REPO },
      owner: user.id,
      source: "cli",
      localTest: true,
      flowId: "container-check",
      signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
      log: (m) => {
        o.out(`${m}\n`);
        if (GITHUB_STEP_DONE_RE.test(m)) timeline.push({ at: "github_done" });
      },
    })).catch((e) => e);
    sampling = false;
    await sampler;
    timeline.push(await sampleStates(install.id)); // one look after the run too
    if (summaryOrError instanceof Error) {
      problems.push(`the run threw: ${summaryOrError.message}`);
    } else {
      summary = summaryOrError;
      problems.push(...runProblems(summary));
      problems.push(...githubProblems(timeline));
      const a = leftoverArgs(install.id, summary.runId);
      problems.push(...leftoverProblems(await dockerCall(a.containers), await dockerCall(a.networks)));
    }
  } finally {
    await stopService(svc.child, svc.exited);
  }
  if (summary) problems.push(...serviceLogProblems(svc.state.log, summary.runId));
  if (problems.length > 0) {
    for (const p of problems) o.err(`FAILED: ${p}\n`);
    o.err(`service log (end):\n${svc.state.log.slice(-3000)}\n`);
    return 1;
  }
  o.out("all four steps ran, started the GitHub container of the run, and no container, network or proxy of the run is left\n");
  return 0;
}

/** The command line. Returns the exit code. */
export async function main(o) {
  const [mode, dir] = o.argv;
  if ((mode !== "run" && mode !== "cleanup") || typeof dir !== "string" || !isAbsolute(dir) || o.argv.length !== 2) {
    o.err("usage: container-check.mjs run|cleanup <absolute folder>\n");
    return 2;
  }
  if (o.platform !== "linux") {
    o.err("this check runs on Linux only\n");
    return 2;
  }
  if (mode === "cleanup") {
    await cleanup(dir, o);
    return 0;
  }
  try {
    if (!existsSync(dir) || readdirSync(dir).length > 0) {
      o.err("the folder must exist and be empty\n");
      return 2;
    }
    return await runMode(dir, o);
  } catch (e) {
    o.err(`could not run the check: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

const isMain = process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = await main({
    argv: process.argv.slice(2),
    platform: process.platform,
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  });
}
