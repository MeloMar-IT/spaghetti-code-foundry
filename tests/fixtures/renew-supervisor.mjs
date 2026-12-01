// One entry point, like cli.ts: FACTORY_SUPERVISED=1 is the server, anything else is a supervisor. It runs the real
// supervise(), guard, record and handshake against temporary folders. The "supervisor code" is the text of `<dir>/marker`.
// Usage: node renew-supervisor.mjs <dir>; <dir>/scenario.json says what happens: { kind: "full" | "crash" | "silent" | "stop" }.
import "tsx";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const src = (name) => import(new URL(`../../src/${name}`, import.meta.url).href);
const dir = process.argv[2];
const { kind } = JSON.parse(readFileSync(join(dir, "scenario.json"), "utf8"));
const repo = join(dir, "repo");
const file = join(dir, "self-update.json");
const events = join(dir, "events.jsonl");
const say = (event) => appendFileSync(events, JSON.stringify({ pid: process.pid, ppid: process.ppid, ...event }) + "\n");
const marker = () => readFileSync(join(dir, "marker"), "utf8");
const setMarker = (letter) => writeFileSync(join(dir, "marker"), letter.repeat(12));

async function supervisor() {
  const handedOver = process.env.FACTORY_SUPERVISOR_RELAY !== undefined;
  say({ who: "supervisor", marker: marker(), execPath: process.execPath });
  if (handedOver && kind === "crash") process.exit(1);
  if (handedOver && kind === "silent") return void setInterval(() => {}, 1000); // never says "ready"
  const { supervise } = await src("supervise.ts");
  const { selfRestart, startGuard } = await src("self-update-state.ts");
  const { takeOverFromEnv } = await src("supervisor-start.ts");
  const takeOver = takeOverFromEnv();
  const log = (m) => process.stdout.write(`${m}\n`);
  const guard = startGuard(log, { dir: repo, file, steps: [], pollMs: 20 });
  const self = {
    ...selfRestart({ dir: repo, file }),
    code: marker,
    ...(takeOver ? { takeOver } : {}),
    ...(kind === "silent" ? { readyMs: 1500 } : {}),
  };
  process.exit(await supervise(fileURLToPath(import.meta.url), [dir], log, guard, self));
}

async function server() {
  appendFileSync(join(dir, "starts"), "x");
  const n = readFileSync(join(dir, "starts"), "utf8").length;
  const { FACTORY_SUPERVISOR_RENEW: renew, FACTORY_SUPERVISOR_CODE: code, FACTORY_SUPERVISOR_RELAY: relay = null } = process.env;
  say({ who: "server", n, renew, code, relay });
  const alive = () => setInterval(() => {}, 1000);

  if (kind === "crash" || kind === "silent") {
    if (n === 1) setMarker("b");
    process.exit(n < 3 ? 75 : 0);
  }
  if (kind === "stop") {
    if (n === 1) {
      setMarker("b");
      process.exit(75);
    }
    say({ who: "up" });
    return void alive();
  }

  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const { restartForNewSupervisor, supervisorFromEnv } = await src("supervise.ts");
  if (n === 1) {
    // the update: a new commit with new supervisor code, installed and not confirmed yet
    const from = git("rev-parse", "HEAD");
    git("commit", "--allow-empty", "-q", "-m", "v2");
    setMarker("b");
    writeFileSync(file, JSON.stringify({ pending: { from, to: git("rev-parse", "HEAD"), phase: "installed", stamp: 1 } }));
    process.exit(75);
  }
  const ask = (more) => restartForNewSupervisor({ supervisor: supervisorFromEnv(), installed: marker(), drain: () => {}, beforeExit: () => {}, log: () => {}, idle: () => true, ...more });
  if (n === 2) {
    const { confirmStart } = await src("self-update-state.ts");
    const confirmed = await confirmStart("http://127.0.0.1:1", { stamp: 1, log: () => {}, dir: repo, file, fetch: async () => true });
    let checks = 0;
    const result = ask({
      idle: () => ++checks > 1,
      drain: () => say({ who: "drain" }),
      beforeExit: () => say({ who: "beforeExit", checks }),
      // clearly longer than the supervisor's poll: it sees the confirmed record before the exit
      everyMs: 400,
    });
    say({ who: "asked", confirmed, result });
    return void alive(); // the timer of the request does not keep a process alive
  }
  if (n === 3) {
    say({ who: "asked", result: ask() });
    setMarker("c"); // the supervisor's code changes once more
    process.exit(75);
  }
  process.exit(7);
}

await (process.env.FACTORY_SUPERVISED === "1" ? server() : supervisor());
