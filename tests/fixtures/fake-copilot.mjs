// A fake GitHub Copilot CLI (see docs/design/copilot/NOTES.md). Words in the prompt say what it does.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

const COMMANDS = new Set(["SAY", "WRITE", "SHELL", "NAMELESS", "LIMIT", "ERROR", "SLEEP", "SLEEP_ONCE", "MALFORMED", "MALFORMED_ONLY", "ECHO_TOKEN", "TOKEN_HASH", "SHOWENV", "ARGS", "LEAK_TOKEN", "FAILWRITE", "ENV_DUMP"]);

const argv = process.argv.slice(2);
let prompt = "";
let resume;
const flags = new Set();
const allow = new Set();
const deny = new Set();
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-p") prompt = argv[++i];
  else if (a === "--allow-tool") allow.add(argv[++i]);
  else if (a === "--deny-tool") deny.add(argv[++i]);
  else if (a.startsWith("--resume=")) resume = a.slice("--resume=".length);
  else flags.add(a);
}

const fail = (message, code = 1) => {
  process.stderr.write(`${message}\n`);
  process.exit(code);
};
const line = (value) => process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);
const event = (type, data) => line({ type, data });

for (const flag of ["--no-auto-update", "--disable-builtin-mcps"]) if (!flags.has(flag)) fail(`fake copilot: the safety flag ${flag} is missing`, 2);
const token = process.env.COPILOT_GITHUB_TOKEN;
if (!token) fail("Error: you are not signed in");
const result = (sessionId, exitCode) => line({ type: "result", sessionId, exitCode, usage: { premiumRequests: 1 } });
if (token.startsWith("bad-")) {
  result(randomUUID(), 1);
  process.stderr.write("Error: request failed: 401 Bad credentials\n");
  process.exitCode = 1;
} else {
  run();
}

/** A tool call: its events, and the work only when the flags let it through. */
function tool(name, allowed, work) {
  const toolCallId = randomUUID();
  event("tool.execution_start", { toolCallId, toolName: name, arguments: {} });
  if (allowed) work();
  event("tool.execution_complete", { toolCallId, success: allowed });
}

function run() {
  const sessions = join(process.env.COPILOT_HOME, "session-state");
  if (resume && !existsSync(join(sessions, resume))) fail(`Error: No session, task, or name matched '${resume}'.`);
  const id = resume ?? randomUUID();
  const folder = join(sessions, id);
  mkdirSync(folder, { recursive: true });
  const previous = resume ? readFileSync(join(folder, "prompt.txt"), "utf8") : undefined;
  writeFileSync(join(folder, "prompt.txt"), prompt);

  // the engine puts instructions in front of the step's own prompt: the last line with a command word counts
  const command = prompt.split("\n").findLast((l) => COMMANDS.has(l.split(" ")[0])) ?? prompt.split("\n")[0];
  if (command === "MALFORMED_ONLY") return bad();
  event("session.start", { sessionId: id });
  event("assistant.message", { content: "working", phase: "commentary" });

  let answer = previous === undefined ? "OK" : `resumed ${id} after: ${previous}`;
  let exitCode = 0;
  const [word, first, ...rest] = command.split(" ");
  if (word === "SAY") answer = [first, ...rest].join(" ");
  if (word === "WRITE") tool("write", allow.has("write") && !deny.has("write"), () => writeFileSync(first, rest.join(" ")));
  if (word === "SHELL") tool("shell", !deny.has("shell"), () => writeFileSync(first, "ran"));
  if (word === "NAMELESS") event("tool.execution_complete", { success: false });
  if (word === "LIMIT") return error(id, "429 Too Many Requests: rate limit reached");
  if (word === "ERROR") return error(id, "something broke");
  // sleeps in a new session; a resumed one answers at once, with its prompt
  if (word === "SLEEP_ONCE" && resume) answer = `resumed ${id}; prompt: ${prompt}`;
  if (word === "SLEEP" || (word === "SLEEP_ONCE" && !resume)) {
    tool("view", true, () => {});
    // more lines, so the reader has the first one for sure
    for (let i = 0; i < 3; i++) event("assistant.message_delta", { content: "." });
    setTimeout(() => {}, 60_000);
    return;
  }
  if (word === "MALFORMED") bad();
  if (word === "ECHO_TOKEN") {
    line(`raw ${token}`);
    event("assistant.message", { content: `the token is ${token}`, phase: "commentary" });
    process.stderr.write(`debug: token ${token}\n`);
    answer = `echo ${token}`;
    if (first === "FAIL") exitCode = 1;
  }
  // "ENV_DUMP <path>": writes the whole environment to <path> (JSON), to prove what the agent was given
  if (word === "ENV_DUMP") writeFileSync(first, JSON.stringify(process.env));
  if (word === "TOKEN_HASH") answer = createHash("sha256").update(token).digest("hex");
  if (word === "SHOWENV") answer = JSON.stringify({ home: process.env.COPILOT_HOME, update: process.env.COPILOT_AUTO_UPDATE, pathHead: (process.env.PATH ?? "").split(delimiter)[0], slots: process.env.FACTORY_TEST_SLOTS_DIR, names: Object.keys(process.env).sort((a, b) => a.localeCompare(b)) });
  // as the real CLI might: what it saw goes into its own session file
  if (word === "LEAK_TOKEN") {
    writeFileSync(join(folder, "events.jsonl"), `${JSON.stringify({ env: token })}\n`);
    if (first === "FAIL") exitCode = 1;
  }
  // an allowed tool that fails
  if (word === "FAILWRITE") {
    const toolCallId = randomUUID();
    event("tool.execution_start", { toolCallId, toolName: "write", arguments: {} });
    event("tool.execution_complete", { toolCallId, success: false });
  }
  if (word === "ARGS") answer = JSON.stringify(argv.filter((a, i) => a !== "-p" && argv[i - 1] !== "-p"));
  event("assistant.message", { content: answer, phase: "final_answer" });
  result(id, exitCode);
  process.exitCode = exitCode;
}

function error(id, message) {
  event("session.error", { errorType: "query", message });
  result(id, 1);
  process.exitCode = 1;
}

function bad() {
  line("this is not JSON");
  line("null");
  line({ type: "session.start", data: { sessionId: "../elsewhere" } });
  line({ type: "assistant.message", data: null });
  line({ type: "assistant.message", data: { content: 7 } });
  line({ type: "result", exitCode: "0" });
}
