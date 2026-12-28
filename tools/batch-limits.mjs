// The limits and the test-run counts of the batch search (#1867). A pure module: the trusted helper (github-ci.mjs) and
// develop-batch.mjs both import it, so neither imports the other.
// Every full test run counts when it starts: GitHub tries are written to a ledger in the run folder by the helper
// (<run-dir>/batch-github-tries.jsonl, one line a try), runs on this computer by `develop-batch.mjs ran`.
// The helper reads batch.json and the ledger, which the test step could change: reads are bounded, never follow a symlink,
// and use only validated numbers. A forged file can only change counts or make the helper skip. Writes open the file without
// following a link (O_NOFOLLOW), so a link planted before or during the write is refused, never written through.
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

export const TRIES_FILE = "batch-github-tries.jsonl";
/** Written by the helper when it skips a commit because the batch is over a limit: GitHub was in use for this batch. */
export const HELPER_FLAG = "batch-github-helper";
export const MAX_TESTS = 12;
const MAX_BYTES = 1024 * 1024;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

/** The search stops before a new test run when it has gone on this long after the first red result (seconds). */
export const redLimit = () => {
  const sec = Number(process.env.FACTORY_BATCH_RED_LIMIT_SEC);
  return (sec > 0 ? sec : 1800) * 1000;
};

/** The counts of a batch state; a state saved by an older version has none. */
export function counts(s) {
  s.runs ??= { github: 0, here: 0, reused: 0 };
  s.runs.github ??= 0;
  s.runs.here ??= 0;
  s.runs.reused ??= 0;
  s.tests ??= 0;
  return s;
}

/** One line: how long develop was held by the batch search and how many test runs it took. */
export function held(s, now = Date.now()) {
  const { runs } = counts({ ...s, runs: { ...s.runs } });
  const min = Math.max(0, Math.round((now - s.started) / 60000));
  const total = runs.github + runs.here;
  const reused = runs.reused ? `, ${runs.reused} answer${runs.reused === 1 ? "" : "s"} reused` : "";
  return `batch ${s.id}: develop held for ${min} min by the batch search, ${total} test run${total === 1 ? "" : "s"} (${runs.github} on GitHub, ${runs.here} on this computer${reused})`;
}

/** Why the search must stop before it starts another test run, or "". */
export function tooLong(s, now = Date.now()) {
  const deadline = Number(process.env.FACTORY_BATCH_DEADLINE_SEC || 14400) * 1000;
  if (now - s.started > deadline) return "the batch took too long";
  const red = redLimit();
  if (s.redAt && now - s.redAt > red) return `the search went on for more than ${Math.round(red / 60000)} min after the first red test run`;
  if ((s.tests ?? 0) >= MAX_TESTS) return `the search needed ${MAX_TESTS} test runs`;
  return "";
}

const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);

/** The text of a regular file, at most 1 MiB, or "" when it is missing, a link, not regular or unreadable. */
function readBounded(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | NO_FOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) return "";
    const buf = Buffer.alloc(Math.min(st.size, MAX_BYTES));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // nothing more to do
      }
    }
  }
}

/**
 * Writes one GitHub try to the ledger, before the commit is pushed. The file is opened without following a link and
 * checked through the same descriptor. Throws when it cannot be written (then nothing is pushed).
 */
export function noteGithubTry(dir, sha, now) {
  mkdirSync(dir, { recursive: true });
  const fd = openSync(join(dir, TRIES_FILE), constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("the ledger of GitHub tries is not a regular file");
    if (st.size > MAX_BYTES) throw new Error("the ledger of GitHub tries is too large");
    let lead = "";
    if (st.size > 0) {
      // A partial last line (a write that stopped halfway) must not swallow the new entry.
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, st.size - 1);
      if (last[0] !== 0x0a) lead = "\n";
    }
    writeSync(fd, `${lead}${JSON.stringify({ sha: String(sha), at: now })}\n`);
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes the flag that says GitHub is in use for a skipped batch. A link already at that name is removed first (the link
 * itself, never its target), and the file is then created exclusively, so nothing is written through a link.
 */
export function writeHelperFlag(dir) {
  const path = join(dir, HELPER_FLAG);
  rmSync(path, { force: true });
  writeFileSync(path, "", { flag: "wx" });
}

/** How many GitHub tries the ledger holds from `since` on (the time the batch started). */
export function githubTries(dir, since) {
  if (typeof since !== "number" || !Number.isFinite(since)) return 0;
  let n = 0;
  for (const line of readBounded(join(dir, TRIES_FILE)).split("\n")) {
    if (!line.trim()) continue;
    try {
      const at = JSON.parse(line)?.at;
      if (typeof at === "number" && Number.isFinite(at) && at >= since) n++;
    } catch {
      // a broken or partial line is skipped
    }
  }
  return n;
}

/** The current counts: GitHub = the baseline of the batch plus the ledger; tests = GitHub + here. */
export function tally(s, tries) {
  counts(s);
  const saved = count(s.runs.github), now = count(tries);
  // A state saved by an older version has no baseline: what it had counted for GitHub becomes it.
  if (!Number.isSafeInteger(s.ledgerBase) || s.ledgerBase < 0) s.ledgerBase = saved;
  else {
    // `ledgerTries` = ledger tries the last count already included. Whatever is above base + that was added by an
    // older writer (a rollback): it moves into the baseline.
    // ASSUMED: without a valid `ledgerTries` (a state saved before it, or a writer that did not update it) the saved
    // count is taken as holding no ledger tries. This over-counts, so the limits stop earlier, but a read-only check
    // (`batchStop`) that never saves cannot undercount a rolled-back state, however often it reads the same file.
    const seen = Number.isSafeInteger(s.ledgerTries) && s.ledgerTries >= 0 ? s.ledgerTries : 0;
    s.ledgerBase += Math.max(0, saved - s.ledgerBase - seen);
  }
  s.ledgerTries = now;
  s.runs.github = s.ledgerBase + now;
  s.runs.here = count(s.runs.here);
  s.tests = s.runs.github + s.runs.here;
  return s;
}

/** A full test run starts on this computer (`develop-batch.mjs ran`). */
export function ranHere(s) {
  counts(s);
  s.runs.here = count(s.runs.here) + 1;
  s.ran = count(s.ran) + 1;
  s.tests = count(s.runs.github) + s.runs.here;
  return s;
}

/** A result of a test run: `where` is "github", "here" or "reused". A run here that `ran` did not count (an older step text) counts now. */
export function countResult(s, where) {
  counts(s);
  if (where === "reused") s.runs.reused = count(s.runs.reused) + 1;
  else if (where === "here" && !s.ran) s.runs.here = count(s.runs.here) + 1;
  delete s.ran;
  s.tests = count(s.runs.github) + count(s.runs.here);
  return s;
}

/** Why the search must stop before another GitHub try, from <dir>/batch.json, or "". Never throws. */
export function batchStop(dir, now = Date.now()) {
  try {
    const s = JSON.parse(readBounded(join(dir, "batch.json")));
    if (!s || typeof s !== "object" || Array.isArray(s) || s.done) return "";
    if (typeof s.started !== "number" || !Number.isFinite(s.started)) return "";
    s.runs = s.runs && typeof s.runs === "object" ? { ...s.runs } : undefined;
    return tooLong(tally(s, githubTries(dir, s.started)), now);
  } catch {
    return "";
  }
}
