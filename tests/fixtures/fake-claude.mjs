#!/usr/bin/env node
// Stand-in for the `claude` CLI: reads the prompt from stdin, emits stream-json.
// Prompt directives: "WRITE <file> <text>" writes a file (with an assistant line that has `usage` and a tool_use id, then a user line with its tool_result); "SAY <text>" sets the result;
// "ERROR" returns an error result; "DENY <Tool> <text>" adds a refused tool call to the result's
// permission_denials (command for Bash, file_path otherwise); "SHOWPROMPT" answers with the arguments and the whole prompt (as `args=…` and `PROMPT<<…>>`); "SHOWGH" reports whether it saw a GH_TOKEN; "OUT_TOKENS <n>" puts `usage` with n output tokens on the result, "IN_TOKENS_ONLY" usage with input tokens only. Args are echoed into the result for assertions.
// "REPORT_MODEL <id>" (#2109) reports that model id on the init line, as the real CLI does; without the line no model is reported.
// Plans that ask for a skill request: a line "REQUEST_SKILLS <id> [<id>…]" requests those ids; a line "REQUEST_CATALOGUE_SKILLS" requests every id of the
// <foundry-skill-catalogue> block of the prompt (the empty request without one); FAKE_SKILL_REQUEST wins when set. The lines come from the issue body.
// A help turn of Ask Foundry ("You are Ask Foundry, the help assistant") has a canned JSON answer: FAKE_HELP replaces it, FAKE_HELP=ECHO reports args, folder and token state.
// The context brief of refine-brief has a canned answer: FAKE_BRIEF replaces it, FAKE_BRIEF=ECHO adds args, folder and prompt.
// The coding turn can hang: FAKE_HANG_IMPLEMENT leaves half-done.txt in the folder and waits to be killed. The forced split (prompt "This issue has to be split.") has a canned answer, FAKE_FORCED_SPLIT; FAKE_FORCED_SPLIT_CAPTURE (a file path) gets its CLI arguments and prompt.
// repo-review: FAKE_REPO_REVIEW is the answer of a prompt that starts "Repository review: find the problems", FAKE_REPO_VERIFY of one that starts
// "Repository review: verify the findings", FAKE_REPO_VERIFY_FIX of "Repository review: fix the verify answer" (default: FAKE_REPO_VERIFY).
// pr-review likewise: FAKE_PR_REVIEW ("Pull request review: find the problems"; FAKE_PR_REVIEW_CAPTURE gets "gh_token=…" and the prompt), FAKE_PR_VERIFY
// ("Pull request review: confirm the findings") and FAKE_PR_VERIFY_FIX ("Pull request review: fix the verify answer"; default FAKE_PR_VERIFY).
// The question round of refine-round likewise: FAKE_ROUND replaces its JSON answer, FAKE_ROUND=ECHO adds an `echo` field.
// For "What is asked of you now: suggest" it reads the field from the line "The field, when it is `suggest`: <field>" and
// answers { field, suggestions }: criteria (R1, E1), dependsOn (issue 12, draft D1) or one text for any other field.
// For "What is asked of you now: review" it answers two remarks: C1 is uncheckable and the "what" says how to build.
// For "What is asked of you now: ready" it answers every item under "## The items to judge" (lines "- <id>: …") as met, about the "what".
// For "What is asked of you now: split" it answers two ways (`step` and `rule`) built from the lines `- C<n>: ` of the acceptance criteria of the talk.
// For "What is asked of you now: understand" it answers one story draft whose summary starts with "This is what I understood: ".
// For a round whose prompt has the line "The words: simple" it asks one plain question ("Who will use this change?").
// FAKE_UNDERSTAND replaces only the answer of "understand", FAKE_SIMPLE_ROUND only the answer of a round with "The words: simple"; both win over FAKE_ROUND.
// For "What is asked of you now: impact" it answers a small draft: the README area, and (as `found`) an overlap with the first issue of issues.md.
// "NO_RESULT" does the WRITE/RUN work, then ends with exit code 1 and no result event; FAKE_RESOLVE_NO_RESULT=clean|markers does that for the conflict resolver.
// FAKE_RESOLVE_PICK=1: the conflict resolver keeps both sides by running `conflict-pick` (by name, from its PATH) instead of editing the files.
// "NO_RESULT_ONCE <path>" ends with no result the first time (creates <path>), and answers normally when <path> exists.
// "RUN <command>" runs the command (at most 10 s) when an --allowedTools rule allows it (Bash(<p>) or Bash(<p> *)) and no --disallowedTools rule matches, else adds a Bash permission denial.
// "REQUEST <json>" appends the line to $FACTORY_REPO_REQUESTS (a repository request for the broker; nothing when the variable is unset).
// The real reliability review (a prompt with "Reliability review. Another AI implemented the GitHub issue below") answers only when FAKE_RELIABILITY_REVIEW_EXPECT (a JSON list of texts) is set: round 1 gives FAKE_RELIABILITY_REVIEW_FIRST (default a high finding), later rounds APPROVE only when the prompt holds every text.
// The fix round of the reliability review (a prompt with "A reliability review of your change found the problems below"): adds a line to reliability-fix.txt; FAKE_RELIABILITY_FIX_CAPTURE (a file path) gets its prompt.
// The fix of a failing test step ("The tests fail. Fix the code") writes feature.txt; FAKE_FIX_NOOP=1 does nothing, FAKE_FIX_NEEDS=<text> writes only when the prompt holds that text.
// The one fix step of issue-gitflow (a prompt with "Everything they found is in ONE list"): adds a line to findings-fix.txt; FAKE_FIX_FINDINGS_CAPTURE (a file path) gets its prompt.
// FAKE_SECURITY_LEARN (#1988): the answer of the writing turn of the learned security rules ("RULE 1: …"; a backslash and n is a new line).
// Probes for the OS sandbox tests: "READ <path>", "CHILD READ <path>", "CHILD WRITE <path> <text>" (see the lines above).
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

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

// Sign-in state (only when FAKE_CLAUDE_AUTH_FILE is set; the file exists = signed in): --version, --help (lists `auth` unless FAKE_CLAUDE_NO_AUTH_CMD),
// `auth status`, `auth login` (FAKE_CLAUDE_LOGIN_FAIL fails; FAKE_CLAUDE_LOGIN_HANG ignores SIGTERM and never ends), and a prompt call that fails
// with a sign-in error when signed out (FAKE_CLAUDE_CALL_FAIL: an API error instead). FAKE_CLAUDE_ARGS_FILE gets the arguments of a prompt call.
const authFile = process.env.FAKE_CLAUDE_AUTH_FILE;
const argv = process.argv.slice(2);
if (authFile) {
  if (argv[0] === "--version") {
    process.stdout.write("2.1.0 (Claude Code)\n");
    process.exit(0);
  }
  if (argv[0] === "--help") {
    process.stdout.write(`Usage: claude [options] [command]\n\nCommands:\n${process.env.FAKE_CLAUDE_NO_AUTH_CMD ? "" : "  auth    Manage authentication\n"}  mcp     Configure MCP servers\n`);
    process.exit(0);
  }
  if (argv[0] === "auth" && argv[1] === "status") {
    const on = existsSync(authFile);
    process.stdout.write(`{"loggedIn": ${on}}\n`);
    process.exit(on ? 0 : 1);
  }
  if (argv[0] === "auth" && argv[1] === "login") {
    if (process.env.FAKE_CLAUDE_LOGIN_FAIL) process.exit(1);
    if (process.env.FAKE_CLAUDE_LOGIN_HANG) {
      process.on("SIGTERM", () => {});
      setTimeout(() => process.exit(1), 120_000); // it never ends for a test, and not for hours when a cleanup is missed
      await new Promise(() => {});
    }
    writeFileSync(authFile, "signed in\n");
    process.stdout.write("Login successful.\n");
    process.exit(0);
  }
}

