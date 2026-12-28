#!/usr/bin/env node
// Stories that wait for their merge turn are merged onto one develop and tested together (merge_batch_size).
// The run that holds the turn leads: it stacks the waiting stories on its own merge, test_develop runs the full tests
// on the result, and push_develop pushes exactly that commit. A failing batch is halved until the story that breaks it
// is found. Nothing here marks code as tested: only test_develop does, so whatever goes wrong here, develop never gets
// a commit that did not pass the full tests.
//
//   develop-batch.mjs offer <run-dir>     merge_develop, before the run waits:"this story may be tested with the one ahead"
//   develop-batch.mjs withdraw <run-dir>  merge_develop, as soon as it has the turn
//   develop-batch.mjs landed <run-dir>    exit 0: this story is in develop already, tested in a batch (workspace moved there)
//   develop-batch.mjs plan <run-dir>      after the own merge: stack the waiting stories on it (<run-dir>/batch.json)
//                                         exit 3: develop could not be set back to the own merge, or the batch record could not be removed
//                                         (merge_develop stops)
//   develop-batch.mjs next <run-dir>      exit 0: a commit to test is checked out; exit 1: nothing (more) to test
//   develop-batch.mjs result <run-dir> pass|fail|unfinished
//   develop-batch.mjs ran <run-dir>       before each full test run on this computer: counts it. Exit 6: the search is over a limit, the run does not start;
//                                         exit 1: it could not be recorded, the run does not start
//   develop-batch.mjs drop <run-dir>     back to the own merge alone; this run does not lead or join a batch again
//   develop-batch.mjs ready <run-dir> <commit>   before the push: exit 3 when a story of the batch no longer waits
//   develop-batch.mjs rebuild <run-dir>   sign_rebuild: a signed batch loses its story and is merged again, signed (only while signing is on)
//   develop-batch.mjs signed-due <run-dir>   before the push: exit 3 while a signed rebuild is due (marker sign-rebuild or `rebuild` in batch.json)
// `next` exits 4 (a signed rebuild is recorded, marker written) or 5 (recorded, marker not written) instead of merging in a signed batch.
// Limits: the search stops before a new test run when the batch is older than FACTORY_BATCH_DEADLINE_SEC (4 h), when it has gone on
// for FACTORY_BATCH_RED_LIMIT_SEC (30 min) after the first red result, or after 12 test runs. Every full run counts, on GitHub (each
// try, also the second) or here (also a second run); the trusted helper checks the same limits before each GitHub try. A commit that already has an answer
// (a result of the search, or GitHub's answer in <run-dir>/github-answers) is always used. When the own merge fails alone,
// <run-dir>/batch-alone-red holds that commit: test_develop fails at once and does not test it in full again.
// Only offer and plan reach the remote (merge_develop has repo_access); test_develop calls next, result and drop without it.
// Env: FACTORY_RUN_ID, FACTORY_TOOLS, FACTORY_VAR_*, FACTORY_LOCK_DIR (shared between runs: the offers live there).
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { answerFor } from "./github-ci.mjs";
import { counts, countResult, githubTries, held, MAX_TESTS, ranHere, redLimit, tally, tooLong } from "./batch-limits.mjs";

const env = process.env;
const [cmd, runDir, arg] = process.argv.slice(2);
const runId = env.FACTORY_RUN_ID ?? "";
const dev = env.FACTORY_VAR_DEVELOP_BRANCH || "develop";
const prefix = env.FACTORY_VAR_FEATURE_PREFIX || "feature/";
const repo = (env.FACTORY_VAR_GITHUB_REPO || "local").replace(/[^\w.-]+/g, "_");
const tools = env.FACTORY_TOOLS || dirname(fileURLToPath(import.meta.url));

// The lock folder of tools/area-lock (the same rules).
const oldHome = join(homedir(), ".claude-factory"), newHome = join(homedir(), ".spaghetti-code-foundry");
const home = env.SCF_HOME || env.FACTORY_HOME || (existsSync(newHome) || !existsSync(oldHome) ? newHome : oldHome);
const shared = join(env.SCF_LOCK_DIR || env.FACTORY_LOCK_DIR || join(home, "locks"), repo, ".batch");
const safeId = (id) => String(id).replace(/[^\w.-]/g, "_");
const file = (kind, id) => join(shared, kind, `${safeId(id)}.json`);
const own = (name) => join(runDir, name);

