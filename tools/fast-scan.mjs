#!/usr/bin/env node
// The fast scanners of the story test steps of issue-gitflow (#1717). The decisions are in dist/fast-scan.js, the SARIF reader in dist/sarif.js.
// Usage, in the checkout, after the tests passed:  fast-scan.mjs <run-dir> <step-id> <fix-id> <fix-max-visits> [<seconds left of the step>]
// The commands come only from $FACTORY_VAR_SCAN_CMDS (the repository setting scan_cmds), one per line. Each one writes SARIF 2.1.0 to
// $FACTORY_SARIF_FILE or to its output; its exit code is ignored. Findings in the files the story changed go back to the fix step.
// Exit 0: nothing for the fix step (the scan is advisory). Exit 1: the fix step gets the findings. Exit 2: this tool failed.
// repo-access: none
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const env = process.env;
const [dirArg, stepId, fixId, maxArg, budgetArg] = process.argv.slice(2);
const startedAt = Date.now();
const say = (s) => process.stdout.write(`${s}\n`);
if (!dirArg || !stepId || !fixId) {
  process.stderr.write("fast-scan: usage: fast-scan.mjs <run-dir> <step-id> <fix-id> <fix-max-visits>\n");
  process.exit(2);
}
const fast = await import(new URL("../dist/fast-scan.js", import.meta.url).href);
const sarif = await import(new URL("../dist/sarif.js", import.meta.url).href);
const sonar = await import(new URL("../dist/sonar-scan.js", import.meta.url).href);
const runDir = resolve(dirArg);
const line = (s, max = 200) => sonar.safeText(fast.hideTokens(String(s)), undefined, max);

