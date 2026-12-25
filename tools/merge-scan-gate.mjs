#!/usr/bin/env node
// The security gate before a story is merged (#1720). The decisions are in dist/merge-scan-gate.js, the SARIF reader in dist/sarif.js,
// the scanner runner in dist/fast-scan.js. Usage, in the checkout, on the feature branch:
//   merge-scan-gate.mjs <run-dir> <target-branch> [<seconds left of the step>]
// The commands come only from $FACTORY_VAR_MERGE_GATE_CMDS (one per line), the level from $FACTORY_VAR_MERGE_GATE_LEVEL. Each command runs
// on the base (the merge base of HEAD and origin/<target>) and on HEAD, each in its own clean worktree under <run-dir>/merge-gate, and
// writes SARIF 2.1.0 to $FACTORY_SARIF_FILE or to its output. Exit status 0 or 1 of a scanner is accepted (many exit 1 when they find
// something), any other status or a signal is not. A finding of HEAD that is not on the base, at or above the level, blocks.
// Fails closed: no usable result of a scanner, on either commit, blocks. The scanned HEAD is written to <run-dir>/merge-gate/approved.
// Exit 0: passed or off. Exit 1: blocked. Exit 2: this tool failed (the step blocks too).
// repo-access: none
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const env = process.env;
const [dirArg, targetArg, budgetArg] = process.argv.slice(2);
const startedAt = Date.now();
const say = (s) => process.stdout.write(`${s}\n`);
if (!dirArg || !targetArg) {
  process.stderr.write("merge-scan-gate: usage: merge-scan-gate.mjs <run-dir> <target-branch> [<seconds left>]\n");
  process.exit(2);
}
const fast = await import(new URL("../dist/fast-scan.js", import.meta.url).href);
const sarif = await import(new URL("../dist/sarif.js", import.meta.url).href);
const sonar = await import(new URL("../dist/sonar-scan.js", import.meta.url).href);
const gate = await import(new URL("../dist/merge-scan-gate.js", import.meta.url).href);
// every pass starts with no list of blocking findings: a block of another kind (a scanner problem) leaves none to accept
rmSync(join(resolve(dirArg), gate.GATE_DIR, gate.BLOCKING_FILE), { force: true });
const line = (s, max = 300) => sonar.safeText(fast.hideTokens(String(s)), undefined, max);
const blocked = (reason, code = 1) => {
  say(reason);
  say("MERGE_GATE: blocked");
  process.exit(code);
};

const LINE_FILE_MAX = 4 * 1024 * 1024;
const IDENTITY_MAX = sarif.SARIF_LIMITS.maxText * 4;
const here = process.cwd();
// no hook of the checkout runs: agent-written code may have added one
const git = (...args) => {
  try {
    return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
      cwd: here, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    throw new Error(`git ${args[0]} failed: ${String(e?.stderr ?? e?.message ?? "").trim().split("\n")[0]}`, { cause: e });
  }
};

/** The text of one line of a file inside the worktree: "" unless it is a regular, small file whose real path is inside the root. */
const lineOf = (root, path, lineNo) => {
  if (path === "" || !(lineNo >= 1)) return "";
  try {
    const full = join(root, path);
    const st = lstatSync(full);
    if (!st.isFile() || st.size > LINE_FILE_MAX) return "";
    if (!realpathSync(full).startsWith(`${realpathSync(root)}/`)) return "";
    return readFileSync(full, "utf8").split(/\r?\n/)[lineNo - 1] ?? "";
  } catch {
    return "";
  }
};

