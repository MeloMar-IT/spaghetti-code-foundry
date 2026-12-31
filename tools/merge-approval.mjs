#!/usr/bin/env node
// The facts of the change an outside gate is asked to approve (#1722). The decisions are in dist/merge-approval.js. Usage, in the checkout,
// on the tested commit that is about to be pushed (the merge commit, or the version commit of a release):
//   merge-approval.mjs facts <run-dir> <target-branch>
//   merge-approval.mjs base <run-dir>     prints the base the facts name (#2014: the push steps check that develop is still it)
// It writes <run-dir>/merge-approval-change.json: the commit (HEAD), the merge base with origin/<target>, the number of files and lines
// the change touches, and the security gate's accepted findings for this commit (rule, level, key only; never a path or code). The engine
// then asks the gate about exactly that commit. Exit 0: written. Exit 1: a problem (one line says which; nothing is approved).
// repo-access: none
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const env = process.env;
const [command, dirArg, targetArg] = process.argv.slice(2);
const say = (s) => process.stdout.write(`${s}\n`);
const stop = (why) => {
  say(`outside approval: ${why} — nothing is approved`);
  process.exit(1);
};
if (command === "base" && dirArg && !targetArg) {
  // Reads only the facts file: no git, no dist. Exit 1 when the facts are missing or the base is not a commit id.
  try {
    const base = JSON.parse(readFileSync(join(resolve(dirArg), "merge-approval-change.json"), "utf8")).base;
    if (typeof base !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) process.exit(1);
    say(base);
    process.exit(0);
  } catch {
    process.exit(1);
  }
}
if (command !== "facts" || !dirArg || !targetArg) {
  process.stderr.write("merge-approval: usage: merge-approval.mjs facts <run-dir> <target-branch> | base <run-dir>\n");
  process.exit(2);
}
if (!/^[\w./-]{1,100}$/.test(targetArg) || targetArg.startsWith("-")) stop("the target branch name is not valid");

const approval = await import(new URL("../dist/merge-approval.js", import.meta.url).href);
const gate = await import(new URL("../dist/merge-scan-gate.js", import.meta.url).href);
const runDir = resolve(dirArg);

// no hook of the checkout runs: agent-written code may have added one
const git = (...args) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    cwd: process.cwd(), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
  });

let head;
let base;
let stat;
try {
  head = git("rev-parse", "HEAD").trim();
  base = git("merge-base", "HEAD", `refs/remotes/origin/${targetArg}`).trim();
  // the plumbing command: the same numbers as `git diff --numstat`, and no external diff program or text filter of the checkout runs
  stat = git("diff-tree", "-r", "--numstat", "--no-renames", "--no-ext-diff", "--no-textconv", base, head);
} catch (e) {
  const detail = String(e?.stderr ?? e?.message ?? "").trim().split("\n")[0]?.slice(0, 200) ?? "";
  stop(`the change against origin/${targetArg} cannot be read${detail ? ` (${detail})` : ""}`);
}
if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) stop("the commit or its base is not a commit id");

const totals = approval.numstatTotals(stat);
const on = gate.gateCommands(env.FACTORY_VAR_MERGE_GATE_CMDS).commands.length > 0;
// a record that cannot be read stops the approval (securityGateFact): it never counts as "nothing accepted"
const evidence = on ? approval.gateEvidence(runDir) : { approvedHead: undefined, records: [] };
const fact = approval.securityGateFact({ on, approvedHead: evidence.approvedHead, head, acceptanceRecords: evidence.records });
if ("problem" in fact) stop(fact.problem);

const change = { commit: head, base, files: totals.files, added: totals.added, removed: totals.removed, gates: fact.gates };
const checked = (await import(new URL("../dist/plugins/outside-gates.js", import.meta.url).href)).parseOutsideChange(change);
if (!checked) stop("the facts of the change are not valid");

mkdirSync(runDir, { recursive: true });
const to = join(runDir, approval.CHANGE_FILE);
const tmp = `${to}.${process.pid}.tmp`;
try {
  writeFileSync(tmp, approval.changeFactsContent(checked), { mode: 0o600 });
  renameSync(tmp, to);
} catch {
  if (existsSync(tmp)) rmSync(tmp, { force: true });
  stop("the facts could not be written");
}
say(`outside approval: asking about commit ${head} (${totals.files} files, +${totals.added} -${totals.removed}; security gate ${on ? "on" : "off"})`);
