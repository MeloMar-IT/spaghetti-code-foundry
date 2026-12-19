# GitHub Copilot CLI without a person: what it does (#1390)

Tried on 2026-12-19 with Copilot CLI 1.0.129 (`npm install @github/copilot`) on macOS, with a
fine-grained token that has only **Copilot Requests**. **Verdict: go** (see the end).

## The command

```sh
COPILOT_GITHUB_TOKEN=… copilot -p "<prompt>" --output-format=json \
  --no-auto-update --disable-builtin-mcps --allow-tool write
```

- Auto-update is on by default outside CI: pass `--no-auto-update` (or `COPILOT_AUTO_UPDATE=false`).
- The GitHub MCP server is connected by default. `--disable-builtin-mcps` turns it off.
- `COPILOT_HOME` sets the folder for settings and sessions (default `~/.copilot`). The download cache
  has its own variable, `COPILOT_CACHE_HOME`.
- `GH_TOKEN`, `GITHUB_TOKEN` and the `gh` sign-in are fallbacks. Set `COPILOT_GITHUB_TOKEN` so that
  no other credential is used by accident.
- `--no-custom-instructions` exists to leave out instruction files. Its effect was not checked.

## Output

One JSON object per line: `{"type": …, "data": {…}, "id": …, "timestamp": …, "parentId": …}`.
Events with `"ephemeral": true` are progress only. The ones that matter:

| `type` | Holds |
|---|---|
| `session.start` | `data.sessionId` |
| `assistant.message` | `data.content`, `data.model`, `data.phase` (`final_answer` for the reply), `data.toolRequests` |
| `tool.execution_start` / `tool.execution_complete` | tool name and arguments; `success`, `result`, `error` |
| `session.error` | `data.errorType`, `data.message` |
| `session.usage_checkpoint` | `totalPremiumRequests`, `totalNanoAiu` |
| `result` | last line, **no `data` wrapper**: `sessionId`, `exitCode`, `usage` |

### A good call (exit 0)

```json
{"type":"assistant.message","data":{"model":"mai-code-2-flash","content":"OK","toolRequests":[],"phase":"final_answer","outputTokens":5}}
{"type":"result","sessionId":"<id>","exitCode":0,"usage":{"premiumRequests":1,"totalApiDurationMs":1397,"sessionDurationMs":4915,"codeChanges":{"linesAdded":0,"linesRemoved":0,"filesModified":[]}}}
```

### Failed calls (exit 1)

| Case | What comes out |
|---|---|
| Unknown model | `session.error` and a `result` with `exitCode` 1 |
| Bad token | only a `result` line on stdout; the reason is text on stderr (`… 401 … Bad credentials`) |
| Unknown session to resume | nothing on stdout; `Error: No session, task, or name matched '<id>'.` on stderr |

```json
{"type":"session.error","data":{"errorType":"query","message":"Execution failed: Model \"no-such-model\" is not available."}}
{"type":"result","sessionId":"<id>","exitCode":1,"usage":{"premiumRequests":0,"totalApiDurationMs":0,"sessionDurationMs":2276,"codeChanges":{"linesAdded":0,"linesRemoved":0,"filesModified":[]}}}
```

So the runner must read stderr and the exit code, not only the JSON.

### A limited call

**Not tried.** A usage limit could not be caused on purpose. The message, the exit code and the
reset time are unknown. Until one is seen, treat an unknown `session.error` as a failure, not as a
limit.

## Exit codes

Only 0 (success) and 1 (failure) were seen. A tool that was refused does **not** fail the call: the
exit code is 0. The refusal is in `tool.execution_complete` (`success: false`).

## Resume with `-p`

`--resume=<sessionId> -p "<prompt>"` works and keeps the conversation. The session is stored under
`COPILOT_HOME`, so a resume needs the same folder.

## Usage and cost

- The `result` line has `premiumRequests` and durations. It has no token counts and no money.
- `session.usage_checkpoint` adds `totalNanoAiu` (AI credits).
- Token counts (input, output, cache read and write, per model) are in the `session.shutdown` event of
  `COPILOT_HOME/session-state/<sessionId>/events.jsonl`, not on stdout.
- `copilot help billing` explains both billing forms: AI credits, or premium requests on the older
  platform. That is why two documentation pages differ.

## Models

With `--model` unset, the CLI picked a model itself (`auto`); on the test plan only one was offered.

## Permissions

Without a person, a tool that needs approval is refused.

- `--allow-tool write` allowed the file edit; without it the edit was refused.
- `--deny-tool 'shell(touch)'` won over `--allow-all-tools`.
- A refused model may look for another way: after the refused edit it wrote a note with the
  `session_artifacts` tool, inside its own session folder. Limit the tools with `--available-tools`
  where that matters.
- The help says that commands Copilot takes to be read-only run without asking.

## Inside an operating system sandbox

Run under `sandbox-exec` with writes allowed only in the workspace, `COPILOT_HOME`'s parent and a
temporary folder, the CLI worked. A shell command could write in the workspace and got
`Operation not permitted` outside it. It needs network access and `node` on `PATH`. This was a small
test profile, not the Foundry's own, and Linux was not tried. `copilot sandbox` only manages the
CLI's own credential proxy settings.

## Terms

Individual plans fall under section J (AI Features) of the GitHub Terms of Service and section H (API
terms) for excessive use. GitHub documents `-p` with a token for scripts and CI. Nothing read
forbids this use. This is a reading of the public terms, not legal advice.

One thing for the owner: section J.3 lets GitHub use inputs and outputs to train models on
individual plans **unless you opt out** in the account settings.

## Go or no go

**Go.** `-p` with JSON output, a token from the environment, tool rules and resume are enough for an
agent step. Build with these points in mind:

1. Read the exit code and stderr as well as the JSON.
2. Look for refused tools in the events; the exit code does not show them.
3. Give each run its own `COPILOT_HOME` and keep it for resume.
4. Always pass `--no-auto-update` and `--disable-builtin-mcps`.
5. The usage-limit message is still unknown.