/** Reads a file for the decisions: "" when it is missing, unreadable or too big. */
const readFile = (file) => {
  try {
    const st = lstatSync(file);
    return st.isFile() && st.size <= 16 * 1024 * 1024 ? readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
};

try {
  const commands = fast.scanCommands(env.FACTORY_VAR_SCAN_CMDS);
  if (commands.length === 0) process.exit(0);

  // no hook of the checkout runs: agent-written code may have added one. git runs in the folder the step runs in (not the
  // realpath of the top): a wrapper may only accept paths inside the workspace.
  const here = process.cwd();
  const git = (...args) => {
    try {
      return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: here, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      throw new Error(`git ${args[0]} failed: ${String(e?.stderr ?? e?.message ?? "").trim().split("\n")[0]}`, { cause: e });
    }
  };
  const top = git("rev-parse", "--show-toplevel").trim();
  const roots = [...new Set([top, realpathSync(top), here, realpathSync(here)])];
  const develop = /^[\w./-]{1,100}$/.test(env.FACTORY_VAR_DEVELOP_BRANCH ?? "") ? env.FACTORY_VAR_DEVELOP_BRANCH : "develop";
  let base = "HEAD";
  try {
    const mb = git("merge-base", "HEAD", `origin/${develop}`).trim();
    if (/^[0-9a-f]{40,64}$/.test(mb)) base = mb;
  } catch {
    // no merge base: the changes not committed yet
  }
  const names = (out) => out.split("\0").filter((s) => s !== "");
  const changed = new Set([...names(git("diff-index", "-r", "--name-only", "-z", base)), ...names(git("ls-files", "-z", "--full-name", "--others", "--exclude-standard"))]);

  const problems = [];
  const found = [];
  let incomplete = false;
  const outDir = join(runDir, "fast-scan");
  mkdirSync(outDir, { recursive: true });
  const timeoutMs = fast.scanTimeoutMs(env.FACTORY_SCAN_TIMEOUT_MS);
  // the scan shares the time limit of the step: all scanners together never run past what is left of it
  const totalMs = fast.scanTotalMs(env.FACTORY_SCAN_TOTAL_MS, budgetArg);
  for (const [i, cmd] of commands.entries()) {
    const remaining = totalMs - (Date.now() - startedAt);
    if (remaining <= 0) {
      problems.push(`scanners: scanner ${i + 1}: skipped — no time left for the scan`);
      incomplete = true;
      continue;
    }
    const file = join(outDir, `${i}.sarif`);
    rmSync(file, { force: true });
    say(`scanners: $ ${line(cmd)}`);
    const r = await fast.runScanner(cmd, { cwd: here, env: { ...env, FACTORY_SARIF_FILE: file }, timeoutMs: fast.scannerDeadlineMs(timeoutMs, remaining), maxBytes: fast.SCAN_OUTPUT_MAX });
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
    if (!read.ok) {
      problems.push(`scanners: scanner ${i + 1}: skipped — no SARIF could be read (${read.error}, exit ${r.stopped ?? r.status ?? "none"})`);
      for (const l of fast.scanStderrLines(r.stderr, 10)) problems.push(`scanners:   ${l}`);
      incomplete = true;
      continue;
    }
    if (read.incomplete) incomplete = true;
    found.push(...read.findings);
  }

  const { shown, elsewhere } = fast.inChangedFiles(found, changed, roots);
  const cleaned = fast.orderScanFindings(shown.map((f) => fast.cleanFinding(f, f.file)));
  // The rules found in the changed files are kept in the run folder for the learned security rules (#1719): the daily release counts them.
  // Each pass writes the same file again. A failure here never changes the verdict.
  try {
    const learn = await import(new URL("../dist/security-learn.js", import.meta.url).href);
    const file = join(runDir, "security-learn", learn.FINDINGS_FILE);
    mkdirSync(join(runDir, "security-learn"), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      // the rules of the earlier passes of this run stay: a finding that the fix step removed is still a repeated one
      const earlier = learn.parseFindings(readFile(file));
      const rules = learn.mergeFoundRules(earlier?.rules ?? [], learn.foundRules(shown));
      writeFileSync(tmp, learn.findingsContent({ run: env.FACTORY_RUN_ID ?? "", repo: learn.repoKey(env.FACTORY_VAR_GITHUB_REPO), story: learn.storyKey(env.FACTORY_VAR_ISSUE, env.FACTORY_RUN_ID), rules }), { mode: 0o600 });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
  } catch (e) {
    say(`scanners: the findings could not be recorded for the learned security rules (${line(e?.code ?? e?.message ?? "error", 100)})`);
  }
  const roundsFile = join(runDir, fast.SCAN_ROUNDS_FILE);
  const roundsText = readFile(roundsFile);
  const runJson = readFile(join(runDir, "run.json"));
  const max = Number.parseInt(maxArg ?? "", 10);
  const fixLeft = Number.isInteger(max) && max > 0 ? fast.fixVisitsLeft(runJson, fixId, max) : undefined;
  const runs = fast.fixRuns(runJson, fixId);
  const prev = fast.reconcileRounds(fast.readRounds(roundsText, stepId), runs);
  const input = { shown: cleaned, elsewhere, prev, fixLeft, fixRuns: runs, problems, incomplete };
  let verdict = fast.scanVerdict(input);
  if (verdict.fail) {
    const writeRounds = (text) => {
      const tmp = `${roundsFile}.${process.pid}.tmp`;
      try {
        writeFileSync(tmp, text, { mode: 0o600 });
        renameSync(tmp, roundsFile);
      } finally {
        rmSync(tmp, { force: true });
      }
    };
    try {
      writeRounds(fast.withRound(roundsText, stepId, verdict.next));
    } catch (e) {
      // not saved, the next pass would send the same findings again: the step does not fail, the findings are still listed
      verdict = fast.scanVerdict({ ...input, unsaved: true });
      say(`scanners: the round could not be saved (${line(e?.code ?? e?.message ?? "error", 100)}) — the findings are listed, the story goes on`);
    }
  }
  for (const l of verdict.lines) say(l);
  process.exit(verdict.fail ? 1 : 0);
} catch (e) {
  say(`scanners: the check stopped with an error (${line(e instanceof Error ? e.message : String(e))}) — skipped`);
  process.exit(2);
}