const read = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};
const text = (path) => {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
};
function write(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, typeof value === "string" ? value : JSON.stringify(value));
  renameSync(tmp, path);
}
const remove = (path) => rmSync(path, { force: true });

const run = (args) => spawnSync("git", args, { encoding: "utf8" });
const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const ancestor = (a, b) => run(["merge-base", "--is-ancestor", a, b]).status === 0;
const SHA = /^[0-9a-f]{40}$/;
const short = (sha) => sha.slice(0, 7);
const label = (item) => (item.issue ? `#${item.issue}` : item.branch);
// How long `offer` waits for the remote: merge_develop must get an answer long before its own time limit.
const remoteLimit = () => {
  const sec = Number(env.FACTORY_BATCH_REMOTE_TIMEOUT_SEC);
  return (sec > 0 ? sec : 120) * 1000;
};

// The limits and the counts live in batch-limits.mjs (the trusted helper reads them too); they are re-exported here.
export { counts, held, MAX_TESTS, redLimit, tooLong };

const size = () => {
  const n = Number(env.FACTORY_VAR_MERGE_BATCH_SIZE || 1);
  return Number.isInteger(n) && n > 1 ? Math.min(n, 20) : 1;
};

/**
 * Why this story is never tested together with others, or "" when it may be.
 * With `strict`, an approval that could not be checked (not exit 0 or 1) is an error, not a reason.
 */
function whyNot(strict = false) {
  if (size() < 2) return "merge_batch_size is below 2";
  if (env.FACTORY_REQUIRE_SIGNED === "yes") return "signed commits are required, so each story is checked and merged on its own";
  if ((env.FACTORY_VAR_GITHUB_REPO || "").startsWith("local:")) return "a local project is merged one story at a time";
  if (env.FACTORY_VAR_REUSE_TEST_RESULTS === "no") return "reuse_test_results is off";
  // The outside gate says yes to one story's own merge commit (#1722): a commit with other stories in it is never offered or made.
  if ((env.FACTORY_VAR_MERGE_APPROVAL_GATE || "").trim()) return "an outside approval is needed for each merge (merge_approval_gate)";
  if (existsSync(own("hotfix"))) return "a hotfix is never batched";
  if (existsSync(own("batch-never"))) return "this story had merge conflicts or already left a batch";
  if (existsSync(own("baseline-red.json"))) return "the tests were red before this change";
  if (existsSync(own("static-due"))) return "the merge was repaired and is checked on its own";
  // The reliability approval must cover the code as it is: a repair after it is checked on this story's own turn.
  const approval = spawnSync("node", [join(tools, "risky-approval.mjs"), "check", runDir, "events"], { stdio: "ignore" }).status;
  if (strict && approval !== 0 && approval !== 1) throw new Error("the reliability approval could not be checked");
  return approval === 0 ? "" : "the reliability approval is not current";
}

/** A batch the tests failed with this story at exactly this code: it is tested on its own from then on. */
function failedBefore(id, tip) {
  const bad = read(file("bad", id));
  return bad && bad.tip === tip ? bad : undefined;
}

/** The feature-branch marker of this run: "" when there is none; throws when it cannot be read. */
function markerBranch() {
  try {
    return readFileSync(own("feature-branch"), "utf8").trim();
  } catch (e) {
    if (e?.code === "ENOENT") return "";
    throw new Error("the feature-branch record cannot be read");
  }
}

function featureBranch() {
  let f = git("rev-parse", "--abbrev-ref", "HEAD");
  if (f === dev || f === "HEAD") f = markerBranch();
  if (!f.startsWith(prefix)) return "";
  const { status } = run(["check-ref-format", "--branch", f]);
  if (status === null) throw new Error("git check-ref-format did not run");
  return status === 0 ? f : "";
}

