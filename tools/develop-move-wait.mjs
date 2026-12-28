#!/usr/bin/env node
// Waits for a new commit on the develop branch of the remote (one visit of the step wait_develop_move).
//
//   develop-move-wait.mjs <develop branch> <base sha> <until epoch seconds>      (run in the workspace)
//
// Exit 0: the remote develop is not at <base sha> any more. Exit 3: this visit's time is over (the caller visits again).
// Exit 4: the deadline <until> has passed. Exit 2: a bad argument. A SIGTERM or SIGINT ends the git calls too, and exits 143.
//
// Env: FACTORY_DEVELOP_MOVE_POLL_SEC (60, at least 0.05), FACTORY_DEVELOP_MOVE_VISIT_SEC (1500, at most 1500: the token of a
// step with repository access lives one hour, and a step that is quiet for 30 minutes counts as stuck).
import { spawn } from "node:child_process";

const seconds = (name, fallback, min) => {
  const v = process.env[name]?.trim();
  const n = v ? Number(v) : Number.NaN;
  return Number.isFinite(n) && n >= min ? n : fallback;
};
const poll = seconds("FACTORY_DEVELOP_MOVE_POLL_SEC", 60, 0.05);
const visit = Math.min(seconds("FACTORY_DEVELOP_MOVE_VISIT_SEC", 1500, 0.05), 1500);
const CALL_MS = 60_000;

const [dev, base, untilText] = process.argv.slice(2);
const bad = (why) => {
  console.error(`develop-move-wait.mjs: ${why}`);
  process.exit(2);
};
if (!dev || dev.startsWith("-")) bad("a develop branch is needed");
if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(base ?? "")) bad("the base must be a commit sha");
if (!/^[0-9]{1,15}$/.test(untilText ?? "")) bad("the deadline must be a number of seconds");
const until = Number.parseInt(untilText, 10) * 1000;

/** The command that is running now, so that a signal can end it (and what it started). */
let current;

/**
 * Ends the command and every process it started (git starts its SSH or HTTPS helper, which may keep running).
 * The command leads its own process group (see call), so the group is ended as one.
 */
function killTree(child) {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // the group is gone already, or the command was never started
    try {
      child.kill("SIGKILL");
    } catch {
      // nothing left to end
    }
  }
}

/** The output of a command, or undefined when it failed or did not answer in time. */
function call(cmd, args, ms) {
  return new Promise((done) => {
    // detached: the command leads a process group of its own, so killTree ends the helpers it starts too
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"], detached: true });
    current = child;
    let out = "";
    const end = (value) => {
      clearTimeout(timer);
      if (current === child) current = undefined;
      killTree(child); // the helpers of a command that finished too
      done(value);
    };
    const timer = setTimeout(() => {
      child.stdout.destroy(); // a helper may keep the pipe open
      end(undefined);
    }, ms);
    child.stdout.on("data", (d) => (out += d));
    child.on("error", () => end(undefined));
    child.on("close", (code) => end(code === 0 ? out.trim() : undefined));
  });
}

const stop = () => {
  if (current) killTree(current);
  process.exit(143);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

const visitEnd = Date.now() + visit * 1000;
let told = "";
for (;;) {
  const left = Math.min(visitEnd, until) - Date.now();
  const remote = await call("git", ["ls-remote", "--exit-code", "origin", `refs/heads/${dev}`], Math.max(1, Math.min(CALL_MS, Math.max(left, 1000))));
  const now = remote?.split(/\s/)[0] || undefined;
  if (now && now !== base) {
    console.log(`develop moved: ${now.slice(0, 8)}`);
    process.exit(0);
  }
  // A failed read says nothing: it counts as not moved (printed once).
  const why = now ? `${dev} is still at ${now.slice(0, 8)}` : `cannot read ${dev} on the remote`;
  if (why !== told) console.log(why);
  told = why;
  if (Date.now() >= until) process.exit(4);
  if (Date.now() >= visitEnd) process.exit(3);
  const wait = Math.max(0, Math.min(poll * 1000, until - Date.now(), visitEnd - Date.now()));
  await new Promise((r) => setTimeout(r, wait));
}
