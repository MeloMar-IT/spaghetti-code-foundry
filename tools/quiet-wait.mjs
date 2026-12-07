#!/usr/bin/env node
// Waits for a quiet moment to merge into develop: no other run holds or waits for @develop, and the remote branch stays
// on one commit for the settle time. It never waits longer than the cap, and then ends with exit 0 too (the caller tries
// once more).
//
//   quiet-wait.mjs <develop branch>      (run in the workspace)
//
// Env: FACTORY_RUN_ID, FACTORY_DEVELOP_SETTLE_SEC (120), FACTORY_DEVELOP_QUIET_MAX_SEC (1800, at most 2100),
// FACTORY_DEVELOP_QUIET_POLL_SEC (15).
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const seconds = (name, fallback, min) => {
  const v = process.env[name]?.trim();
  const n = v ? Number(v) : Number.NaN;
  return Number.isFinite(n) && n >= min ? n : fallback;
};
const settle = seconds("FACTORY_DEVELOP_SETTLE_SEC", 120, 0);
// Below the step's timeout_sec (2400), so the last try still happens.
const max = Math.min(seconds("FACTORY_DEVELOP_QUIET_MAX_SEC", 1800, 0), 2100);
const poll = seconds("FACTORY_DEVELOP_QUIET_POLL_SEC", 15, 0.05);
const CALL_MS = 60_000;

const dev = process.argv[2];
if (!dev) {
  console.error("usage: quiet-wait.mjs <develop branch>");
  process.exit(2);
}

/** The output of a command, or undefined when it failed or did not answer in time. */
function call(cmd, args, ms) {
  return new Promise((done) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    const end = (value) => {
      clearTimeout(timer);
      done(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdout.destroy(); // a helper process of git may keep the pipe open
      child.unref();
      end(undefined);
    }, ms);
    child.stdout.on("data", (d) => (out += d));
    child.on("error", () => end(undefined));
    child.on("close", (code) => end(code === 0 ? out.trim() : undefined));
  });
}

const areaLock = fileURLToPath(new URL("./area-lock", import.meta.url));
console.log(`waiting for a quiet moment: ${dev} unchanged for ${settle}s and no other run at @develop (at most ${max}s)`);
const deadline = Date.now() + max * 1000;
const left = () => deadline - Date.now();
const limit = () => Math.max(1, Math.min(CALL_MS, left()));
let sha, since, told = "";
while (left() > 0) {
  const started = Date.now();
  const remote = await call("git", ["ls-remote", "--exit-code", "origin", `refs/heads/${dev}`], limit());
  const now = remote?.split(/\s/)[0] || undefined;
  // A failed look at the remote says nothing: the settle time starts again.
  if (!now) sha = since = undefined;
  else if (now !== sha) [sha, since] = [now, started];
  const busy = await call(process.execPath, [areaLock, "busy", process.env.FACTORY_RUN_ID ?? "", "@develop"], limit());
  const settleLeft = since === undefined ? undefined : since + settle * 1000 - Date.now();
  if (busy === "QUIET" && settleLeft !== undefined && settleLeft <= 0) {
    console.log(`quiet: trying ${dev} once more`);
    process.exit(0);
  }
  const why = !now ? `cannot read ${dev} on the remote` : busy !== "QUIET" ? (busy ?? "cannot read the locks") : `${dev} is at ${now.slice(0, 8)}`;
  if (why !== told) console.log(why);
  told = why;
  const next = settleLeft > 0 ? Math.min(poll * 1000, Math.max(50, settleLeft)) : poll * 1000;
  await new Promise((r) => setTimeout(r, Math.max(0, Math.min(next, left()))));
}
console.log(`no quiet moment within ${max}s — trying once more anyway`);
process.exit(0);