let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
const args = process.argv.slice(2);
// "MODEL <name> <directive>": the directive counts only for `--model <name>`; for another model the line is dropped.
const modelArg = args[args.indexOf("--model") + 1];
prompt = prompt
  .split("\n")
  .flatMap((line) => {
    const m = /^MODEL (\S+) (.*)$/.exec(line);
    return !m ? [line] : m[1] === modelArg ? [m[2]] : [];
  })
  .join("\n");
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\n");
// FAKE_PICTURES_SEEN (a file path): one line per run, the first prompt line and the sorted entries of ./pictures as name:size:first4hex, or "none".
if (process.env.FAKE_PICTURES_SEEN) {
  const seen = existsSync("pictures")
    ? readdirSync("pictures").sort().map((n) => `${n}:${statSync(`pictures/${n}`).size}:${readFileSync(`pictures/${n}`).subarray(0, 4).toString("hex")}`)
    : [];
  appendFileSync(process.env.FAKE_PICTURES_SEEN, `${prompt.split("\n", 1)[0]} | ${seen.length ? seen.join(" ") : "none"}\n`);
}
if (authFile) {
  if (process.env.FAKE_CLAUDE_ARGS_FILE) appendFileSync(process.env.FAKE_CLAUDE_ARGS_FILE, `${JSON.stringify(args)}\n`);
  if (!existsSync(authFile)) {
    emit({ type: "result", subtype: "success", is_error: true, result: "Failed to authenticate: OAuth session expired and could not be refreshed", session_id: "s", total_cost_usd: 0, num_turns: 1 });
    process.exit(1);
  }
  if (process.env.FAKE_CLAUDE_CALL_FAIL) {
    emit({ type: "result", subtype: "success", is_error: true, result: "API Error: 500 internal error", session_id: "s", total_cost_usd: 0, num_turns: 1 });
    process.exit(1);
  }
}

