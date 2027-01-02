#!/usr/bin/env node
// Stand-in for `codex exec --json`: reads the prompt from stdin, emits Codex JSONL events.
// Prompt directives: "WRITE <file> <text>" writes a file; "SAY <text>" sets the answer;
// "REPORT_MODEL <id>" (a whole line) reports that model id on the thread.started event.
// "SHOWALLENV" answers "env: " and the sorted names (no values) of its environment.
// "LIMIT" fails with a rate limit. Args are echoed into the answer for assertions.
// "READ <path>" lists a folder or reads a file and answers "read ok <path> <count>" (never the content); an error is not caught.
// "CHILD READ <path>" and "CHILD WRITE <path> <text>" do the same in a child `node -e` process; a failing child fails this fake with its stderr.
// FAKE_CODEX_SECURITY_CHECK (#1988): the answer of the check of the learned security rules ("LINE 1: OK"); FAIL fails the turn.
// "CODEX_SIGNED_OUT" fails with a 401 answer.
// "CODEX_NO_RESULT" ends with exit code 1 and no answer.
// "CODEX_MODEL_NOT_FOUND" fails with OpenAI's 404 "The model `<-m value or gpt-5-codex>` does not exist or you do not have access to it."
// "RUN <command>" (a whole line) runs it with /bin/sh -c (at most 10 s), emits a command_execution item and adds "ran <exit> <command>" to the end of the answer.
// With --help in the args it prints the options of `exec` and exits (before reading stdin); it lists --ignore-rules always
// and --ignore-user-config unless FAKE_CODEX_NO_IGNORE_CONFIG is set, and --disable unless FAKE_CODEX_NO_DISABLE is set (passing it then fails).
// `features list` prints multi_agent unless FAKE_CODEX_NO_MULTI_AGENT is set (`--disable multi_agent` then fails).
// FAKE_CODEX_PROBE_FILE gets the arguments of each --help and `features list` call.
// "SHOWCODEXHOME" (a whole line) puts one line before the answer: codex_home=<path|unset> config=<read|ignored|none> mcp=<names|-> skills=<names|-> instructions=<yes|no> rules=<names|->.
// The line ends with login=<yes|no> env=<yes|no> (whether $CODEX_HOME/auth.json and $CODEX_HOME/.env exist).
// "CODEX_REFRESH <text>" (a whole line) writes <text> to $CODEX_HOME/auth.json, to stand in for a token refresh.
// It reads $CODEX_HOME (never $HOME/.codex) and $HOME/.agents/skills (the trailing agents_skills=<names|-> part, as the real CLI does); config.toml is "ignored" (no MCP names) when --ignore-user-config is in the args.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const probeRead = (p) => (statSync(p).isDirectory() ? readdirSync(p).length : readFileSync(p).length);
const CHILD_READ = 'const fs=require("fs");const p=process.argv[1];console.log(fs.statSync(p).isDirectory()?fs.readdirSync(p).length:fs.readFileSync(p).length)';
const CHILD_WRITE = 'require("fs").writeFileSync(process.argv[1],process.argv[2])';
function child(code, ...a) {
  try {
    return execFileSync(process.execPath, ["-e", code, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (e) {
    process.stderr.write(`child failed: ${e.stderr || e.message}\n`);
    process.exit(1);
  }
}

const args = process.argv.slice(2);
const probed = () => {
  if (process.env.FAKE_CODEX_PROBE_FILE) writeFileSync(process.env.FAKE_CODEX_PROBE_FILE, `${args.join(" ")}\n`, { flag: "a" });
};
if (args.includes("--help")) {
  probed();
  process.stdout.write(`Usage: codex exec [resume] [OPTIONS]\n  --json\n  --skip-git-repo-check\n  --ignore-rules\n${process.env.FAKE_CODEX_NO_IGNORE_CONFIG ? "" : "  --ignore-user-config\n"}${process.env.FAKE_CODEX_NO_DISABLE ? "" : "  --disable <FEATURE>\n"}`);
  process.exit(0);
}
if (args[0] === "features" && args[1] === "list") {
  probed();
  process.stdout.write(`apps  stable  true\n${process.env.FAKE_CODEX_NO_MULTI_AGENT ? "" : "multi_agent  stable  true\n"}plugins  stable  true\n`);
  process.exit(0);
}
if (args.includes("--disable")) {
  const bad = process.env.FAKE_CODEX_NO_DISABLE ? "unexpected argument '--disable'" : process.env.FAKE_CODEX_NO_MULTI_AGENT ? "Unknown feature flag: multi_agent" : "";
  if (bad) {
    process.stderr.write(`error: ${bad}\n`);
    process.exit(2);
  }
}
// Sign-in state (only when FAKE_CODEX_AUTH_FILE is set; the file exists = signed in): --version, `login status`, `login` (writes the file), and an
// `exec` call that fails with a 401 when signed out (FAKE_CODEX_CALL_FAIL: another failure). FAKE_CODEX_ARGS_FILE gets the arguments of an `exec` call.
const authFile = process.env.FAKE_CODEX_AUTH_FILE;
if (authFile) {
  if (args[0] === "--version") {
    process.stdout.write("codex-cli 0.5.0\n");
    process.exit(0);
  }
  if (args[0] === "login" && args[1] === "status") {
    const on = existsSync(authFile);
    process.stderr.write(on ? "Logged in using ChatGPT\n" : "Not logged in\n"); // the real tool prints it on stderr
    process.exit(on ? 0 : 1);
  }
  if (args.length === 1 && args[0] === "login") {
    if (process.env.FAKE_CODEX_LOGIN_FAIL) process.exit(1);
    writeFileSync(authFile, "signed in\n");
    process.stdout.write("Successfully logged in\n");
    process.exit(0);
  }
}
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
if (authFile) {
  if (process.env.FAKE_CODEX_ARGS_FILE) writeFileSync(process.env.FAKE_CODEX_ARGS_FILE, `${JSON.stringify(args)}\n`, { flag: "a" });
  if (!existsSync(authFile)) {
    emit0({ type: "thread.started", thread_id: "t" });
    emit0({ type: "turn.failed", error: { message: "unexpected status 401 Unauthorized" } });
    process.exit(1);
  }
  if (process.env.FAKE_CODEX_CALL_FAIL) {
    emit0({ type: "thread.started", thread_id: "t" });
    emit0({ type: "turn.failed", error: { message: "server error 500" } });
    process.exit(1);
  }
}
function emit0(o) {
  process.stdout.write(JSON.stringify(o) + "\n");
}

// The Codex folder as the step sees it: only $CODEX_HOME, never $HOME/.codex.
function showCodexHome() {
  const dir = process.env.CODEX_HOME;
  if (!dir) return "codex_home=unset config=none mcp=- skills=- instructions=no rules=-";
  const names = (sub, strip) => {
    try {
      const l = readdirSync(`${dir}/${sub}`).filter((n) => !strip || n.endsWith(strip)).map((n) => (strip ? n.slice(0, -strip.length) : n)).sort();
      return l.length ? l.join(",") : "-";
    } catch {
      return "-";
    }
  };
  const cfg = `${dir}/config.toml`;
  const config = !existsSync(cfg) ? "none" : args.includes("--ignore-user-config") ? "ignored" : "read";
  const mcp = config === "read" ? [...readFileSync(cfg, "utf8").matchAll(/^\[mcp_servers\.([^\].]+)\]/gm)].map((m) => m[1]).sort().join(",") || "-" : "-";
  return `codex_home=${dir} config=${config} mcp=${mcp} skills=${names("skills")} instructions=${existsSync(`${dir}/AGENTS.md`) ? "yes" : "no"} rules=${names("rules", ".rules")} agents_skills=${agentsSkills()} login=${existsSync(`${dir}/auth.json`) ? "yes" : "no"} env=${existsSync(`${dir}/.env`) ? "yes" : "no"}`;
}
// Personal skills the real CLI also loads from $HOME/.agents/skills, whatever CODEX_HOME is.
function agentsSkills() {
  try {
    const l = readdirSync(`${process.env.HOME}/.agents/skills`).sort();
    return l.length ? l.join(",") : "-";
  } catch {
    return "-";
  }
}
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const resumeAt = args.indexOf("resume");
const thread = resumeAt >= 0 ? args[args.indexOf("-") - 1] : `thread-${Math.random().toString(36).slice(2, 8)}`;

// "REPORT_MODEL <id>" (#2109): thread.started carries `model: <id>`. Without the line no model is reported.
const reportedModel = /^REPORT_MODEL (\S+)$/m.exec(prompt)?.[1];
emit({ type: "thread.started", thread_id: thread, ...(reportedModel ? { model: reportedModel } : {}) });
emit({ type: "turn.started" });
// "at capacity" until the file named by CODEX_CAPACITY_ONCE exists (fails once, then works).
// A prompt line "PAID_FAIL" makes a failed try report token usage too (a try that cost money and still failed).
const paidFail = () => {
  if (prompt.includes("PAID_FAIL")) emit({ type: "turn.completed", usage: { input_tokens: 2000, cached_input_tokens: 0, output_tokens: 100 } });
};
const once = /CODEX_CAPACITY_ONCE (\S+)/.exec(prompt)?.[1];
if (once && !existsSync(once)) {
  writeFileSync(once, "");
  paidFail();
  emit({ type: "turn.failed", error: { message: "Selected model is at capacity. Please try a different model." } });
  process.exit(1);
}
if (prompt.includes("CODEX_NO_RESULT")) process.exit(1);
// Hits the usage limit until the file exists (fails once, then works), so a fallback or a retry can succeed.
const limitOnce = /CODEX_LIMIT_ONCE (\S+)/.exec(prompt)?.[1];
if (limitOnce && !existsSync(limitOnce)) {
  writeFileSync(limitOnce, "");
  paidFail();
  emit({ type: "turn.failed", error: { message: "You've hit your usage limit (429 rate limit)" } });
  process.exit(1);
}
if (/CODEX_LIMIT(?!_ONCE)/.test(prompt)) {
  emit({ type: "turn.failed", error: { message: "You've hit your usage limit (429 rate limit)" } });
  process.exit(1);
}
if (prompt.includes("CODEX_MODEL_NOT_FOUND")) {
  const at = args.indexOf("-m");
  const model = at >= 0 ? args[at + 1] : "gpt-5-codex";
  emit({ type: "turn.failed", error: { message: `unexpected status 404 Not Found: The model \`${model}\` does not exist or you do not have access to it.` } });
  process.exit(1);
}
if (prompt.includes("CODEX_SIGNED_OUT")) {
  emit({ type: "turn.failed", error: { message: "unexpected status 401 Unauthorized" } });
  process.exit(1);
}
let answer = `codex ok args=${args.join(" ")}\nPROMPT<<${prompt}>>`;
let n = 0;
let codexHomeLine = "";
const shown = [];
const ran = [];
for (const line of prompt.split("\n")) {
  const rn = line.match(/^RUN (.*)$/);
  if (rn) {
    const command = rn[1];
    let out;
    let code = 0;
    try {
      out = execFileSync("/bin/sh", ["-c", command], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      if (e.code === "ETIMEDOUT" || e.signal) {
        process.stderr.write(`RUN timed out: ${command}\n`);
        process.exit(1);
      }
      code = e.status;
      out = String(e.stderr);
    }
    ran.push(`ran ${code} ${command}`);
    emit({ type: "item.completed", item: { id: `item_${n++}`, type: "command_execution", command, aggregated_output: out, exit_code: code, status: "completed" } });
  }
  const w = line.match(/^WRITE (\S+) (.*)$/);
  if (w) {
    writeFileSync(w[1], w[2]);
    emit({ type: "item.completed", item: { id: `item_${n++}`, type: "file_change", changes: [{ path: w[1], kind: "add" }], status: "completed" } });
  }
  const s = line.match(/^SAY (.*)$/);
  if (s) answer = s[1];
  const rd = line.match(/^READ (.*)$/);
  if (rd) shown.push(`read ok ${rd[1]} ${probeRead(rd[1])}`);
  const cr = line.match(/^CHILD READ (.*)$/);
  if (cr) shown.push(`read ok ${cr[1]} ${child(CHILD_READ, cr[1])}`);
  const cw = line.match(/^CHILD WRITE (\S+) (.*)$/);
  if (cw) child(CHILD_WRITE, cw[1], cw[2]);
  const sv = line.match(/^SHOWVARS (.*)$/);
  if (sv) shown.push(...sv[1].split(/\s+/).filter(Boolean).map((n) => `${n}=${process.env[n] ?? "(unset)"}`));
  // "SHOWHASH A": "hash of A: <SHA-256>" (or "(unset)"), to prove which value a step got when the output hides it.
  const sh = line.match(/^SHOWHASH (\S+)$/);
  if (sh) shown.push(`hash of ${sh[1]}: ${process.env[sh[1]] === undefined ? "(unset)" : createHash("sha256").update(process.env[sh[1]]).digest("hex")}`);
  if (line === "SHOWALLENV") shown.push(`env: ${Object.keys(process.env).sort().join(" ")}`);
  if (line === "SHOWCODEXHOME") codexHomeLine = showCodexHome();
  // "ENV_DUMP <path>": writes the whole environment to <path> (JSON), to prove what the agent was given.
  const envDump = line.match(/^ENV_DUMP (.+)$/);
  if (envDump) writeFileSync(envDump[1], JSON.stringify(process.env));
  const rf = line.match(/^CODEX_REFRESH (.*)$/);
  if (rf) writeFileSync(`${process.env.CODEX_HOME}/auth.json`, rf[1]);
  if (line === "SHOWGHDIR") {
    const d = process.env.GH_CONFIG_DIR;
    shown.push(`gh_dir=${!d ? "unset" : !existsSync(d) ? "missing" : readdirSync(d).length ? "files" : "empty"}`);
  }
  if (shown.length) answer = shown.join("\n");
}
if (ran.length) answer = `${answer}\n${ran.join("\n")}`;
if (codexHomeLine) answer = `${codexHomeLine}\n${answer}`;
emit({ type: "item.completed", item: { id: `item_${n++}`, type: "command_execution", command: "git status", aggregated_output: "clean\n", exit_code: 0, status: "completed" } });
// "REFUSED a push" / "REFUSED a pull request": a command the autonomy level refused (guarded-write), as the tools print it, with exit code 1.
const refusedLine = prompt.split("\n").find((l) => /^REFUSED (a push|a pull request)$/.test(l));
if (refusedLine) {
  const what = refusedLine.slice("REFUSED ".length);
  emit({ type: "item.completed", item: { id: `item_${n++}`, type: "command_execution", command: "story pr-open", aggregated_output: `story: autonomy guarded-write does not allow ${what}; next step: promote the repository or flow\n`, exit_code: 1, status: "completed" } });
}
// FAIL_TURN: the turn fails with a message of its own, as the CLI reports an execution error (a crash, not a limit).
if (prompt.includes("FAIL_TURN")) {
  emit({ type: "turn.failed", error: { message: "the fake Codex turn failed mid-work" } });
  process.exit(1);
}
if (prompt.includes("VERDICT: APPROVE")) answer = process.env.FAKE_CODEX_VERDICT ?? "Fine.\nVERDICT: APPROVE";
// The reliability review of the story flows (a prompt with "Reliability review. Another AI implemented"): FAKE_CODEX_RELIABILITY is the answer
// (a backslash and n is a new line); FAKE_CODEX_RELIABILITY_CAPTURE (a file path) gets one JSON line {"prompt": …} per call.
const reliability = prompt.includes("Reliability review. Another AI implemented");
if (reliability && process.env.FAKE_CODEX_RELIABILITY_CAPTURE) writeFileSync(process.env.FAKE_CODEX_RELIABILITY_CAPTURE, `${JSON.stringify({ prompt })}\n`, { flag: "a" });
if (reliability && process.env.FAKE_CODEX_RELIABILITY) answer = process.env.FAKE_CODEX_RELIABILITY.replaceAll("\\n", "\n");
// FAKE_CODEX_OPINION: the answer to the second opinion of the SonarQube fix loop (a prompt with "SonarQube second opinion:"; a backslash and n is a
// new line). FAIL: the turn fails. GARBAGE: an answer without an OPINION line. Without it the answer echoes the prompt.
if (prompt.includes("SonarQube second opinion:") && process.env.FAKE_CODEX_OPINION) {
  const say = process.env.FAKE_CODEX_OPINION;
  if (say === "FAIL") {
    emit({ type: "turn.failed", error: { message: "the fake Codex failed on purpose" } });
    process.exit(1);
  }
  answer = say === "GARBAGE" ? "I think it looks fine." : say.replaceAll("\\n", "\n");
}
// FAKE_CODEX_LEARN: the answer to the check of the learned rules (a prompt with "SonarQube learning check:"; a backslash and n is a new line).
// FAIL: the turn fails. Without it the answer echoes the prompt, which approves no line.
if (prompt.includes("SonarQube learning check:") && process.env.FAKE_CODEX_LEARN) {
  const say = process.env.FAKE_CODEX_LEARN;
  if (say === "FAIL") {
    emit({ type: "turn.failed", error: { message: "the fake Codex failed on purpose" } });
    process.exit(1);
  }
  answer = say.replaceAll("\\n", "\n");
}
// FAKE_CODEX_SECURITY_CHECK (#1988): the answer to the check of the learned security rules (a prompt with "Security learning check:"; a backslash and n is a new line).
// FAIL: the turn fails. Without it the answer echoes the prompt, which approves no line.
if (prompt.includes("Security learning check:") && process.env.FAKE_CODEX_SECURITY_CHECK) {
  const say = process.env.FAKE_CODEX_SECURITY_CHECK;
  if (say === "FAIL") {
    emit({ type: "turn.failed", error: { message: "the fake Codex failed on purpose" } });
    process.exit(1);
  }
  answer = say.replaceAll("\\n", "\n");
}
// FAKE_CODEX_SKILL: the answer to the check of the skill choice (a prompt with "SonarQube skill check:"); FAIL: the turn fails.
if (prompt.includes("SonarQube skill check:") && process.env.FAKE_CODEX_SKILL) {
  const say = process.env.FAKE_CODEX_SKILL;
  if (say === "FAIL") {
    emit({ type: "turn.failed", error: { message: "the fake Codex failed on purpose" } });
    process.exit(1);
  }
  answer = say.replaceAll("\\n", "\n");
}
// FAKE_CODEX_FIXED_VERDICT: the answer to the already-fixed check of issue-gitflow (a prompt with "Check a claim that an issue is already fixed";
// a backslash and n is a new line). Default: not confirmed.
if (prompt.includes("Check a claim that an issue is already fixed")) answer = (process.env.FAKE_CODEX_FIXED_VERDICT ?? "Could not tell.\nFIXED_VERDICT: NOT_CONFIRMED").replaceAll("\\n", "\n");
// Separate answers for checking a plan and for reviewing code, when a test needs them to differ.
if (prompt.includes("Review this implementation plan") && process.env.FAKE_CODEX_PLAN_VERDICT) answer = process.env.FAKE_CODEX_PLAN_VERDICT;
// (the code reviews of issue-gitflow start "Code review, first pass" and "Code review, confirm pass"; the other flows "Code review, round")
if (/Code review, (?:round|first pass|confirm pass)/.test(prompt) && process.env.FAKE_CODEX_CODE_VERDICT) answer = process.env.FAKE_CODEX_CODE_VERDICT;
if (prompt.includes("VERDICT: APPROVE") && prompt.includes("RISK_SCORE:") && process.env.FAKE_CODEX_RISK) {
  answer = answer.replace(/(\n?VERDICT:)/, `\nRISK_SCORE: ${process.env.FAKE_CODEX_RISK}$1`);
}
emit({ type: "item.completed", item: { id: `item_${n++}`, type: "agent_message", text: answer } });
// "CACHED <n>" on a prompt line: that many of the input tokens came from the cache.
const cached = Number(/^CACHED (\d+)$/m.exec(prompt)?.[1] ?? 0);
emit({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: cached, output_tokens: 50 } });
