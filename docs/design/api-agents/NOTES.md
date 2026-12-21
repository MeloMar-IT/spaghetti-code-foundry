# Coding through the API: agent libraries or our own loop (#1396)

This note compares two ways to let Claude and OpenAI models write code through their APIs, instead of
through the command-line tools: the vendors' agent libraries, or a tool loop of our own. **Verdict: do
not build it** (see "Choice" at the end). The Foundry took this choice on the issue (Q1, Option A,
`/defaults`); the owner can still overrule it.

**What was not checked.** This step has no network. Every fact about vendor packages, prices and
terms below comes from memory and is marked "not checked online in this run". Terms readings are a
reading of the public terms, not legal advice. A person checks them when approving.

## What the Foundry does today

- **CLI path.** `src/steps/claude.ts` and `src/steps/codex.ts` run the two CLIs. The CLIs bring their
  own loop, tools, edit logic and session ids.
  - Environment and agent folders: `src/engine/isolation.ts`, `src/agents/boxed.ts`.
  - OS sandbox profiles: `src/engine/os-sandbox.ts`. Process wrapping: `src/steps/process.ts`.
  - Allowed commands: `src/agents/command-allow.ts`; `src/agents/shell-note.ts` tells the model which
    commands it may use.
  - Resume: the CLI's own session id.
  - Cost: shown as an estimate at API prices (USER_GUIDE, "What the dollar amounts mean").
  - Both CLIs already accept an API key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`). Per-token billing
    therefore exists today, with no new code. Not checked online in this run.
- **API path.** The API reviewer (#1395) runs a multi-turn tool loop with a turn limit
  (`src/steps/api.ts`, `maxTurns`). Its step runner is `src/agents/api-step.ts`. Its only tools are
  `read_file` and `list_files` (`src/steps/api-tools.ts`), so it is read-only. The key is read only in
  the server process (`docs/THREAT_MODEL.md`, "API reviewer (#1629)"). The coder role refuses `api:`
  (`API_CODER_REFUSED` in `src/config.ts`).

## The options

| Option | What it is |
|---|---|
| Claude library | The Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`). Not checked online in this run. |
| Claude own loop | Our loop on the Anthropic Messages API, extending `src/steps/api.ts`. |
| OpenAI library | The OpenAI Agents SDK (`@openai/agents`). Not checked online in this run. |
| OpenAI own loop | Our loop on the OpenAI Responses or Chat API, extending `src/steps/api.ts`. |

An own loop would add `write_file`, `edit_file` and `run_command` to `src/steps/api-tools.ts`.

## New packages

| Option | Packages |
|---|---|
| Claude library | One new package. As far as remembered it drives the same Claude Code runtime we already run, so it adds a dependency and little the CLI with a key does not give. Not checked online in this run. |
| Claude own loop | None, if the existing API client code is reused. |
| OpenAI library | One new package, plus what it pulls in. Not checked online in this run. |
| OpenAI own loop | None, if the existing API client code is reused. |

Any new package needs an exception to the "no new dependencies" rule.

## Sandbox

| Option | Sandbox |
|---|---|
| Claude library | The library may bring its own permission and sandbox settings. How they fit `src/engine/os-sandbox.ts` cannot be answered here: not tried, no network. |
| Claude own loop | Ours. `run_command` runs under `src/engine/os-sandbox.ts` via `src/steps/process.ts`. File tools are limited to the workspace by path checks that we write and test. |
| OpenAI library | The library gives a loop and tool calling. Sandbox, shell tool and path limits are still ours to write. |
| OpenAI own loop | Same as the Claude own loop. |

## Allowed commands

| Option | Allowed commands |
|---|---|
| Claude library | Library permission rules would have to be mapped to `src/agents/command-allow.ts`. Whether that maps cleanly cannot be answered here: not tried. |
| Claude own loop | `run_command` checks `src/agents/command-allow.ts` itself, before it starts anything. |
| OpenAI library | Ours to write: the allow-list check goes inside our own shell tool. |
| OpenAI own loop | Same as the Claude own loop. |

## Resume

| Option | Resume |
|---|---|
| Claude library | The library may offer its own sessions. Where it stores them and whether a run folder can hold them cannot be answered here: not tried. |
| Claude own loop | One design: store the message history in the run folder and replay it. It needs a new run-file format, so it has a compatibility cost for old and new versions side by side. |
| OpenAI library | The library may offer session storage. Not tried, so not answered. Otherwise as the own loop. |
| OpenAI own loop | Same as the Claude own loop. |

Replaying a history is one possible design, not the only one.

## Cost compared with the command-line tools

- The CLIs run on a subscription (a Claude plan, a ChatGPT plan), with plan limits. The API path
  turns that use into per-token billing.
- **No cost advantage has been shown.** Total cost cannot be worked out here. It needs checked prices
  and comparable workloads, because token use, retries and tool calls differ between loops. Current
  prices were not checked online in this run.
- The figure to compare with is the Foundry's recorded per-run estimate at API prices.
- A CLI with an API key already gives per-token billing without a new coding path.

## Terms

- **Anthropic.** API use falls under the commercial terms; a subscription login falls under the
  consumer plan terms. Whether a subscription login may be used inside a third-party agent built on
  the library must be checked. Not checked online in this run.
- **OpenAI.** API use falls under the API and services terms; a ChatGPT login falls under the consumer
  terms. The same open question applies. Not checked online in this run.
- Both are a reading of the public terms, not legal advice. A person checks this.

## Safety

The issue's four points, checked against all four options:

| Point | Library options | Own loop options |
|---|---|---|
| Tests use a fake local API server | Possible only if the library accepts a base URL; not tried. | Yes: the loop calls a base URL we set, like the reviewer's tests. |
| The key never appears in a response, a log, a run file or the environment of a command the model starts | We would have to prove the library does not log it or pass it on; not tried. | Yes, by design: the key stays in the server process, as for the reviewer, and `run_command` gets a clean environment. |
| Model output never goes into a shell command | The library's shell tool must be replaced or checked; not tried. | Yes: `run_command` takes argv and never goes through a shell. |
| With nothing set, installs behave as before | Yes if the path is off by default. | Yes if the path is off by default. |

## What could not be answered

- Current package names, versions, prices and terms: no network in this step.
- Whether a library's sandbox, permissions and sessions fit ours: not tried.
- Total cost: needs verified prices and comparable workloads.

## Choice

**Do not build it.**

- No benefit has been shown. The CLIs already accept an API key.
- A second coding path adds packages or a loop, a sandbox and an allow-list we would own, a possible
  new resume format and more security surface.

Reopen the question if a CLI stops accepting an API key, if a provider has no CLI, or if a vendor's
terms forbid automated use of its CLI. These conditions are a suggestion, not settled by the issue.