/** True when the working tree has uncommitted work. Throws when git cannot tell. */
function dirty() {
  const r = run(["status", "--porcelain"]);
  if (r.status !== 0) throw new Error("git status failed");
  return r.stdout.trim() !== "";
}

/** The offer for the story as it is now, or undefined when it is not eligible. Throws when that cannot be told. */
function freshOffer(before) {
  if (whyNot(true)) return undefined;
  const branch = featureBranch();
  if (!branch) return undefined;
  if (dirty()) return undefined; // uncommitted work is committed on this story's own turn
  const tip = git("rev-parse", `refs/heads/${branch}`);
  const remote = execFileSync("git", ["ls-remote", "origin", `refs/heads/${branch}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: remoteLimit(), killSignal: "SIGKILL" });
  if (remote.split(/\s/)[0] !== tip) return undefined;
  if (failedBefore(runId, tip)) return undefined;
  const title = spawnSync("node", [join(tools, "story"), "title"], { encoding: "utf8" }).stdout?.trim() ?? "";
  const issue = /^[1-9]\d{0,9}$/.test(env.FACTORY_VAR_ISSUE ?? "") ? env.FACTORY_VAR_ISSUE : "";
  // The same work offered again (merge_develop sent the run back to its wait) keeps its place: `at` orders the candidates.
  const at = before?.branch === branch && before.tip === tip && typeof before.at === "string" ? before.at : new Date().toISOString();
  return { runId, issue, title: title.slice(0, 300), branch, tip, dev, testCmd: env.FACTORY_VAR_TEST_CMD ?? "", at };
}

/** True only when the saved offer is known not to stand for the current work. A check git cannot answer proves nothing. */
function outdated(o) {
  try {
    if (featureBranch() !== o.branch) return true;
    const head = run(["rev-parse", "-q", "--verify", `refs/heads/${o.branch}`]);
    if (head.status === 1 || (head.status === 0 && head.stdout.trim() !== o.tip)) return true;
    return Boolean(failedBefore(runId, o.tip)) || dirty();
  } catch {
    return false;
  }
}

/** Saves or renews this run's offer. The saved one stays until the new one is renamed over it, or it is known to be wrong. */
function offer() {
  const path = file("offer", runId);
  const before = read(path);
  try {
    const fresh = freshOffer(before);
    if (fresh) write(path, fresh);
    else remove(path);
    return 0;
  } catch (e) {
    const why = String(e?.message ?? e).split("\n")[0];    let kept = "there is no saved offer";
    if (before && outdated(before)) {
      remove(path);
      kept = "the saved offer is withdrawn: it is for other work";
    } else if (before) kept = "the saved offer stays";
    console.log(`batch: the offer could not be renewed (${why}) — ${kept}`);
    return 1;
  }
}

/** Says in this run's report and status that a batch failed with this story, so it was merged on its own. */
function noteLeft(batch) {
  write(own("batch-note"), `_It was in batch \`${safeId(batch)}\`, where the tests failed with it, so it was tested and merged on its own._\n`);
  write(own("batch-left"), safeId(batch));
}

/** The runs that wait for the develop turn right now. */
function waiting() {
  const out = spawnSync("node", [join(tools, "area-lock"), "waiting", runId, "@develop"], { encoding: "utf8" });
  return new Set((out.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean));
}

/** The offers of stories that wait for the turn and may be tested with this one, oldest first. */
function candidates() {
  let names;
  try {
    names = readdirSync(join(shared, "offer"));
  } catch {
    return [];
  }
  const waits = waiting();
  return names
    .filter((n) => n.endsWith(".json"))
    .map((n) => read(join(shared, "offer", n)))
    .filter((o) => o && typeof o.runId === "string" && o.runId !== runId && waits.has(o.runId) && safeId(o.runId) === o.runId
      && o.dev === dev && o.testCmd === (env.FACTORY_VAR_TEST_CMD ?? "") && SHA.test(o.tip) && typeof o.branch === "string" && o.branch.startsWith(prefix)
      && run(["check-ref-format", "--branch", o.branch]).status === 0 && !failedBefore(o.runId, o.tip))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

/** Merges one story onto `onto` and returns the new commit, or undefined when it conflicts. Leaves develop there. */
function mergeOn(onto, item) {
  git("checkout", "-q", "-f", "-B", dev, onto);
  const title = String(item.title ?? "").replace(/\s+/g, " ");
  const m = run(["merge", "--no-ff", "--no-edit", "-m", `Merge #${item.issue}: ${title} (${item.branch})`, item.tip]);
  if (m.status === 0) return git("rev-parse", "HEAD");
  run(["merge", "--abort"]);
  git("checkout", "-q", "-f", "-B", dev, onto);
  return undefined;
}

function plan() {
  const no = whyNot();
  if (no) {
    if (size() > 1) console.log(`batch: off for this merge — ${no}`);
    return 0;
  }
  const first = git("rev-parse", "HEAD"); // the own merge
  const branch = text(own("feature-branch"));
  const tip = git("rev-parse", `refs/heads/${branch}`);
  const bad = failedBefore(runId, tip);
  if (bad) {
    noteLeft(bad.batch);
    console.log(`batch: off for this merge — the tests failed with this story in batch ${safeId(bad.batch)}`);
    return 0;
  }
  const items = [{ runId, issue: env.FACTORY_VAR_ISSUE ?? "", branch, tip, commit: first }];
  let head = first;
  try {
    for (const o of candidates()) {
      if (items.length >= size()) break;
      const item = { runId: o.runId, issue: /^[1-9]\d{0,9}$/.test(o.issue) ? o.issue : "", title: o.title, branch: o.branch, tip: o.tip };
      const fetched = run(["fetch", "-q", "origin", `refs/heads/${o.branch}`]).status === 0 && run(["rev-parse", "FETCH_HEAD"]).stdout.trim() === o.tip;
      if (!fetched) {
        console.log(`batch: ${label(item)} is left out — its branch could not be fetched as it was offered`);
        continue;
      }
      if (ancestor(o.tip, head)) continue; // already in develop
      const commit = mergeOn(head, item);
      if (!commit) {
        console.log(`batch: ${label(item)} is left out — it has merge conflicts; it resolves them on its own turn`);
        continue;
      }
      items.push({ ...item, commit });
      head = commit;
    }
    if (items.length < 2) {
      restoreDevelop(first);
      return 0;
    }
    remove(own("batch-alone-red"));
    write(own("batch.json"), { id: runId, items, lo: 0, results: {}, started: Date.now(), runs: { github: 0, here: 0, reused: 0 }, ledgerBase: 0, ledgerTries: 0, tests: 0, ...(env.FACTORY_SIGNING === "on" ? { signed: true } : {}) });
  } catch (e) {
    // Anything that failed since the own merge: develop goes back to it, and no half-written batch record stays (#1910).
    const why = String(e?.message ?? e).split("\n")[0];
    try {
      try { rmSync(`${own("batch.json")}.${process.pid}.tmp`, { force: true, recursive: true }); } catch { /* the record itself is checked below */ }
      rmSync(own("batch.json"), { force: true, recursive: true });
      restoreDevelop(first);
      if (existsSync(own("batch.json"))) throw new Error("the batch record is still there");
    } catch (r) {
      console.log(`batch: could not be made (${why}), and develop could not be set back to this story's own merge (${String(r?.message ?? r).split("\n")[0]})`);
      return 3;
    }
    console.log(`batch: could not be made (${why}) — this story is tested on its own`);
    return 0;
  }
  if (items.length >= 2) console.log(`batch ${runId}: ${items.map(label).join(", ")} are tested together (one full test run)`);
  return 0;
}

/** Puts develop back on the own merge and checks that it is there. Throws when it is not. `g` runs git (a test gives a fake). */
export function restoreDevelop(first, g = git) {
  g("checkout", "-q", "-f", "-B", dev, first);
  const at = g("rev-parse", "HEAD");
  if (at !== first) throw new Error(`${dev} is on ${short(at)}, not on this story's own merge ${short(first)}`);
}

/** The saved batch with its current counts: GitHub tries come from the ledger the helper writes (see batch-limits.mjs). */
const state = () => {
  const s = read(own("batch.json"));
  if (s && typeof s === "object" && !Array.isArray(s)) tally(s, githubTries(runDir, s.started));
  return s;
};
const save = (s) => write(own("batch.json"), s);
const tree = (commit) => git("rev-parse", `${commit}^{tree}`);

/** Ends the batch: develop back on the own merge. */
function drop(why) {
  remove(own("sign-rebuild")); // first: a marker never outlives the batch it belongs to
  const s = state();
  if (!s) return;
  const first = s.items[0].commit;
  git("checkout", "-q", "-f", "-B", dev, first);
  remove(own("batch.json"));
  write(own("batch-never"), "");
  if (why) console.log(`batch ${s.id}: ${why} — this story is tested on its own`);
  console.log(`${held(s)} so far`);
}

/** The story that breaks the batch: it is not batched again with this code. */
function markBad(s, item) {
  write(file("bad", item.runId), { batch: s.id, tip: item.tip });
  remove(file("offer", item.runId));
}

/** Takes story number `at` out and stacks the later ones again on the stories before it. */
function eject(s, at) {
  const [culprit] = s.items.splice(at, 1);
  markBad(s, culprit);
  console.log(`batch ${s.id}: the tests fail with ${label(culprit)} — it is left out and handled on its own turn`);
  restack(s, at, culprit);
}

/** Merges the stories from number `at` on again, one after the other; one that now conflicts is left out. */
function restack(s, at, culprit) {
  let head = s.items[at - 1].commit;
  for (let i = at; i < s.items.length; ) {
    const commit = mergeOn(head, s.items[i]);
    if (commit) {
      s.items[i].commit = commit;
      head = commit;
      i++;
    } else {
      console.log(`batch ${s.id}: ${label(s.items[i])} is left out — it conflicts without ${label(culprit)}`);
      s.items.splice(i, 1);
    }
  }
}

/**
 * The story that breaks the batch leaves it: the others are stacked again and the search goes on from there.
 * Returns false when no other story is left (the batch is dropped).
 */
function leave(s) {
  eject(s, s.hi - 1);
  delete s.rebuild;
  if (s.items.length < 2) {
    save(s);
    drop("no other story is left in the batch");
    return false;
  }
  s.lo = s.hi - 1;
  delete s.hi;
  save(s);
  return true;
}

/**
 * A signed batch is never merged again by `next` (test_develop must not hold the key): the work is recorded in batch.json
 * (`rebuild`, the source of truth), then a marker is written. Exit 4: sign_rebuild is next. Exit 5: recorded, marker not written.
 */
function markRebuild(s) {
  const marker = own("sign-rebuild");
  try {
    write(marker, s.id);
  } catch (e) {
    try {
      remove(`${marker}.${process.pid}.tmp`);
    } catch {
      // the temporary file is left; it does no harm
    }
    console.log(`batch: the signed rebuild is recorded, but its marker could not be written (${String(e?.message ?? e).split("\n")[0]})`);
    return 5;
  }
  console.log(`batch ${s.id}: a story leaves the batch; the batch is made again, signed, before it is tested`);
  return 4;
}

/** Makes the merges of a signed batch again (sign_rebuild). Exit 1: signing is not on, nothing was changed. Exit 2: it could not be made. */
function rebuild() {
  const marker = own("sign-rebuild");
  const s = state();
  if (!s) {
    if (existsSync(own("batch.json"))) {
      console.log("batch: the batch record cannot be read, so it is not made again — nothing was changed");
      return 1;
    }
    remove(marker);
    return 0;
  }
  if ((s.signed || s.rebuild !== undefined) && env.FACTORY_SIGNING !== "on") {
    console.log(`batch ${s.id}: this signed batch is made again only while signing is on — turn signing on for this repository and resume; nothing was changed`);
    return 1;
  }
  if (s.rebuild === undefined) {
    remove(marker);
    return 0;
  }
  try {
    remove(marker);
    leave(s);
  } catch (e) {
    console.log(`batch ${s.id}: ${String(e?.message ?? e).split("\n")[0]}`);
    return 2;
  }
  return 0;
}

/** Exit 3 while a signed rebuild is due: the marker exists, or batch.json says so, or batch.json cannot be read. */
function signedDue() {
  if (existsSync(own("sign-rebuild"))) {
    console.log("batch: a signed rebuild is due (marker)");
    return 3;
  }
  if (existsSync(own("batch.json"))) {
    const s = state();
    if (!s) {
      console.log("batch: the batch record cannot be read, so a signed rebuild may be due");
      return 3;
    }
    if (s.rebuild !== undefined) {
      console.log("batch: a signed rebuild is due");
      return 3;
    }
  }
  return 0;
}

/** Takes the next step of the search that needs no test run, until one does (0) or none is left (1). */
function next() {
  for (;;) {
    const s = state();
    if (!s || s.done) return 1;
    if (s.rebuild !== undefined) return markRebuild(s);
    // `hi`: the shortest stack of stories known to fail; `lo`: the longest known to pass (0 is develop itself).
    if (s.hi !== undefined && s.hi - s.lo <= 1) {
      if (s.hi <= 1) {
        markBad(s, s.items[0]);
        noteLeft(s.id);
        // The own merge failed alone: test_develop fails at once and does not test it in full again (also after an interruption).
        write(own("batch-alone-red"), s.items[0].commit);
        drop("the tests fail with this story alone on develop");
        return 1;
      }
      if (s.signed) {
        s.rebuild = s.hi - 1;
        save(s);
        return markRebuild(s);
      }
      if (!leave(s)) return 1;
      continue;
    }
    const n = s.items.length;
    const k = s.hi === undefined ? n : Math.floor((s.lo + s.hi) / 2);
    const commit = s.items[k - 1].commit;
    const known = s.results[tree(commit)];
    // The limits are checked before a new test run starts, never before the use of an answer that is already there
    // (a result of the search, or an answer of GitHub for this commit). A pending commit does not skip them: when GitHub
    // had no answer in time, the run here starts only inside the limits.
    if (!known && !answerFor(runDir, commit)) {
      const why = tooLong(s);
      if (why) {
        // The helper may have skipped this commit because of the limit: the marker would send the own merge to a local run,
        // but the own merge goes to GitHub like any commit (the batch is gone, so the helper asks normally).
        remove(own("batch-github-asked"));
        drop(why);
        return 1;
      }
    }
    s.probe = k;
    git("checkout", "-q", "-f", "-B", dev, commit);
    if (!known) {
      delete s.ran; // a run that `ran` counted before is over
      save(s);
      console.log(`batch ${s.id}: testing ${s.items.slice(0, k).map(label).join(", ")} together`);
      return 0;
    }
    apply(s, known);
    save(s);
    if (s.done) console.log(`batch ${s.id}: ${s.items.map(label).join(", ")} pass together\n${held(s)}`);
  }
}

function apply(s, outcome) {
  if (outcome === "fail") s.hi = s.probe;
  else if (s.probe === s.items.length) s.done = true;
  else s.lo = s.probe;
}

function result(outcome) {
  const s = state();
  if (!s) return;
  if (outcome !== "pass" && outcome !== "fail") {
    save(countResult(s, "here"));
    drop("the tests of the batch did not finish");
    return;
  }
  // Where the run happened: last-tests.txt says "(on GitHub)" or "(already tested)"; anything else ran on this computer.
  // A GitHub try was counted when the helper sent it, a run here when `ran` was called before it (see batch-limits.mjs).
  const last = text(own("last-tests.txt"));
  const where = /\(on GitHub\)/.test(last) ? "github" : /\(already tested\)/.test(last) ? "reused" : "here";
  countResult(s, where);
  if (outcome === "fail" && !s.redAt) s.redAt = Date.now();
  s.results[tree(s.items[s.probe - 1].commit)] = outcome;
  apply(s, outcome);
  save(s);
  if (s.done) console.log(`batch ${s.id}: ${s.items.map(label).join(", ")} pass together\n${held(s)}`);
}

/**
 * A full test run starts on this computer: counted before it runs, so a run that is cut off still counts. The limits are checked
 * again here, so a retry of the run is not started once the search is over a limit: exit 6 (nothing is counted, nothing runs).
 * Exit 1 when it cannot be recorded.
 */
function ran() {
  try {
    const s = state();
    if (!s || typeof s !== "object" || s.done) return 0;
    const why = tooLong(s);
    if (why) {
      console.log(`batch ${s.id}: ${why} — no test run is started`);
      return 6;
    }
    save(ranHere(s));
    return 0;
  } catch (e) {
    console.log(`batch: this test run could not be counted (${String(e?.message ?? e).split("\n")[0]})`);
    return 1;
  }
}

/** Before the push: every story of the batch still waits for it. Then each is told where its work is. */
function ready(tested) {
  const s = state();
  if (!s) return 0;
  const members = s.items.slice(1);
  const waits = waiting();
  const gone = members.find((m) => !waits.has(m.runId) || read(file("offer", m.runId))?.tip !== m.tip);
  if (gone || !s.done || s.items.at(-1).commit !== tested) {
    drop(gone ? `${label(gone)} no longer waits for the merge` : "the batch is not the tested commit");
    return 3;
  }
  const stories = s.items.map((i) => i.issue).filter(Boolean).map((i) => `#${i}`).join(",");
  // Written before the push: a story believes it only when this commit really is in develop (see landed).
  for (const m of members) write(file("landed", m.runId), { batch: s.id, commit: tested, merge: m.commit, tip: m.tip, stories });
  write(own("batch-own-merge"), s.items[0].commit);
  write(own("batch-note"), note(s.id, tested, stories));
  console.log(held(s)); // the merge turn ends with the push: this is the whole time develop was held by the search
  console.log(`BATCH: ${s.id} passed ${tested} stories ${stories}`);
  return 0;
}

const note = (id, commit, stories) => `_Tested in batch \`${safeId(id)}\` (${stories.split(",").join(", ")}): the full tests passed on commit \`${short(commit)}\`._\n`;

function landed() {
  const r = read(file("landed", runId));
  if (!r || !SHA.test(r.commit) || !SHA.test(r.merge)) return 1;
  const branch = text(own("feature-branch"));
  const tip = branch && run(["rev-parse", "-q", "--verify", `refs/heads/${branch}`]).stdout.trim();
  if (!tip || tip !== r.tip) return 1;
  if (!ancestor(tip, r.commit) || !ancestor(r.commit, `origin/${dev}`)) return 1;
  git("checkout", "-q", "-f", "-B", dev, r.commit);
  write(own("develop-before"), git("rev-parse", `${r.merge}^1`));
  write(own("batch-own-merge"), r.merge);
  write(own("batch-landed"), `${r.commit} ${safeId(r.batch)} ${/^#\d+(,#\d+)*$/.test(r.stories) ? r.stories : ""}\n`);
  write(own("batch-note"), note(r.batch, r.commit, String(r.stories)));
  write(own("last-tests.txt"), `result: PASSED — tested together in batch ${safeId(r.batch)} on commit ${short(r.commit)}\n`);
  remove(file("landed", runId));
  console.log(`this story is already in ${dev}: tested in batch ${safeId(r.batch)}, commit ${short(r.commit)}`);
  return 0;
}

// Only the command line runs the commands: a test imports the functions above with fake state and time.
const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (!cmd || !runDir || !runId) {
    console.error("usage: develop-batch.mjs <command> <run-dir> [value] (FACTORY_RUN_ID must be set)");
    process.exit(2);
  }
  let code = 0;
  if (cmd === "offer") code = offer();
  else if (cmd === "withdraw") remove(file("offer", runId));
  else if (cmd === "plan") code = plan();
  else if (cmd === "next") code = next();
  else if (cmd === "ran") code = ran();
  else if (cmd === "result") result(arg);
  else if (cmd === "drop") drop(arg);
  else if (cmd === "ready") code = ready(arg);
  else if (cmd === "landed") code = landed();
  else if (cmd === "rebuild") code = rebuild();
  else if (cmd === "signed-due") code = signedDue();
  else {
    console.error(`develop-batch: unknown command ${cmd}`);
    code = 2;
  }
  process.exit(code);
}