// Whether the step had a GH_TOKEN: none, the one in FAKE_GH_EXPECT_TOKEN ("stored") or another. The token itself is never printed.
const ghSeen = !process.env.GH_TOKEN ? "none" : process.env.GH_TOKEN === process.env.FAKE_GH_EXPECT_TOKEN ? "stored" : "other";
let result = `ok args=${args.join(" ")}`;
const denials = [];
const shown = [];
let writes = 0;
let mcpCalls = 0;
// "TIMED": like the real CLI, the session starts with an init line, so its time can be measured.
// "REPORT_MODEL <id>": that init line also carries `model: <id>` (the model the session says it runs on); one init line, also with TIMED.
const reportedModel = /^REPORT_MODEL (\S+)$/m.exec(prompt)?.[1];
if (/^TIMED$/m.test(prompt) || reportedModel) emit({ type: "system", subtype: "init", ...(reportedModel ? { model: reportedModel } : {}) });
for (const line of prompt.split("\n")) {
  // With `--tools ""` the real CLI has no tools: nothing is written or refused.
  const noTools = args.includes("--tools") && args[args.indexOf("--tools") + 1] === "";
  const dn = noTools ? null : line.match(/^DENY (\S+) (.*)$/);
  if (dn) denials.push({ tool_name: dn[1], tool_use_id: `toolu_${denials.length}`, tool_input: dn[1] === "Bash" ? { command: dn[2] } : { file_path: dn[2] } });
  const w = noTools ? null : line.match(/^WRITE (\S+) (.*)$/);
  if (w) {
    // Like the real CLI: a turn with `usage` and a tool_use id, then the tool_result in a user line.
    const id = `toolu_w${writes}`;
    const usage = { input_tokens: 100, cache_read_input_tokens: 1000 * (writes + 1), cache_creation_input_tokens: 10, output_tokens: 5 };
    writes++;
    emit({ type: "assistant", message: { id: `msg_w${writes}`, usage, content: [{ type: "tool_use", id, name: "Write", input: { file_path: w[1] } }] } });
    writeFileSync(w[1], w[2]);
    emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id }] } });
  }
  // "RUN <command>": runs the command (/bin/sh -c, in the folder, with this PATH) when an --allowedTools rule `Bash(<p>)` or `Bash(<p> *)` allows it
  // and no --disallowedTools rule matches (deny wins); otherwise a Bash permission denial.
  const rn = noTools ? null : line.match(/^RUN (.*)$/);
  if (rn) {
    const cmd = rn[1];
    const ruleMatches = (r) => {
      const m = /^Bash\((.*)\)$/.exec(r);
      if (!m) return false;
      if (m[1].endsWith("*")) return cmd.startsWith(m[1].slice(0, -1).trimEnd());
      return cmd === m[1];
    };
    const allow = (args.includes("--allowedTools") ? args[args.indexOf("--allowedTools") + 1] : "").split(",");
    const from = args.indexOf("--disallowedTools");
    const after = from < 0 ? [] : args.slice(from + 1);
    const end = after.findIndex((a) => a.startsWith("--"));
    const deny = end < 0 ? after : after.slice(0, end);
    if (allow.some(ruleMatches) && !deny.some(ruleMatches)) {
      try {
        execFileSync("/bin/sh", ["-c", cmd], { stdio: "ignore", timeout: 10_000 });
      } catch (e) {
        // a time-out is a broken test, not a refusal
        if (e.code === "ETIMEDOUT" || e.signal) {
          process.stderr.write(`RUN timed out: ${cmd}\n`);
          process.exit(1);
        }
        /* a refused or failing command is the agent's problem, not this fake's */
      }
    } else denials.push({ tool_name: "Bash", tool_use_id: `toolu_${denials.length}`, tool_input: { command: cmd } });
  }
  const rq = line.match(/^REQUEST (.*)$/);
  if (rq && process.env.FACTORY_REPO_REQUESTS) appendFileSync(process.env.FACTORY_REPO_REQUESTS, `${rq[1]}\n`);
  const s = line.match(/^SAY (.*)$/);
  if (s) result = s[1];
  if (line === "SHOWPROMPT") result = `args=${args.join(" ")}`; // the PROMPT<<…>> part is appended below
  if (line === "SHOWGH") result = `gh_token=${ghSeen}`;
  // "MCP_CALL <server> <tool>": POSTs a JSON-RPC tools/call to the url the --mcp-config file gives <server>, and shows `mcp=<status> <body>`.
  // "MCP_DUMP <path>": writes the arguments and the whole environment to <path> (JSON), to prove what the agent was given.
  // An optional JSON object after the tool is sent as the call's arguments (`MCP_CALL docs_site read_page {"url":"fact.html"}`). The server is named as it is in the config file.
  const mcpCall = line.match(/^MCP_CALL (\S+) (\S+)(?: (\{.*\}))?$/);
  if (mcpCall) {
    const mcpArgs = mcpCall[3] ? JSON.parse(mcpCall[3]) : {};
    const file = args[args.indexOf("--mcp-config") + 1];
    const url = JSON.parse(readFileSync(file, "utf8")).mcpServers[mcpCall[1]].url;
    // like the real CLI: the tool_use (named mcp__<server>__<tool>) and, after the call, its tool_result in a user line
    const mcpId = `mcp-${mcpCalls++}`;
    emit({ type: "assistant", message: { id: `msg_${mcpId}`, content: [{ type: "tool_use", id: mcpId, name: `mcp__${mcpCall[1]}__${mcpCall[2]}`, input: mcpArgs }] } });
    const answer = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: mcpCall[2], arguments: mcpArgs } }),
    });
    const mcpText = await answer.text();
    emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: mcpId, content: mcpText, ...(answer.ok ? {} : { is_error: true }) }] } });
    shown.push(`mcp=${answer.status} ${mcpText}`);
  }
  const mcpDump = line.match(/^MCP_DUMP (.+)$/);
  if (mcpDump) writeFileSync(mcpDump[1], JSON.stringify({ env: process.env, args }));
  // "READ <path>" lists a folder or reads a file and answers "read ok <path> <count>" (never the content); an error is not caught.
  // "CHILD READ <path>" and "CHILD WRITE <path> <text>" do the same in a child `node -e` process; a failing child fails this fake with its stderr.
  const rd = noTools ? null : line.match(/^READ (.*)$/);
  if (rd) shown.push(`read ok ${rd[1]} ${probeRead(rd[1])}`);
  // "HOLD <file>": writes <file>.started and waits (at most 30 s) until <file> exists.
  const hold = noTools ? null : line.match(/^HOLD (.*)$/);
  if (hold) {
    writeFileSync(`${hold[1]}.started`, "1");
    const pause = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 300 && !existsSync(hold[1]); i++) Atomics.wait(pause, 0, 0, 100);
  }
  const cr = noTools ? null : line.match(/^CHILD READ (.*)$/);
  if (cr) shown.push(`read ok ${cr[1]} ${child(CHILD_READ, cr[1])}`);
  const cw = noTools ? null : line.match(/^CHILD WRITE (\S+) (.*)$/);
  if (cw) child(CHILD_WRITE, cw[1], cw[2]);
  // "SHOWVARS A B": one A=<value> or A=(unset) line per name; "SHOWGHDIR": what $GH_CONFIG_DIR is.
  const sv = line.match(/^SHOWVARS (.*)$/);
  if (sv) shown.push(...sv[1].split(/\s+/).filter(Boolean).map((n) => `${n}=${process.env[n] ?? "(unset)"}`));
  // "SHOWHASH A": "hash of A: <SHA-256>" (or "(unset)"), to prove which value a step got when the output hides it.
  const sh = line.match(/^SHOWHASH (\S+)$/);
  if (sh) shown.push(`hash of ${sh[1]}: ${process.env[sh[1]] === undefined ? "(unset)" : createHash("sha256").update(process.env[sh[1]]).digest("hex")}`);
  // "SHOWALLENV": "env: " and the sorted names (no values) of its environment.
  if (line === "SHOWALLENV") shown.push(`env: ${Object.keys(process.env).sort().join(" ")}`);
  if (line === "SHOWGHDIR") {
    const d = process.env.GH_CONFIG_DIR;
    shown.push(`gh_dir=${!d ? "unset" : !existsSync(d) ? "missing" : readdirSync(d).length ? "files" : "empty"}`);
  }
  if (shown.length) result = shown.join("\n");
  if (line === "SHOWENV") result = `base=${process.env.ANTHROPIC_BASE_URL ?? ""} token=${process.env.ANTHROPIC_AUTH_TOKEN ?? ""} haiku=${process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL ?? ""} args=${args.join(" ")}`;
}
if (prompt.includes("CLAUDE_SIGNED_OUT")) {
  emit({ type: "result", subtype: "success", is_error: true, result: "Failed to authenticate: OAuth session expired and could not be refreshed", session_id: "s", total_cost_usd: 0, num_turns: 1 });
  process.exit(1);
}
for (const [word, result] of [["CLAUDE_TOKEN_EXPIRED", "OAuth token has expired"], ["CLAUDE_BAD_KEY", "invalid api key"]]) {
  if (!prompt.includes(word)) continue;
  emit({ type: "result", subtype: "success", is_error: true, result, session_id: "s", total_cost_usd: 0, num_turns: 1 });
  process.exit(1);
}
if (prompt.includes("CLAUDE_UNREACHABLE")) {
  emit({ type: "result", subtype: "success", is_error: true, result: "API Error: Connection error (ECONNRESET)", session_id: "s", total_cost_usd: 0, num_turns: 1 });
  process.exit(1);
}
if (prompt.includes("CLAUDE_OVERLOADED")) {
  emit({ type: "result", subtype: "success", is_error: true, result: "API Error: 529 overloaded_error", session_id: "s", total_cost_usd: 0, num_turns: 1 });
  process.exit(1);
}
// CLAUDE_SLOW_ONCE: the first call in a folder sleeps a second, then answers "overloaded" (the engine retries); later calls answer as usual.
if (prompt.includes("CLAUDE_SLOW_ONCE") && !existsSync(".fake-claude-slow")) {
  writeFileSync(".fake-claude-slow", "1");
  await new Promise((r) => setTimeout(r, 1000));
  emit({ type: "result", subtype: "success", is_error: true, result: "API Error: 529 overloaded_error", session_id: "s", total_cost_usd: 0, num_turns: 1 });
  process.exit(1);
}
if (prompt.includes("CLAUDE_LIMIT")) {
  emit({ type: "result", subtype: "success", is_error: true, result: "You've hit your limit · resets 3:50pm (Europe/Amsterdam)", session_id: "s", total_cost_usd: 0, num_turns: 1 });
  process.exit(1);
}
// CLAUDE_HANG: the first call in a folder prints an init line with session "sess-hang", then waits until it is killed (a time-out); later calls answer as usual.
// CLAUDE_HANG_SILENT hangs the same way without the init line.
if ((prompt.includes("CLAUDE_HANG") || prompt.includes("CLAUDE_HANG_SILENT")) && !existsSync(".fake-claude-hang")) {
  writeFileSync(".fake-claude-hang", "1");
  if (!prompt.includes("CLAUDE_HANG_SILENT")) emit({ type: "system", subtype: "init", session_id: "sess-hang" });
  setInterval(() => {}, 1000); // a pending promise alone lets node exit
  await new Promise(() => {});
}
// FAKE_SONAR_FIX="<file> <text>": the fix turn of release-daily (a prompt that starts "SonarQube fix:") writes that file.
// FAKE_SONAR_FIX_SAY: the answer of that turn (a backslash and n in the value is a new line), for the lines "SONAR IS WRONG: <n> | <reason>".
let sonarSay;
if (process.env.FAKE_SONAR_FIX && prompt.startsWith("SonarQube fix:")) {
  const [file, ...text] = process.env.FAKE_SONAR_FIX.split(" ");
  writeFileSync(file, `${text.join(" ")}\n`);
}
if (process.env.FAKE_SONAR_FIX_SAY && prompt.startsWith("SonarQube fix:")) sonarSay = process.env.FAKE_SONAR_FIX_SAY.replaceAll("\\n", "\n");
// FAKE_SONAR_LEARN: the answer of the learning turn of release-daily (a prompt that starts "SonarQube learning:"; a backslash and n is a new line).
if (process.env.FAKE_SONAR_LEARN && prompt.startsWith("SonarQube learning:")) sonarSay = process.env.FAKE_SONAR_LEARN.replaceAll("\\n", "\n");
// FAKE_SECURITY_LEARN: the answer of the writing turn of the learned security rules (a prompt that starts "Security learning: the scanner rules below"; a backslash and n is a new line).
if (process.env.FAKE_SECURITY_LEARN && prompt.startsWith("Security learning: the scanner rules below")) sonarSay = process.env.FAKE_SECURITY_LEARN.replaceAll("\\n", "\n");
// FAKE_SONAR_SKILL: the answer of the skill choice of release-daily (a prompt that starts "SonarQube skill choice:"; a backslash and n is a new line).
if (process.env.FAKE_SONAR_SKILL && prompt.startsWith("SonarQube skill choice:")) sonarSay = process.env.FAKE_SONAR_SKILL.replaceAll("\\n", "\n");
// FAKE_HANG_IMPLEMENT: the coding turn ("Implement GitHub issue below") leaves half-done.txt in the folder and hangs until it is killed (a time-out).
if (process.env.FAKE_HANG_IMPLEMENT && prompt.includes("Implement GitHub issue below")) {
  writeFileSync("half-done.txt", "unfinished\n");
  emit({ type: "system", subtype: "init", session_id: "sess-hang-implement" });
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
// CLAUDE_NO_SESSION: with --resume the session is gone: "No conversation found" on stderr and exit 1, no events. CLAUDE_NO_SESSION_RESULT says it in an error result instead.
if ((prompt.includes("CLAUDE_NO_SESSION") || prompt.includes("CLAUDE_NO_SESSION_RESULT")) && args.includes("--resume")) {
  const msg = `No conversation found with session ID: ${args[args.indexOf("--resume") + 1]}`;
  if (prompt.includes("CLAUDE_NO_SESSION_RESULT")) emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [msg], session_id: "s", total_cost_usd: 0, num_turns: 0 });
  else process.stderr.write(`${msg}\n`);
  process.exit(1);
}
// CLAUDE_GONE: only a --resume of a session id that starts with "gone-" is refused as gone (the other resumes of the flow still work).
if (prompt.includes("CLAUDE_GONE") && args.includes("--resume") && String(args[args.indexOf("--resume") + 1]).startsWith("gone-")) {
  process.stderr.write(`No conversation found with session ID: ${args[args.indexOf("--resume") + 1]}\n`);
  process.exit(1);
}
// The monitor's investigation of a finding ("Investigate one finding of the Foundry's monitor"): FAKE_INVESTIGATE replaces the JSON answer (default: a bug),
// FAKE_INVESTIGATE_COST the cost, FAKE_INVESTIGATE_FAIL=budget|error|noresult|hang makes it fail. FAKE_INVESTIGATE_CAPTURE (a file path) gets one JSON
// line per call: the arguments, the working folder and its files, and the names of the GitHub token variables it saw.
if (prompt.startsWith("Investigate one finding of the Foundry's monitor")) {
  const capture = process.env.FAKE_INVESTIGATE_CAPTURE;
  if (capture) {
    const files = Object.fromEntries(readdirSync(".").sort().map((n) => [n, readFileSync(n, "utf8")]));
    const tokens = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"].filter((n) => process.env[n] !== undefined);
    appendFileSync(capture, `${JSON.stringify({ args, cwd: process.cwd(), files, tokens })}\n`);
  }
  const fail = process.env.FAKE_INVESTIGATE_FAIL;
  if (fail === "hang") {
    setTimeout(() => process.exit(1), 120_000); // never ends for a test, and not for hours when a cleanup is missed
    await new Promise(() => {});
  }
  if (fail !== "noresult") {
    emit({
      type: "result",
      subtype: fail === "budget" ? "error_max_budget_usd" : "success",
      is_error: Boolean(fail),
      result: fail ? "API Error: 500 internal error" : process.env.FAKE_INVESTIGATE ?? '{"verdict":"bug","title":"The timer of the watcher check is never cleared","cause":"The timer of the check is not cleared.","facts":[{"kind":"observed","text":"The server log shows the check running twice."},{"kind":"unknown","text":"Whether a restart clears it."}],"where":["src/queue/watcher.ts"],"out_of_scope":["The scheduler."],"reproduce":["Start a watcher and wait."],"criteria":["The timer is cleared when the watcher stops."],"verify":"npm test -- tests/watcher-move.test.ts","unknowns":["Whether other watchers are affected."]}',
      session_id: "s",
      total_cost_usd: Number(process.env.FAKE_INVESTIGATE_COST ?? 0.02),
      num_turns: 1,
    });
  }
  await new Promise((resolve) => process.stdout.write("", resolve));
  process.exit(fail ? 1 : 0);
}
// The investigation of a product fault ("Investigate one fault of a product"): FAKE_FAULT_INVESTIGATE replaces the JSON answer (default: a bug at the first
// commit of commits.txt), FAKE_FAULT_INVESTIGATE_COST the cost, FAKE_FAULT_INVESTIGATE_FAIL=error|noresult makes it fail. FAKE_FAULT_INVESTIGATE_CAPTURE
// (a file path) gets one JSON line per call: the arguments, the working folder, its files and the whole environment.
if (prompt.startsWith("Investigate one fault of a product")) {
  const capture = process.env.FAKE_FAULT_INVESTIGATE_CAPTURE;
  const files = Object.fromEntries(readdirSync(".").sort().map((n) => [n, readFileSync(n, "utf8")]));
  if (capture) appendFileSync(capture, `${JSON.stringify({ args, cwd: process.cwd(), files, env: process.env })}\n`);
  const fail = process.env.FAKE_FAULT_INVESTIGATE_FAIL;
  if (fail !== "noresult") {
    const first = (files["commits.txt"] ?? "").split("\n")[0]?.split(" ")[0] ?? "";
    const bug = { verdict: "bug", commit: first, cause: "The parser drops the last line.", evidence: [{ kind: "observed", text: "The fault names the parser." }], files: ["src/app.js"] };
    emit({
      type: "result",
      subtype: "success",
      is_error: Boolean(fail),
      result: fail ? "API Error: 500 internal error" : process.env.FAKE_FAULT_INVESTIGATE ?? JSON.stringify(bug),
      session_id: "s",
      total_cost_usd: Number(process.env.FAKE_FAULT_INVESTIGATE_COST ?? 0.02),
      num_turns: 1,
    });
  }
  await new Promise((resolve) => process.stdout.write("", resolve));
  process.exit(fail ? 1 : 0);
}
// The setup agent's watcher proposal ("Setup agent: propose a watcher"): FAKE_SETUP_PROPOSAL replaces the answer (default: the JSON after the line "Draft: ");
// FAKE_SETUP_PROPOSAL_FAIL=error gives an error result. FAKE_SETUP_PROPOSAL_CAPTURE (a file path) gets one JSON line per call: args, cwd, files, tokens, prompt.
if (prompt.startsWith("Setup agent: propose a watcher")) {
  const capture = process.env.FAKE_SETUP_PROPOSAL_CAPTURE;
  if (capture) {
    const files = Object.fromEntries(readdirSync(".").sort().map((n) => [n, readFileSync(n, "utf8")]));
    const tokens = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"].filter((n) => process.env[n] !== undefined);
    appendFileSync(capture, `${JSON.stringify({ args, cwd: process.cwd(), files, tokens, prompt })}\n`);
  }
  const fail = process.env.FAKE_SETUP_PROPOSAL_FAIL;
  const draft = prompt.split("\n").find((l) => l.startsWith("Draft: "))?.slice("Draft: ".length) ?? "{}";
  emit({
    type: "result",
    subtype: "success",
    is_error: Boolean(fail),
    result: fail ? "API Error: 500 internal error" : process.env.FAKE_SETUP_PROPOSAL ?? draft,
    session_id: "s",
    total_cost_usd: 0.02,
    num_turns: 1,
  });
  await new Promise((resolve) => process.stdout.write("", resolve));
  process.exit(fail ? 1 : 0);
}
// The setup agent's watcher review ("Setup agent: review a watcher"): FAKE_SETUP_REVIEW is the answer (default: no findings);
// FAKE_SETUP_REVIEW_FAIL=error gives an error result. FAKE_SETUP_REVIEW_CAPTURE (a file path) gets one JSON line per call: args, tokens, prompt.
if (prompt.startsWith("Setup agent: review a watcher")) {
  const capture = process.env.FAKE_SETUP_REVIEW_CAPTURE;
  if (capture) {
    const tokens = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"].filter((n) => process.env[n] !== undefined);
    appendFileSync(capture, `${JSON.stringify({ args, tokens, prompt })}\n`);
  }
  const fail = process.env.FAKE_SETUP_REVIEW_FAIL;
  emit({
    type: "result",
    subtype: "success",
    is_error: Boolean(fail),
    result: fail ? "API Error: 500 internal error" : process.env.FAKE_SETUP_REVIEW ?? '{"findings":[]}',
    session_id: "s",
    total_cost_usd: 0.02,
    num_turns: 1,
  });
  await new Promise((resolve) => process.stdout.write("", resolve));
  process.exit(fail ? 1 : 0);
}
// Canned answers for the built-in blocks, so whole flows can run offline.
let canned;
let noResult = false;
let cost = 0.01;
if (process.env.FAKE_RELIABILITY_REVIEW_EXPECT && prompt.includes("Reliability review. Another AI implemented the GitHub issue below")) {
  // The real reliability review (#1830). Round 1 (no "EARLIER FINDINGS OF THE RELIABILITY REVIEW" in the prompt) answers FAKE_RELIABILITY_REVIEW_FIRST
  // (default: a high finding). Later rounds approve only when the prompt holds every text of the JSON list FAKE_RELIABILITY_REVIEW_EXPECT;
  // else they answer a high finding that names the first missing text, cut to 12 characters (the ledger of the next round must not quote the whole text back).
  if (!prompt.includes("EARLIER FINDINGS OF THE RELIABILITY REVIEW")) {
    canned = process.env.FAKE_RELIABILITY_REVIEW_FIRST ?? "[high] [changed] src/a.ts:3 a hang\nSEVERITY: high\nVERDICT: CHANGES";
  } else {
    const missing = JSON.parse(process.env.FAKE_RELIABILITY_REVIEW_EXPECT).find((t) => !prompt.includes(t));
    canned = missing === undefined ? "looks fine\nSEVERITY: none\nVERDICT: APPROVE" : `[high] [changed] the review prompt lacks: ${missing.slice(0, 12)}\nSEVERITY: high\nVERDICT: CHANGES`;
  }
} else if (prompt.includes("You are Ask Foundry, the help assistant")) {
  // A help turn of Ask Foundry. FAKE_HELP replaces the JSON answer; FAKE_HELP=ECHO puts the CLI arguments, the working folder, its content and the token state in the explanation.
  // FAKE_HELP_FIRST, when set, answers the call that offers look-ups and has made none yet (for example with a look-up request).
  const first = process.env.FAKE_HELP_FIRST;
  const h = first && prompt.includes("TOOLS (") && !prompt.includes('"round":') ? first : process.env.FAKE_HELP;
  const echo = `args=${args.filter((a, i) => a !== "--append-system-prompt" && args[i - 1] !== "--append-system-prompt").join(" ")} cwd=${process.cwd()} files=${readdirSync(".").join(",")} gh_token=${ghSeen}`;
  canned = h === "ECHO" ? JSON.stringify({ type: "product-help", summary: "Echo.", explanation: echo, certainty: "confirmed" }) : h ?? JSON.stringify({ type: "product-help", summary: "A run is one start of a flow.", explanation: "It goes through the steps of the flow.", certainty: "confirmed", recommendations: ["Open the run to see its steps."], links: [{ to: "#/runs" }] });
  cost = 0.003;
} else if (prompt.includes("Explain why this run of a coding flow failed")) {
  const e = process.env.FAKE_EXPLAIN;
  canned = e === "ARGS" ? `KIND: code\nWHY: args ${args.filter((a, i) => a !== "--append-system-prompt" && args[i - 1] !== "--append-system-prompt" && !/^Bash\(\S*security /.test(a)).join(" ")} gh=${["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", ...(process.env.FAKE_EXPLAIN_VARS ?? "").split(",")].filter((n) => n && process.env[n]).join(",")}` : e ?? "KIND: code\nWHY: the tests still fail after the fixes";
  cost = 0.002;
} else if (prompt.includes("Write a context brief for the idea below")) {
  // The architect's brief (refine-brief). FAKE_BRIEF replaces it; FAKE_BRIEF=ECHO adds the CLI arguments, the working folder and the prompt.
  const brief = [
    "## What already exists", `- a README: ${existsSync("repo/README.md") ? "found" : "missing"} (README.md)`,
    "## Code the idea would touch", "- README.md",
    "## Open issues that overlap", `- ${existsSync("issues.md") ? readFileSync("issues.md", "utf8").split("\n")[0] : "issues.md is missing"}`,
    "## Rules that apply", "- Nothing found.",
    "## Could not find out",
    `- ${existsSync("issues.md") && /The backlog is larger/.test(readFileSync("issues.md", "utf8").split("\n")[0]) ? "The backlog is larger than what was read." : "Nothing."}`,
  ].join("\n");
  const b = process.env.FAKE_BRIEF;
  canned = b === "ECHO" ? `${brief}\nargs=${args.join(" ")}\ncwd=${process.cwd()}\ngh_token=${ghSeen}\nPROMPT<<${prompt}>>` : b ?? brief;
} else if (prompt.startsWith("Repository review: find the problems")) {
  // The review of repo-review. FAKE_REPO_REVIEW replaces the answer (default: no findings). FAKE_REPO_REVIEW_CAPTURE (a file path) gets the prompt.
  if (process.env.FAKE_REPO_REVIEW_CAPTURE) writeFileSync(process.env.FAKE_REPO_REVIEW_CAPTURE, prompt);
  canned = process.env.FAKE_REPO_REVIEW ?? '{"findings":[]}';
} else if (prompt.startsWith("Repository review: verify the findings")) {
  // The verify turn of repo-review. FAKE_REPO_VERIFY replaces the answer (default: nothing placed, nothing dropped).
  canned = process.env.FAKE_REPO_VERIFY ?? '{"stories":[],"dropped":[]}';
} else if (prompt.startsWith("Repository review: fix the verify answer")) {
  // The retry after a wrong verify answer. FAKE_REPO_VERIFY_FIX replaces the answer (default: FAKE_REPO_VERIFY).
  canned = process.env.FAKE_REPO_VERIFY_FIX ?? process.env.FAKE_REPO_VERIFY ?? '{"stories":[],"dropped":[]}';
} else if (prompt.startsWith("Pull request review: find the problems")) {
  // The review of pr-review. FAKE_PR_REVIEW replaces the answer (default: no findings). FAKE_PR_REVIEW_CAPTURE (a file path) gets the prompt.
  if (process.env.FAKE_PR_REVIEW_CAPTURE) writeFileSync(process.env.FAKE_PR_REVIEW_CAPTURE, `gh_token=${ghSeen}\n${prompt}`);
  canned = process.env.FAKE_PR_REVIEW ?? '{"findings":[]}';
} else if (prompt.startsWith("Pull request review: confirm the findings")) {
  // The verify turn of pr-review. FAKE_PR_VERIFY replaces the answer (default: nothing confirmed, nothing dropped).
  canned = process.env.FAKE_PR_VERIFY ?? '{"confirmed":[],"dropped":[]}';
} else if (prompt.startsWith("Pull request review: fix the verify answer")) {
  // The retry after a wrong verify answer. FAKE_PR_VERIFY_FIX replaces the answer (default: FAKE_PR_VERIFY).
  canned = process.env.FAKE_PR_VERIFY_FIX ?? process.env.FAKE_PR_VERIFY ?? '{"confirmed":[],"dropped":[]}';
} else if (prompt.includes("This is a question round of a refinement session.")) {
  // The architect's question round (refine-round). FAKE_ROUND replaces the answer; FAKE_ROUND=ECHO adds the CLI arguments, the working folder and the prompt.
  const found = `The README is ${existsSync("repo/README.md") ? "found" : "missing"} (README.md).`;
  const field = /^The field, when it is `suggest`: (\w*)$/m.exec(prompt)?.[1] ?? "";
  const suggestions =
    field === "criteria"
      ? [{ text: "The export downloads a CSV file.", from: "R1" }, { text: "An empty report downloads a file with only the header.", from: "E1" }]
      : field === "dependsOn"
        ? [{ issue: 12 }, { draft: "D1" }]
        : [{ text: `A suggested ${field}` }];
  const firstIssue = existsSync("issues.md") ? /^=== ISSUE #(\d+) ===$/m.exec(readFileSync("issues.md", "utf8"))?.[1] : undefined;
  // Only the talk (the prompt itself names C1 and C2) and only its acceptance criteria.
  const draft = (prompt.split("=== End of the talk ===")[0] ?? "").split(/^## The draft to split\s*$/m)[1] ?? "";
  const crit = /^### Acceptance criteria\s*$([\s\S]*?)(?=^#{1,6} |$(?![\s\S]))/m.exec(draft)?.[1] ?? "";
  const cs = [...new Set([...crit.matchAll(/^- (C[1-9]\d*): /gm)].map((m) => m[1]))];
  const round = prompt.includes("What is asked of you now: split")
    ? {
        ways: [
          { cut: "step",
            stories: [
              { title: "The first step", sentence: "A user does the first step of the path.", criteria: cs.slice(0, Math.ceil(cs.length / 2)), dependsOn: [] },
              { title: "The second step", sentence: "A user finishes the path.", criteria: cs.slice(Math.ceil(cs.length / 2)), dependsOn: [1] } ],
            first: "A user can already do the first step.", unplaced: [], warnings: [] },
          { cut: "rule",
            stories: [
              { title: "The main rule", sentence: "A user gets the main rule.", criteria: cs.slice(0, 1), dependsOn: [] },
              { title: "The other rules", sentence: "A user gets the other rules.", criteria: cs.length >= 3 ? cs.slice(1, -1) : cs.slice(1), dependsOn: [1] } ],
            first: "A user can already use the main rule.", unplaced: cs.length >= 3 ? cs.slice(-1) : [],
            warnings: [{ kind: "same-code", stories: [1, 2], why: "Both change the same page." }] },
        ],
      }
    : prompt.includes("What is asked of you now: impact")
    ? {
        areas: [{ area: "README.md", files: ["README.md"], basis: "found", why: found }],
        dependsOn: [],
        dependents: [],
        risks: [{ kind: "users", basis: "estimate", text: "People see a new button." }],
        size: { size: "small", files: 2, lines: 40, why: "One page and its test." },
        overlaps: firstIssue ? [{ issue: Number(firstIssue), areas: ["README.md"], basis: "found", why: "It changes the same file." }] : [],
        sensitive: [],
      }
    : prompt.includes("What is asked of you now: ready")
    ? { items: [...(prompt.split("## The items to judge")[1] ?? "").matchAll(/^- ([a-z0-9-]+): /gm)].map((m) => ({ id: m[1], result: "met", reason: "The draft makes this clear.", field: "what" })) }
    : prompt.includes("What is asked of you now: review")
    ? { remarks: [{ field: "criteria", item: "C1", kind: "uncheckable", text: "Nobody can tell when this is met." }, { field: "what", kind: "how", text: "This says how to build it." }] }
    : prompt.includes("What is asked of you now: suggest")
    ? { field, suggestions }
    : prompt.includes("What is asked of you now: question")
    ? { answer: found }
    : prompt.includes("What is asked of you now: understand")
    ? { drafts: [{ title: "Export a report", who: "A team lead", what: "Download the report as a file.", why: "To share it with the team.", criteria: ["The export downloads a CSV file."], outOfScope: "", dependsOn: [], summary: "This is what I understood: a team lead wants to download the report as a file." }], ...(existsSync("pictures") ? { pictures: readdirSync("pictures").sort().map((n, i) => `Picture ${i + 1} shows the report page.`) } : {}) }
    : /^The words: simple$/m.test(prompt)
    ? {
        questions: [
          { view: "need", text: "Who will use this change?", why: "It tells us what matters most.", options: [{ text: "Everyone", tradeoff: "Broad" }, { text: "Only admins", tradeoff: "Narrow" }], recommended: 1 },
        ],
        proposals: [],
        done: "",
      }
    : {
        questions: [
          { view: "need", text: "Who uses it?", why: "It sets the value.", options: [{ text: "Everyone", tradeoff: "Broad" }, { text: "Admins", tradeoff: "Narrow" }], recommended: 1 },
          { view: "build", text: "What does it touch?", why: "It sets the risk.", options: [{ text: "The API", tradeoff: "Wide" }, { text: "The UI", tradeoff: "Small" }, { text: "Both", tradeoff: "Most work" }], recommended: 2 },
          { view: "test", text: "Which edge case matters?", why: "It sets the tests.", options: [{ text: "Empty input", tradeoff: "Cheap" }, { text: "Huge input", tradeoff: "Slow" }], recommended: 2 },
        ],
        proposals: [{ list: "example", text: found }],
        done: "",
      };
  const isUnderstand = prompt.includes("What is asked of you now: understand");
  const isSimple = !isUnderstand && /^The words: simple$/m.test(prompt);
  const r = (isUnderstand ? process.env.FAKE_UNDERSTAND : undefined) ?? (isSimple ? process.env.FAKE_SIMPLE_ROUND : undefined) ?? process.env.FAKE_ROUND;
  canned = r === "ECHO" ? JSON.stringify({ ...round, echo: `args=${args.join(" ")}\ncwd=${process.cwd()}\ngh_token=${ghSeen}\nPROMPT<<${prompt}>>` }) : r ?? JSON.stringify(round);
} else if (prompt.includes("You write one skill for a skill library")) {
  // skill-write: copies the skill folder FAKE_SKILL_SRC to skills/<FAKE_SKILL_NAME>/ (default demo-skill). FAKE_SKILL_BAD_ONCE (a marker path outside the folder):
  // while the marker is missing it also writes the invalid root file notes.txt and creates the marker; the next call removes notes.txt first.
  // A line "FAKE_PLAN_SKILL <name>" in the issue (see the plan below) names the skill: the writer then writes that folder, renames the skill in
  // SKILL.md and, for a folder that exists already, raises its version. FAKE_SKILL_INDEX=1 adds a line "- <name>" to the README.md and the
  // CHANGELOG.md of the folder when they exist and lack it (the index lines of a skill library).
  const planned = /^FAKE_PLAN_SKILL ([a-z0-9-]+)$/m.exec(prompt)?.[1];
  const skill = process.env.FAKE_SKILL_NAME ?? planned ?? "demo-skill";
  const marker = process.env.FAKE_SKILL_BAD_ONCE;
  const first = marker && !existsSync(marker);
  if (marker && !first) rmSync("notes.txt", { force: true });
  const oldVersion = existsSync(`skills/${skill}/SKILL.md`) ? /^version: (\d+)\.(\d+)\.(\d+)$/m.exec(readFileSync(`skills/${skill}/SKILL.md`, "utf8")) : null;
  rmSync(`skills/${skill}`, { recursive: true, force: true });
  cpSync(process.env.FAKE_SKILL_SRC, `skills/${skill}`, { recursive: true });
  if (planned && !process.env.FAKE_SKILL_NAME) {
    const file = `skills/${skill}/SKILL.md`;
    let md = readFileSync(file, "utf8").replace(/^name: .*$/m, `name: ${skill}`);
    const bumped = oldVersion ? `${oldVersion[1]}.${oldVersion[2]}.${Number(oldVersion[3]) + 1}` : undefined;
    const current = /^version: (\d+\.\d+\.\d+)$/m.exec(md)?.[1];
    if (bumped && current && current.localeCompare(bumped, undefined, { numeric: true }) <= 0) md = md.replace(/^version: .*$/m, `version: ${bumped}`);
    writeFileSync(file, md);
  }
  if (process.env.FAKE_SKILL_INDEX === "1") {
    for (const f of ["README.md", "CHANGELOG.md"]) {
      if (existsSync(f) && !readFileSync(f, "utf8").split("\n").includes(`- ${skill}`)) appendFileSync(f, `- ${skill}\n`);
    }
  }
  if (first) {
    writeFileSync("notes.txt", "scratch\n");
    writeFileSync(marker, "x\n");
  }
  canned = `Wrote skills/${skill}.`;
} else if (prompt.includes("You review one skill for a skill library")) {
  canned = process.env.FAKE_SKILL_REVIEW ?? "No problems.\nVERDICT: APPROVE";
} else if (prompt.includes("You plan one skill for a skill library")) {
  // A line "FAKE_PLAN_SKILL <name>" in the issue names the skill; the plan says `change` when the repository lists skills/<name>/ already.
  const asked = /^FAKE_PLAN_SKILL ([a-z0-9-]+)$/m.exec(prompt)?.[1];
  const planFor = (n) => `SKILL_NAME: ${n}\nSKILL_CHANGE: ${new RegExp(`^skills/${n}/$`, "m").test(prompt) ? "change" : "new"}\n## What it must teach\n- commit offsets late\n## Sample tasks\n- three tasks\nPLAN_STATUS: READY`;
  canned = process.env.FAKE_SKILL_PLAN ?? (asked ? planFor(asked) : undefined) ?? "SKILL_NAME: demo-skill\nSKILL_CHANGE: new\n## What it must teach\n- commit offsets late\n## Sample tasks\n- three tasks\nPLAN_STATUS: READY";
} else if (prompt.includes("You triage tickets")) canned = process.env.FAKE_TRIAGE ?? "Small change.\nROUTE: SMALL";
else if (prompt.includes("Write the whole plan again")) { // plan_rewrite: FAKE_PLAN_REWRITE replaces the clean answer; FAKE_PLAN_REWRITE_CAPTURE (a file path) gets the prompt
  if (process.env.FAKE_PLAN_REWRITE_CAPTURE) appendFileSync(process.env.FAKE_PLAN_REWRITE_CAPTURE, `${JSON.stringify({ args, prompt })}\n`);
  canned = process.env.FAKE_PLAN_REWRITE ?? "## Acceptance criteria\n- [ ] `npm test` passes\n## Tests\n- a case\nRISK_SCORE: 20\nRISK_REASON: small\nPLAN_STATUS: READY";
} else if (prompt.includes("Write the whole split again")) { // split_rewrite: FAKE_SPLIT_REWRITE replaces the clean answer; FAKE_SPLIT_REWRITE_CAPTURE (a file path) gets the prompt
  if (process.env.FAKE_SPLIT_REWRITE_CAPTURE) appendFileSync(process.env.FAKE_SPLIT_REWRITE_CAPTURE, `${JSON.stringify({ args, prompt })}\n`);
  canned = process.env.FAKE_SPLIT_REWRITE ?? "## Split\n### ISSUE 1: Small part one\nDEPENDS_ON: none\n### Acceptance criteria\n- [ ] `npm test` passes\n### ISSUE 2: Small part two\nDEPENDS_ON: 1\nDo two.\nSPLIT_RISK: 20\nPLAN_STATUS: TOO_BIG";
} else if (prompt.includes("This issue has to be split.")) { // before the generic planner branch: the forced-split prompt may name NEEDS_INFO
  // FAKE_FORCED_SPLIT_CAPTURE (a file path) gets one JSON line per call with the CLI arguments and the prompt; the answer stays canned.
  if (process.env.FAKE_FORCED_SPLIT_CAPTURE) appendFileSync(process.env.FAKE_FORCED_SPLIT_CAPTURE, `${JSON.stringify({ args, prompt })}\n`);
  canned = process.env.FAKE_FORCED_SPLIT ?? "## Split\n### ISSUE 1: Small part one\nDEPENDS_ON: none\nDo one.\n### ISSUE 2: Small part two\nDEPENDS_ON: 1\nDo two.\nSPLIT_RISK: 20\nPLAN_STATUS: TOO_BIG";
} else if (prompt.includes("PLAN_STATUS: NEEDS_INFO")) canned = process.env.FAKE_PLAN ?? "1. change feature.txt\nPLAN_STATUS: READY";
else if (prompt.includes("Everything they found is in ONE list")) {
  // the one fix step of issue-gitflow (fix_findings): one line per call in findings-fix.txt;
  // FAKE_FIX_FINDINGS_CAPTURE (a file path) gets one JSON line {"prompt": …} per call
  if (process.env.FAKE_FIX_FINDINGS_CAPTURE) appendFileSync(process.env.FAKE_FIX_FINDINGS_CAPTURE, `${JSON.stringify({ prompt })}\n`);
  appendFileSync("findings-fix.txt", "fixed\n");
  // a list that has a blocking point (a line "- BLOCKS …") is fixed like the failing tests were: feature.txt is written right
  // (FAKE_FIX_NOOP=1 does nothing; FAKE_FIX_NEEDS=<text> writes only when the prompt holds that text, e.g. a scanner finding)
  const needs = process.env.FAKE_FIX_NEEDS;
  if (!process.env.FAKE_FIX_NOOP && /^- BLOCKS /m.test(prompt) && (!needs || prompt.includes(needs))) writeFileSync("feature.txt", "fixed\n");
  canned = "- fixed the findings of the list";
} else if (prompt.includes("A reliability review of your change found the problems below")) {
  // the fix round of the reliability review (address_reliability): one line per call in reliability-fix.txt;
  // FAKE_RELIABILITY_FIX_CAPTURE (a file path) gets one JSON line {"prompt": …} per call
  if (process.env.FAKE_RELIABILITY_FIX_CAPTURE) appendFileSync(process.env.FAKE_RELIABILITY_FIX_CAPTURE, `${JSON.stringify({ prompt })}\n`);
  appendFileSync("reliability-fix.txt", "fixed\n");
  canned = "- fixed the [high] finding of the reliability review";
} else if (prompt.includes("VERDICT: APPROVE")) canned = "Looks good.\nVERDICT: APPROVE";
else if (prompt.includes("CI failed on this branch")) {
  writeFileSync("ci-fix.txt", "fixed\n");
  canned = "fixed the failing assertion";
} else if (prompt.includes("CI is failing on the default branch")) {
  writeFileSync("main-fix.txt", "fixed\n");
  canned = "Cause: off-by-one in app.js. Fixed it.";
} else if (prompt.includes("Recurring maintenance task")) {
  if (prompt.includes("SKIP_CHORE")) canned = "NOTHING_TO_DO";
  else {
    writeFileSync("chore.txt", "done\n");
    canned = "- bumped a dependency";
  }
} else if (prompt.includes("decisions that only the owner can make")) {
  // Epic check: questions for the issues in FAKE_QUESTIONS_FOR ("6 7"), none for the others.
  const ask = (process.env.FAKE_QUESTIONS_FOR ?? "").split(" ");
  canned = [...prompt.matchAll(/ISSUE #(\d+)/g)].map(([, n]) =>
    ask.includes(n) ? `### #${n}\n**Q1. Which package format?**\ndmg or pkg\n**Recommendation:** dmg — no admin prompt` : `### #${n}\nNO_QUESTIONS`).join("\n");
} else if (prompt.includes("is being merged into the develop branch")) {
  // Resolve by keeping both sides: drop the conflict markers from every conflicted file.
  const files = execFileSync("git", ["diff", "--name-only", "--diff-filter=U"], { encoding: "utf8" }).split("\n").filter(Boolean);
  // FAKE_RESOLVE_NOOP: the resolver changes nothing. FAKE_RESOLVE_NO_RESULT=clean|markers: it does its work (clean: the markers go; markers:
  // the files are staged with the markers still in) and then ends without a result event, as an agent that ran out of time does.
  const markersStay = process.env.FAKE_RESOLVE_NO_RESULT === "markers";
  for (const f of process.env.FAKE_RESOLVE_NOOP ? [] : files) {
    if (!markersStay && process.env.FAKE_RESOLVE_PICK) {
      // Through the tool, found by name on the PATH of the step; a missing tool or a refusal throws and fails the step.
      const listed = execFileSync("conflict-pick", ["list", f], { encoding: "utf8", timeout: 10_000 });
      const rev = /^revision ([0-9a-f]{16})$/m.exec(listed)?.[1];
      if (!rev) throw new Error(`conflict-pick list printed no revision for ${f}`);
      execFileSync("conflict-pick", [f, "all", "both", rev], { encoding: "utf8", timeout: 10_000 });
    } else if (!markersStay) writeFileSync(f, readFileSync(f, "utf8").split("\n").filter((l) => !/^(<<<<<<<|=======|>>>>>>>)/.test(l)).join("\n"));
    execFileSync("git", ["add", f]);
  }
  if (process.env.FAKE_RESOLVE_NO_RESULT) noResult = true;
  canned = files.map((f) => `- ${f}: kept both${process.env.FAKE_RESOLVE_PICK ? " with conflict-pick" : ""}`).join("\n") || "nothing to resolve";
} else if (prompt.includes("Investigate these questions in the code")) {
  // The one investigation of questions that came back (investigate_questions). FAKE_INVESTIGATE replaces the answer (default: an answer that cannot be used).
  canned = process.env.FAKE_INVESTIGATE ?? "The fake did not investigate.";
} else if (prompt.includes("Check each review point in the code")) {
  if (process.env.FAKE_REVISE_COST) cost = Number(process.env.FAKE_REVISE_COST);
  canned = process.env.FAKE_REVISE ?? "## Goal\nAdd feature.txt (revised)\n## Review notes\n- adopted: add an edge-case test\nPLAN_STATUS: READY";
  // FAKE_REVISE_COUNT (a file path) counts the calls: FAKE_REVISE_THEN answers every call after the first.
  if (process.env.FAKE_REVISE_COUNT) {
    const n = existsSync(process.env.FAKE_REVISE_COUNT) ? Number(readFileSync(process.env.FAKE_REVISE_COUNT, "utf8")) || 0 : 0;
    writeFileSync(process.env.FAKE_REVISE_COUNT, String(n + 1));
    if (n > 0 && process.env.FAKE_REVISE_THEN) canned = process.env.FAKE_REVISE_THEN;
  }
} else if (prompt.includes("architect for this repository")) {
  canned = process.env.FAKE_ISSUE_PLAN ?? "## Goal\nAdd feature.txt\n## Tests\nfeature test\nPLAN_STATUS: READY";
  // FAKE_PLAN_COUNT (a file path) counts the calls: FAKE_ISSUE_PLAN_THEN answers every call after the first ("{n}" is the call number).
  if (process.env.FAKE_PLAN_COUNT) {
    const n = existsSync(process.env.FAKE_PLAN_COUNT) ? Number(readFileSync(process.env.FAKE_PLAN_COUNT, "utf8")) || 0 : 0;
    writeFileSync(process.env.FAKE_PLAN_COUNT, String(n + 1));
    if (n > 0 && process.env.FAKE_ISSUE_PLAN_THEN) canned = process.env.FAKE_ISSUE_PLAN_THEN.replaceAll("{n}", String(n + 1));
  }
} else if (prompt.includes("Implement GitHub issue below")) {
  const issue = /# #(\d+):/.exec(prompt)?.[1] ?? "?";
  writeFileSync("feature.txt", process.env.FAKE_IMPL_BUG ? "BUG\n" : `implemented #${issue}\n`);
  canned = "- added feature.txt";
} else if (prompt.includes("The tests failed on the merge of your change with develop")) {
  // FAKE_FIX_WAIT_FOR (a file path): writes <path>.started and waits until <path> exists, so a test can let other runs
  // merge into develop while this run fixes. The fix adds a line, so it still merges with other work on the same file.
  const gate = process.env.FAKE_FIX_WAIT_FOR;
  if (gate) {
    writeFileSync(`${gate}.started`, "1");
    const pause = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 600 && !existsSync(gate); i++) Atomics.wait(pause, 0, 0, 100);
  }
  if (!process.env.FAKE_FIX_NOOP) appendFileSync("feature.txt", "fixed\n");
  canned = "fixed feature.txt";
} else if (prompt.includes("The tests fail. Fix the code")) {
  // FAKE_FIX_NEEDS (text): the fix is written only when the prompt holds that text (a scanner finding the coder was given).
  const needs = process.env.FAKE_FIX_NEEDS;
  if (!process.env.FAKE_FIX_NOOP && (!needs || prompt.includes(needs))) writeFileSync("feature.txt", "fixed\n");
  canned = "fixed feature.txt";
} else if (prompt.includes("A reviewer (Codex) looked at your changes")) {
  writeFileSync("review-fix.txt", "addressed\n");
  canned = "- addressed the review";
} else if (prompt.includes("Now document the change")) {
  mkdirSync("docs", { recursive: true });
  writeFileSync("docs/CHANGELOG.md", `- feature.txt added for #${/# #(\d+):/.exec(prompt)?.[1] ?? "?"}\n`);
  canned = "- documented in docs/CHANGELOG.md";
} else if (prompt.includes("reusable lessons")) canned = process.env.FAKE_LEARN ?? "- CI runs tests that expect 2";
else if (prompt.includes("Address the review feedback")) {
  writeFileSync("review-fix.txt", "done\n");
  canned = "- renamed the variable as requested";
} else if (prompt.includes("Implement the work")) {
  writeFileSync("feature.txt", "implemented\n");
  canned = "- added feature.txt";
}

// Plans asked for their size and code areas get them (FAKE_SIZE, FAKE_AREAS; areas default per issue).
if (canned && prompt.includes("SIZE: <number of files changed>") && /PLAN_STATUS: READY/.test(canned) && !/^SIZE:/m.test(canned)) {
  const issue = /# #(\d+):/.exec(prompt)?.[1] ?? "x";
  canned = canned.replace(/PLAN_STATUS: READY/, `SIZE: ${process.env.FAKE_SIZE ?? "3 files, 120 lines"}\nAREAS: ${process.env.FAKE_AREAS ?? `src/area${issue}`}\nPLAN_STATUS: READY`);
}
// Plans asked for a risk score get one (FAKE_RISK, default 20) before the PLAN_STATUS line.
if (canned && prompt.includes("RISK_SCORE: <0-100>") && /PLAN_STATUS: READY/.test(canned) && !/RISK_SCORE/.test(canned)) {
  canned = canned.replace(/PLAN_STATUS: READY/, `## Risk\nsmall\nRISK_SCORE: ${process.env.FAKE_RISK ?? 20}\nRISK_REASON: ${process.env.FAKE_RISK_REASON ?? "small local change"}\nPLAN_STATUS: READY`);
}
// Plans asked for a skill request get one (FAKE_SKILL_REQUEST, default the empty request; NONE writes no line) before the PLAN_STATUS line.
if (canned && prompt.includes('SKILL_REQUEST: {"version":1') && /PLAN_STATUS: READY/.test(canned) && !/^SKILL_REQUEST:/m.test(canned) && process.env.FAKE_SKILL_REQUEST !== "NONE") {
  // A directive line of the issue text picks the request: REQUEST_SKILLS <id>… or REQUEST_CATALOGUE_SKILLS (every id of the catalogue in the prompt).
  const asked = (ids, why, evidence) => JSON.stringify({ version: 1, skills: ids.map((id) => ({ id, reason: why, evidence: [evidence(id)] })) });
  const named = /^REQUEST_SKILLS +(.+)$/m.exec(prompt)?.[1].trim().split(/\s+/);
  const block = /<foundry-skill-catalogue>\n([\s\S]*?)\n<\/foundry-skill-catalogue>/.exec(prompt)?.[1] ?? "";
  const listed = block.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l).id);
  const request = named
    ? asked(named, "needed", () => "issue:asks for it")
    : /^REQUEST_CATALOGUE_SKILLS$/m.test(prompt)
      ? asked(listed, "needed", (id) => `catalogue:${id}`)
      : undefined;
  canned = canned.replace(/PLAN_STATUS: READY/, `SKILL_REQUEST: ${process.env.FAKE_SKILL_REQUEST ?? request ?? '{"version":1,"skills":[]}'}\nPLAN_STATUS: READY`);
}
// "OUT_TOKENS <n>" gives the final result event usage with n output tokens; "IN_TOKENS_ONLY" gives usage with input tokens only. Neither: no usage.
function resultUsage() {
  const out = /^OUT_TOKENS (\d+)$/m.exec(prompt);
  if (out) return { usage: { input_tokens: 100, output_tokens: Number(out[1]) } };
  if (/^IN_TOKENS_ONLY$/m.test(prompt)) return { usage: { input_tokens: 100 } };
  return {};
}
const resumed = args[args.indexOf("--resume") + 1];
const isError = prompt.includes("ERROR");
// NO_RESULT: the work is done, then the CLI ends with an exit code and no result event.
// NO_RESULT_ONCE <path>: ends with no result when <path> does not exist yet (and creates it), else answers normally.
const once = /\bNO_RESULT_ONCE (\S+)/.exec(prompt);
if (once) {
  if (!existsSync(once[1])) {
    writeFileSync(once[1], "x");
    noResult = true;
  }
} else if (/\bNO_RESULT\b/.test(prompt)) noResult = true;
if (noResult) {
  process.stderr.write("fake claude: ended without a result\n");
  process.exitCode = 1;
} else {
emit({
  type: "result",
  subtype: isError ? "error_during_execution" : "success",
  is_error: isError,
  result: canned ?? sonarSay ?? `${result}\nPROMPT<<${prompt}>>`,
  session_id: args.includes("--resume") ? resumed : `sess-${Math.random().toString(36).slice(2, 8)}`,
  total_cost_usd: cost,
  num_turns: 1,
  ...(denials.length ? { permission_denials: denials } : {}),
  ...resultUsage(),
});
// Not process.exit(): a large answer written to a pipe must drain first.
process.exitCode = isError ? 1 : 0;
}