try {
  const { commands, tooMany } = gate.gateCommands(env.FACTORY_VAR_MERGE_GATE_CMDS);
  if (commands.length === 0) {
    say("security gate: off — no scanners are set (merge_gate_cmds)");
    say("MERGE_GATE: off");
    process.exit(0);
  }
  if (tooMany) blocked(`security gate: merge_gate_cmds has ${commands.length} scanners; at most ${fast.SCAN_COMMANDS_MAX} are run — the merge is blocked`);
  const level = gate.gateLevel(env.FACTORY_VAR_MERGE_GATE_LEVEL);
  if (level === undefined) blocked(`security gate: merge_gate_level "${line(env.FACTORY_VAR_MERGE_GATE_LEVEL ?? "", 40)}" is not error, warning or note — the merge is blocked`);
  if (!/^[\w./-]{1,100}$/.test(targetArg) || targetArg.startsWith("-")) blocked("security gate: the target branch name is not valid — the merge is blocked");

  let head;
  let base;
  try {
    head = git("rev-parse", "HEAD").trim();
    base = git("merge-base", "HEAD", `refs/remotes/origin/${targetArg}`).trim();
  } catch {
    base = "";
  }
  if (!/^[0-9a-f]{40,64}$/.test(head ?? "") || !/^[0-9a-f]{40,64}$/.test(base)) {
    blocked(`security gate: the base commit cannot be found (origin/${line(targetArg, 100)} is not known here, or has no commit in common with HEAD) — the merge is blocked`);
  }

  // the security report of a release (#1725) reads from the log which commit this pass judged
  say(`security gate: scanned head ${head} (base ${base})`);

  const dir = join(resolve(dirArg), gate.GATE_DIR);
  const approved = join(dir, "approved");
  const blockingPath = join(dir, gate.BLOCKING_FILE);
  // The acceptances of a person (#1721) are written by the server only. A file that cannot be read means that none counts.
  const readAccepted = () => {
    // In a run container the step's environment names the server's read-only copy: then that path is the only one used, because the
    // run folder of a container (files) can be written by every step. Without the variable (a run on this computer) it is the
    // server's own file in the run folder, which the agent sandbox cannot write. An empty value is a path that is not there: none counts.
    const path = env.FACTORY_SECURITY_ACCEPTED_FILE !== undefined ? env.FACTORY_SECURITY_ACCEPTED_FILE : join(resolve(dirArg), gate.ACCEPTED_PATH);
    let st;
    try {
      st = lstatSync(path);
    } catch (e) {
      if (e?.code === "ENOENT") return [];
    }
    let list;
    try {
      if (st?.isFile() && st.size <= gate.GATE_FILE_MAX) list = gate.parseAcceptedFile(readFileSync(path, "utf8"));
    } catch {
      list = undefined;
    }
    if (list === undefined) say("security gate: the accepted findings of this run cannot be read; none counts");
    return list ?? [];
  };
  const writeFileAtomic = (path, text) => {
    const tmp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, path);
    } finally {
      rmSync(tmp, { force: true });
    }
  };
  const trees = [join(dir, "head"), join(dir, "base")];
  const removeTrees = () => {
    for (const t of trees) {
      try {
        execFileSync("git", ["-c", "core.hooksPath=/dev/null", "worktree", "remove", "--force", t], { cwd: here, stdio: "ignore" });
      } catch {
        // not a worktree (any more)
      }
      rmSync(t, { recursive: true, force: true });
    }
    try {
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", "worktree", "prune"], { cwd: here, stdio: "ignore" });
    } catch {
      // nothing to prune, or git is gone
    }
  };
  const writeApproved = () => {
    const tmp = `${approved}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, `${head}\n`, { mode: 0o600 });
      renameSync(tmp, approved);
    } finally {
      rmSync(tmp, { force: true });
    }
  };
  // a commit approved earlier is not approved now: the file is made again only when this pass is clean
  mkdirSync(dir, { recursive: true });
  rmSync(approved, { force: true });
  if (base === head) {
    say("security gate: passed — the change adds no commit");
    writeApproved();
    say("MERGE_GATE: passed");
    process.exit(0);
  }

  removeTrees();
  // A stop during a scan: runScanner's own SIGTERM/SIGINT handler kills the scanner's process group, then exits; this exit handler
  // then removes the worktrees, after the scanner is gone. No handler of this tool may exit first (it would skip that kill).
  // A stop between two scans, or a kill -9, leaves the worktrees: the next start removes them.
  process.on("exit", removeTrees);

  const totalMs = fast.scanTotalMs(env.FACTORY_SCAN_TOTAL_MS, budgetArg);
  const perMs = fast.scanTimeoutMs(env.FACTORY_SCAN_TIMEOUT_MS);
  const sides = { head: { problems: [], findings: [] }, base: { problems: [], findings: [] } };
  for (const [side, sha] of [["head", head], ["base", base]]) {
    const out = sides[side];
    const wt = join(dir, side);
    git("worktree", "add", "--detach", wt, sha);
    const roots = [...new Set([wt, realpathSync(wt)])];
    for (const [i, cmd] of commands.entries()) {
      const where = `security gate: scanner ${i + 1} on the ${side} commit ${sha.slice(0, 7)}`;
      const remaining = totalMs - (Date.now() - startedAt);
      if (remaining <= 0) {
        out.problems.push(`${where}: skipped — no time left for the scan`);
        continue;
      }
      const file = join(dir, `${side}-${i}.sarif`);
      rmSync(file, { force: true });
      say(`security gate: $ ${line(cmd, 200)} (${side})`);
      const r = await fast.runScanner(cmd, {
        cwd: wt, env: { ...env, FACTORY_SARIF_FILE: file }, timeoutMs: fast.scannerDeadlineMs(perMs, remaining), maxBytes: fast.SCAN_OUTPUT_MAX,
      });
      let read = { ok: false, error: r.stopped === "timeout" ? "the deadline passed" : r.stopped === "overflow" ? "too much output" : "no output" };
      if (!r.stopped) {
        let text = r.stdout;
        try {
          const st = lstatSync(file);
          if (st.isFile() && st.size > 0) text = st.size > fast.SCAN_OUTPUT_MAX ? "" : readFileSync(file, "utf8");
        } catch {
          // no file: the output is the SARIF
        }
        read = sarif.readSarif(text);
      }
      rmSync(file, { force: true });
      if (!read.ok) {
        out.problems.push(`${where}: no SARIF could be read (${read.error}, exit ${r.stopped ?? r.status ?? "none"})`);
        for (const l of fast.scanStderrLines(r.stderr, 5)) out.problems.push(`${where}:   ${l}`);
        continue;
      }
      if (r.status !== 0 && r.status !== 1) {
        out.problems.push(`${where}: the scanner ended abnormally (${r.status === null ? "signal" : `exit ${r.status}`}); its result is not used`);
        continue;
      }
      if (read.incomplete) {
        out.problems.push(`${where}: the SARIF says the scan is not complete (a run failed, results or runs are missing, or a limit was reached)`);
        continue;
      }
      if (read.malformed === true) {
        out.problems.push(`${where}: the SARIF is malformed (a run without a tool name, or a result without a rule or a message), so it is not trusted`);
        continue;
      }
      if (read.findings.some((f) => f.identityCut === true)) {
        out.problems.push(`${where}: a finding's identity text is longer than the gate's limit, so it cannot be compared`);
        continue;
      }
      let tooLong = false;
      const found = [];
      for (const f of read.findings) {
        const path = fast.repoPath(f.file, roots) ?? "";
        const raw = f.snippet ?? lineOf(wt, path, f.line);
        if (raw.length > IDENTITY_MAX) tooLong = true;
        found.push({ ...f, file: path, snippet: gate.normaliseSnippet(raw) });
      }
      if (tooLong) {
        out.problems.push(`${where}: a source line is longer than the gate's limit, so a finding on it cannot be compared`);
        continue;
      }
      out.findings.push(...found);
    }
    removeTrees();
  }

  const d = gate.gateDecision({ level, base: sides.base, head: sides.head, baseCommit: base, headCommit: head, accepted: readAccepted() });
  for (const l of d.lines) say(l);
  // the list for the run's page: only when findings block (a scanner problem writes none, so it can never be accepted)
  if (d.block && d.blocking.length > 0) writeFileAtomic(blockingPath, gate.blockingFileContent(d, { base, head, level }));
  // the record of the acceptances this pass applied: named by its content, never written again
  if (!d.block && d.accepted.length > 0) {
    const rec = gate.acceptanceRecord({ base, head, level, accepted: d.accepted });
    if (!existsSync(join(dir, rec.name))) writeFileAtomic(join(dir, rec.name), rec.text);
  }
  say(`MERGE_GATE: ${d.block ? "blocked" : "passed"}`);
  if (!d.block) writeApproved();
  process.exit(d.block ? 1 : 0);
} catch (e) {
  say(`security gate: the check stopped with an error (${line(e instanceof Error ? e.message : String(e))}) — the merge is blocked`);
  process.exit(2);
}
