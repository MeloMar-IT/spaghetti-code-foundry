# Writing Spaghetti Code Foundry flows — reference for AI assistants

> **For people:** give this whole file to any AI assistant (ChatGPT, Claude, Gemini, a local
> model…), then describe the flow you want. Print it with `scf flow-guide`, or copy it from
> `docs/FLOW_AUTHORING.md`. Save the answer as `<repo>/.claude-factory/flows/<name>.yaml` (or
> `~/.spaghetti-code-foundry/flows/` for all repositories) and check it with
> `scf validate <name>.yaml`. The **Draft flow with Claude** button in the UI uses this same
> file.
>
> **For the AI assistant:** everything below is the complete, exact format. Follow it strictly.

## What you are writing

Spaghetti Code Foundry runs **flows**: YAML files describing a pipeline of steps that is executed
headlessly on the user's machine, against a git repository. Steps are:

- **agent steps** (`type: claude`) — run a coding agent (Claude Code, OpenAI's Codex CLI, or GitHub Copilot CLI)
  with a prompt, in the run's workspace. The agent can read and edit files.
- **shell steps** (`type: shell`) — run a shell command (`sh -c`) in the workspace. Exit code 0
  is success.
- **approval steps** — pause until a human approves or rejects.
- **parallel steps** — run a few agent/shell steps at the same time.
- **flow steps** — run another flow inline.

Steps run top to bottom. Jumps (`on_success`, `on_failure`, `routes`) make loops and branches.

## Your answer

Reply with **only** the complete flow as YAML in one ```` ```yaml ```` code fence — no other text,
unless the user asks for an explanation. Use **only** the fields listed here; unknown fields
make the flow invalid.

## Top-level fields

```yaml
name: my-flow                 # required; short, kebab-case; usually the file name
description: one line shown in the UI
workspace: worktree           # worktree (default) | inplace | empty — see below
one_per_repo: true            # optional: only one run of this flow (and other such flows) per repo at a time;
                              #   set it for flows that change code, leave it out for read-only flows
defaults:                     # optional, apply to every agent step unless the step overrides them
  model: claude-sonnet-5-5
  agent: claude               # claude | codex | copilot
  provider: anthropic
  agent_role: coder           # coder | reviewer: the agent set for that role in the config
  effort: high                # low | medium | high | xhigh | max
  permission_mode: acceptEdits
  allowed_tools: [Read, Edit, Write, Glob, Grep, "Bash(npm *)"]
  max_visits: 5
  timeout_sec: 1800
  max_budget_usd: 5           # per agent step
limits:
  max_cost_usd: 20            # optional: the whole run stops when it has cost this much
sandbox:                      # optional
  claude: false               # true = agents' shell commands may only write inside the workspace
  docker_image: node:22       # image for shell steps with `sandbox: true`
skills:                       # optional: how the run gets its skills; see "Skills" below
  mode: planned               # planned (default) | explicit | off  (recorded is reserved)
  ids: [rest-openapi]         # only with mode: explicit
plugins: [jira-plugin.js]     # optional: loaded plugins this flow needs, by the name `scf plugins` shows; a run container's proxy lets through their declared hosts (`needs.hosts`)
vars:                         # optional: variables with defaults; the user can override them per run
  test_cmd: npm test
var_info: {...}               # optional: describes the variables for forms (label, help, kind, range); a watcher save is checked against it, a run is not
publish: {...}                # optional: publish the flow to users — leave it out unless asked; see below
steps: [...]                  # required, at least one
```

**workspace**

| Value | The run works in… | Use for |
|---|---|---|
| `worktree` | a fresh git worktree + branch of the local repository | almost everything (the default) |
| `inplace` | the repository itself | rarely; changes land directly in the user's checkout |
| `empty` | an empty directory | flows that clone something themselves (e.g. `gh repo clone`) |

## Describing variables

`vars` gives each variable its default. `var_info` describes the same variables so that a form can show a proper field for each one. It is optional, and a flow without it loads and runs as before.

```yaml
name: test-only
description: Runs the project's tests
vars:
  test_cmd: npm test
  test_slots: 2
  reuse_test_results: "yes"
  review_twice_above_risk: "off"
var_info:
  test_cmd:
    label: Test command
    help: Use auto to find the command from the project files, or type the command that tests the project.
    kind: text
  test_slots:
    label: Parallel test runs
    help: How many test runs may run at the same time on this machine.
    kind: number
    min: 0
  reuse_test_results: {label: Reuse test results, help: "Skip a test run when the same code was already tested.", kind: yes_no}
  review_twice_above_risk: {label: Review twice above risk, help: "Use off, or a risk score from 0 to 100. A plan above that score gets a second review.", kind: text}
steps:
  - id: test
    type: shell
    run: "{{vars.test_cmd}}"
```

Each entry is keyed by a variable name in `vars`:

| Key | Meaning |
|---|---|
| `label` | The name of the field, up to 80 characters |
| `help` | One sentence under the field, up to 300 characters |
| `kind` | `number`, `yes_no`, `text` (the default), `list` or `choice` |
| `min`, `max` | Range of a `number` (both optional) |
| `choices` | The allowed values of a `choice` (1 to 50, no duplicates) |
| `separator` | For a `list`: how its items are written in the text: `comma` (the default), `space` or `line` |
| `set_by_run` | `true` for a variable the run sets itself (such as `github_repo` or `issue`): no form shows it |

| Kind | Default must be | Notes |
|---|---|---|
| `number` | a number, within `min` and `max` | |
| `yes_no` | `yes` or `no` | |
| `text` | any text | Use it for a value that takes two forms, such as `off` or a number. Say both in `help`. |
| `list` | the items, written with the `separator` | The list is still stored as text. |
| `choice` | one of `choices` | `choices` is required |

The flow is refused when it is saved if:

- a `var_info` entry names a variable that is not in `vars` (the error names it);
- `min` or `max` is used on a kind other than `number`, `choices` on a kind other than `choice`, or `separator` on a kind other than `list`;
- `min` is above `max`, or a choice is listed twice;
- the default in `vars` does not fit its own entry.

A run is **not** checked against `var_info`. Values from `scf run --var` and from `.claude-factory/config.yaml` are accepted, even if they do not fit. Saving a watcher is checked: see "Your flow in a watcher". A watcher saved earlier still loads and runs. `GET /api/flows/<name>` returns `var_info` with the flow (`{}` when it has none).

## Your flow in a watcher

A watcher of a repository (the Watchers page, or `scf watch`) can run your flow. What you write in `var_info` and `vars` decides what the admin sees and what is refused.

**The form.** The watcher form shows one field for each variable described in `var_info`. A field left at its default is not stored. Variables without a `var_info` entry go in "Variables for each run". **Quick setup** (Careful / Normal / Fast) is shown only for the `issues` source with the `issue-gitflow` flow; for your own flow the admin uses **Advanced settings**.

**Checked when it is saved.** The watcher's `vars` are checked against `var_info`. A problem has the path `vars.<name>` and says how to fix it:

- `number`: must be a number, within `min` and `max`;
- `yes_no`: must be `yes` or `no`;
- `choice`: must be one of `choices`;
- `text` and `list`: any text;
- a variable with `set_by_run` and a variable with no `var_info` entry are not checked.

`scf watch --preview` prints each variable against the flow's default, and the problems the save would give, without saving or starting anything. The preview reports a flow that cannot be loaded. A confirmed save of such a watcher is refused; switching a watcher off (`enabled: false` alone) is always allowed. A plain `scf watch` leaves a flow that cannot be loaded to the run.

**The test command.** When `test_cmd` names vitest, jest, pytest or a package script and the Foundry cannot read it, the save is refused if `quick_test_cmd` is `auto` or test lanes are on. Lanes count as on when `test_lanes` and `test_sizes` are missing (pytest has no lanes). If your flow does not use lanes, declare `test_lanes: "no"` in `vars`, and give `quick_test_cmd` as a command or `off`.

**Who may change a variable.** The controller (an optional helper that tunes watcher settings) sorts settings by name into tiers:

- Tier 1: may be changed within a safe range and within its limits, while the controller is switched on: `test_slots`, `large_test_slots`, `test_silence_minutes`, `test_limit_small_sec`, `test_limit_medium_sec`, `test_limit_large_sec`, `test_file_budget_sec`, `verify_timeout_min` and `release_pr_waits`.
- Tier 2: needs an admin's approval of the exact preview. Examples are `test_lanes`, `test_sizes` and `reuse_test_results`.
- Tier 3: never changed. This holds for commands, gates, branches and secrets, and for every name that has no entry.

Use a tier-1 or tier-2 name only for the same meaning. A name you invent is tier 3, so the controller leaves it alone.

**Step measures.** `scf monitor steps`, `scf monitor changes` and the Trends page group their numbers by flow name and step id. Renaming a step starts a new line, and a before/after comparison uses only the steps that exist in both. Keep step ids stable.

## Step fields (every type)

| Field | Meaning |
|---|---|
| `id` | **Required**, unique. Starts with a letter; letters, digits, `_`, `-`. Not `next`, `end`, `fail`, `stop`. |
| `type` | **Required**: `claude` \| `shell` \| `approval` \| `parallel` \| `flow` |
| `description` | Shown in the UI |
| `on_success` | Where to go when the step succeeds: a step id, `next` (default), `end`, `fail` or `stop` |
| `on_failure` | Where to go when it fails: a step id, `next`, `end`, `fail` (default) or `stop` |
| `routes` | List of `{if: <regex>, goto: <target>}`. On success, the first regex that matches the output decides where to go (checked before `on_success`). Regexes are multi-line: `^` and `$` match at line starts/ends. |
| `pass_if` | Regex the output must match, or the step counts as failed |
| `fail_if` | Regex; if the output matches, the step counts as failed |
| `jump_only` | `true` = skipped when running top to bottom; only reached by a jump (handlers, fix steps) |
| `max_visits` | How often this step may run in one run (loop guard; default 5). Exceeding it fails the run. |
| `timeout_sec` | Kill the step after this many seconds |
| `resume_from` | For a step that stops the run: when the run is resumed, restart at this step instead |

**Targets:** `next` = the following step (skipping `jump_only` steps) · `end` = the run succeeds ·
`fail` = the run fails · `stop` = the run stops as *stopped* (waits for a human; they can resume it).

A failed `shell` step with no `on_failure` of its own is tried again by itself (see the User Guide); set `on_failure: fail` to make it run once. A step whose `on_failure` names another step is tried again only after a brief outage (a `503`, a reset connection): twice, after 1 and 3 minutes, before the named step runs. Its other failures go to that step at once. The reserved targets `next`, `end`, `fail` and `stop` never retry an outage.

**Warnings.** `scf validate` and the flow editor also warn about things that still run but are
probably wrong: a step nothing reaches, a loop with no `max_visits` on any of its steps (and no
`defaults.max_visits`), a `{{vars.<name>}}` or `$FACTORY_VAR_<NAME>` that is not declared in `vars`
and is not set by the run (such as `github_repo` or `issue`), and a `jump_only` step that nothing
points at. A broken target is an error instead. A warning never stops the flow from loading, saving
or running, so fix it when it is a mistake and leave it when it is on purpose.

## Step types

### `claude` — an agent step

```yaml
- id: implement
  type: claude
  prompt: |                         # required
    Implement this: {{task}}
    Add tests. Do not commit.
  model: claude-sonnet-5-5          # optional; see "Models" below
  agent: codex                      # optional: claude (default), codex or copilot
  provider: ollama                  # optional: a provider name (anthropic, openai, ollama, lmstudio, or the user's own)
  agent_role: reviewer              # optional: coder or reviewer; takes the model set in config.yaml (roles.*) unless model, agent or provider is set
  skip_if_signed_out: true          # optional: when the agent is signed out, fail the step (follow on_failure) instead of pausing
  effort: high                      # optional: low | medium | high | xhigh | max
  system_prompt: You are a careful senior engineer.   # optional, appended to the agent's system prompt
  permission_mode: acceptEdits      # optional: acceptEdits | auto | bypassPermissions | default | dontAsk | plan
  allowed_tools: [Read, Edit, Write, Glob, Grep, "Bash(npm test*)"]   # optional
  allow_commands: [images, project_scripts, read_only]   # optional; extra commands for a step that can write
  resume: plan                      # optional: continue the session of an earlier claude step (by id)
  max_budget_usd: 3                 # optional: stop this step at this cost
  on_no_result: check               # optional: where to go when the agent ends without a result (a step id)
  sandbox: true                     # optional: agent's shell commands may only write inside the workspace
  skill_role: reviewer              # optional: give this read-only step compact review checks from the run's skills (coder is the default)
  skills: selected                  # optional: catalog | selected (default) | off; see "Skills" below
  repo_ops: [commit, status]        # optional: repository operations the agent may ask the engine for (clone, fetch, branch, commit, push, pull-request, status)
  connectors: [jira]                # optional: approved MCP connectors this step may use; the workspace or the watcher must allow them too
```

- `on_no_result`: where to go when the agent ends without a result (no result event, or out of time).
  Other failures follow `on_failure`.
- `connectors`: approved connector ids (from `config.yaml`) this `claude` step may use. A step gets a
  connector only when it names it **and** its workspace or its watcher allows it; the default is none.
  Give a unique list of ids, at most 50. An id that is not in the approved list is a load error
  (`steps.<i>.connectors.<j>: unknown connector "…"`), and the run does not start. An id that is approved
  but not allowed for the run stops the step with `[connector-unavailable]` before any agent starts.
  Only `claude` steps may name connectors. Read tools are granted by default; write tools are granted
  only when the declared tool profile allows `mcp` calls to them. The granted ids are on the step
  record as `connectors` (and in `skills.grant`). The session loads only the granted connectors; no
  other MCP server is loaded. A step whose agent cannot hold the grant (Copilot, a stdio connector, a
  Codex grant of some tools only) is refused before the agent starts; see the user guide.
- `repo_ops`: the agent may ask the engine for these repository operations; the agent never runs
  them with a credential itself. Give a unique list of names from `clone`, `fetch`, `branch`,
  `commit`, `push`, `pull-request`, `status`. Not on a reviewer step or a step listed in a `parallel` step.
  A request for an operation that the step does not list is refused, and the step fails.
- **The request file.** A step with `repo_ops` gets `$FACTORY_REPO_REQUESTS` (and `$SCF_REPO_REQUESTS`),
  a file in the run's folder. The agent appends one JSON object per line, for example:

  ```text
  {"op":"commit","message":"Add the parser tests"}
  {"op":"status"}
  ```

  Fields: `branch` (fetch, push), `name` and `from` (branch), `message` (commit), `head`, `base`,
  `title`, `body` and `draft` (pull-request). Unknown fields are refused. A request never names a
  repository, URL or remote: the target is always the run's repository. The file is removed before
  every try, so only the last try's requests count.
- **Shell steps on a plugin code platform.** A shell step with `repo_access: true` on a repository whose code
  platform a plugin supplies gets `$FACTORY_CODE_PLATFORM` (the platform's name) and `$FACTORY_PLATFORM_REQUESTS`,
  a folder that only this step can use. Only `story pr-open`, `pr-merge`, `pr-checks`, `pr-reviews`,
  `pr-comment` (without `--marker`) and `ci-last` work there; `ci-failed-run`, `ci-run` and `ci-failed-log`
  exit with an error, and every other `pr-` and `ci-` command does too. They fail in a step that runs in a Docker image or a run
  container, because the folder is not shared with it.
- **Sign-in on a code platform host (#2007).** When the repository is on a host listed under `code_platform_hosts`, a step with
  `repo_access: true` signs in only with its owner's `https-token` or `ssh-deploy-key` record on that host, and always runs isolated.
  It gets no `GH_TOKEN`. A step with `sign: true` or in a run with containers on is refused; a Docker-image step with the host's
  CA file is refused too. See the user guide, "Runs on a plugin code platform host".
- **When requests run.** After the final try, only when the step has succeeded (its checks included).
  The engine reads the file once, at most 64 KiB and 20 requests, and only a plain file. It carries
  out the requests in order and stops at the first one that does not succeed: the step fails and the
  later requests are not carried out. A line that is not JSON is `invalid-request`. A policy denial ends the run.
- **Results.** Each result is logged and added to the step output under `## Repository operations`.
  A step with no `repo_ops` ignores any file in the run's folder.
- The step **output** is the agent's final answer. It succeeds unless the agent errors (or
  `pass_if`/`fail_if` say otherwise).
- **Read-only steps** (plan, review): `permission_mode: dontAsk` with
  `allowed_tools: [Read, Glob, Grep]` — the agent can then only read.
- **Editing steps**: `permission_mode: acceptEdits` and the tools it needs, e.g. `Edit`, `Write`,
  `Bash(npm test*)`. `Bash(git push*)` is never allowed — pushing is a shell step.
- **`allow_commands`** (optional, claude steps): a list of named command sets the step may run on top of its
  tools. The values are `images` (magick, sips, cwebp, dwebp, pngquant, qlmanage -t: only the installed ones,
  only through the image gate, workspace paths only) and `project_scripts` (the build and test scripts of the
  repository's `package.json`) and `read_only` (read-only `git` and `gh` checks: `git log`, `show`, `diff`, `status`,
  `rev-parse`, `ls-remote origin`, `branch -r`; `gh run list`, `run view`, `pr view`, `issue view`, `api` GET only;
  `git log`/`show`/`diff` refuse `--output` and `--ext-diff`; a gate refusal is logged and the run goes on unless the
  step's marker says it blocked the work). Each value at most once; the list is not empty. It is refused on a reviewer step
  and on a read-only step (`dontAsk` or `plan`), because only a step that can write may use it. With a declared
  tool profile the sets add nothing. A refused command that blocked the step stops the run once, as needs you; see
  "What agent steps may run" in the user guide.
- `resume: <id>` continues that step's conversation: the agent already knows the code, so fix
  and follow-up steps are cheaper and better. Only resume steps of the **same agent**.
- To make routing reliable, tell the agent to **end with a fixed line**, e.g.
  `End with exactly one line: VERDICT: APPROVE or VERDICT: CHANGES`, and route on it:
  `routes: [{if: "^VERDICT: APPROVE\\s*$", goto: docs}]`.

**Models**

| Spec | Means |
|---|---|
| `claude-opus-5-5` / `opus` | Claude Opus — best for planning, architecture, hard reviews |
| `claude-sonnet-5-5` / `sonnet` | Claude Sonnet — the default choice for coding |
| `haiku` | Claude Haiku — cheap, for simple summaries/classification |
| `codex` | The Codex CLI with its default model (often used as an independent second reviewer) |
| `codex:gpt-5` | Codex with a specific model |
| `ollama:qwen3-coder` | Claude Code on a local Ollama model |
| `codex:ollama:gpt-oss:20b` | Codex on a local Ollama model |
| `copilot` | GitHub Copilot CLI with its default model |
| `copilot:gpt-5` | Copilot with a specific model (`copilot:github:gpt-5` names the provider too) |

Leave `model` out to use the flow default / the user's routing rules.

**GitHub Copilot steps (`agent: copilot`): limits of this version.**

- Copilot needs the Copilot CLI installed and a stored token (`scf auth set-copilot-token`, see the user guide). Without a token the step waits as signed out, or with `skip_if_signed_out: true` it fails and follows `on_failure`.
- A Copilot step is refused before it starts in a user's or team's run, in a run container, with `repo_ops`, and with `sandbox: true`.
- A Copilot step with a `Bash` rule in `allowed_tools` (its own or the flow's `defaults`), or with `allow_commands`, is refused before it starts, and the run says why. Such a step must run on `claude` or `codex`, or drop those rules. Copilot never gets `--allow-all`.
- Copilot runs no shell commands and no MCP tools. Its file tools are limited by operation (a reviewer step cannot write), and it has no sandbox of its own.
- `COPILOT_*` settings in a flow are ignored; the run log names them. The Copilot token is removed from any file in the step's `copilot-home` that holds it.
- `effort` is not passed; the run log says so. No cost or token counts are recorded; premium requests are logged.
- `resume:` continues the session of an earlier Copilot step in the same run. When that session cannot be continued (it is gone, the earlier step kept no session id, or this step has `skills: off` or `catalog`), the step fails with the reason and starts no new session. A step that goes on after its own time limit starts a new session only when the old one is gone.
- Resuming a step that ran on another agent, or on the `else` model of a routing rule, gives the earlier answer as context, as for other agents.

### `shell` — a command

```yaml
- id: test
  type: shell
  run: "{{vars.test_cmd}}"          # required; runs with sh -c in the workspace; exit 0 = success
  sandbox: true                     # optional: run inside Docker (flow sandbox.docker_image)
```

The output is stdout + stderr (long output is trimmed to the end).

```yaml
- id: push
  type: shell
  repo_access: true                 # this step talks to the repository's host (gh, git clone/fetch/pull/push/ls-remote)
  run: git push -q -u origin HEAD
```

```yaml
- id: tag
  type: shell
  sign: true                        # commits and tags of this step are signed with the repository's signing key
  run: git tag -a -m "v1" v1
```

- `sign: true` is only for shell steps. It cannot be combined with `sandbox: true` and the step cannot be listed in a `parallel` step. The step gets `FACTORY_SIGNING=on` only when it signs; other steps never see the key.
- A sign step that makes a commit with `git commit-tree` passes `${FACTORY_SIGNING:+-S}`, so the commit is signed when signing is on and unsigned when it is not. A step that merges or runs `git tag -a` is also marked `sign: true`.
- When the repository requires signed commits, a sign step gets `FACTORY_REQUIRE_SIGNED=yes` (and `SCF_REQUIRE_SIGNED=yes`). The built-in merge steps use it to refuse a merge whose commits are not signed by an allowed signer, printing `UNSIGNED:`. Other steps never see it.

```yaml
- id: commit_signed
  type: shell
  sign: true                        # the commit is signed when the repository has a signing key
  run: 'git commit-tree ${FACTORY_SIGNING:+-S} "HEAD^{tree}" -p HEAD -m "Merge"'
```

- A sign step never runs the project's tests (`test-slot`). Put the tests in a later step: that step never sees the key.

```yaml
- id: tests
  type: shell
  github_tests: unless_quick        # a test step: GitHub's answer first (true, or unless_quick); see below
  run: "{{vars.test_cmd}}"
```

- Set `repo_access: true` on every shell step that calls `gh`, uses the remote with git (`clone`,
  `fetch`, `pull`, `push`, `ls-remote`), or calls a helper script that does.
- Only shell steps have it.
- Never set it on a step that runs the project's tests or build. Split a step that does both.
- To test on GitHub instead of here, give the test step `github_tests: true` (or `github_tests: unless_quick`: only when no `quick_test_cmd` is set), not `repo_access`. Before such a step the engine runs `node "$FACTORY_TOOLS/github-ci.mjs" run "{{run.dir}}"` as a trusted step with the sign-in, which writes `github-tests.json` into the run folder; the test step reads it with `node "$FACTORY_TOOLS/github-ci.mjs" verdict "{{run.dir}}"` (exit 0 passed on GitHub, 1 failed, 2 no answer: run the tests here). The flow variable `github_tests: no` turns it off. See the test steps of `issue-gitflow`.
- A step with it cannot have `sandbox: true` and cannot be listed in a `parallel` step.
- In a run with an owner, a marked step signs in with the stored sign-in of the repository named by
  `github_repo`: a token (`GH_TOKEN` for `gh`, a credential helper for git), a deploy key (git over
  ssh only, no `GH_TOKEN`; a step that calls `gh` by name fails) or the GitHub App (a new token for
  this step, which must finish within one hour). `$FACTORY_REPO_URL` is the stored address.
  Steps without the flag and agent steps never get it. Call `gh` by name, not by its full path.
- A failed sign-in ends the run: `on_failure` is not followed. A refusal on stderr fails the step
  even if the script goes on, so a call you tolerate on purpose must send its error output to
  `/dev/null`.
- To test one shell step alone, run `scf test-step <flow> <step-id>` (with `--var`, `--out`, `--fake-bin`,
  `--expect-exit`, `--expect-file`, `--expect-run-file`). It refuses a step that is not a shell step. The
  step sees the same `FACTORY_*` variables as in a run, so read untrusted values from them there too.

### `approval` — wait for a human

```yaml
- id: approve
  type: approval
  message: "Push the changes for {{vars.github_repo}}?"   # required
  on_failure: stop                  # a rejection goes to on_failure (default: fail)
```

Approved → `on_success`. Rejected → `on_failure`. The output is "approved by X: note" /
"rejected by X: note". Not allowed inside sub-flows.

With `outside`, a gate that a plugin supplies (`api.outsideGate`) answers instead of a person:

```yaml
- id: scan_gate
  type: approval
  message: "Is the scan clean?"
  outside:
    gate: scanner                   # the name the plugin gave its gate
    wait_for: checks                # checks | approval: what the gate is asked for
    every_sec: 30                   # ask again after this many seconds (5 to 3600, default 30)
    wait_sec: 3600                  # give up after this many seconds (10 to 86400, default 3600)
  on_failure: fix_findings          # without it, a refusal stops the run
```

The gate is asked at once, then every `every_sec`. Passed → `on_success`. Refused → `on_failure`, or the run
stops with `stopped by plugin <name>: <reason>` and a resume asks again. No gate, three failed calls in a row
or no decision within `wait_sec` also stop the run.

`outside.gate` may also be exactly `{{vars.<name>}}`, so the repository's setting names the gate (the built-in
flows use `{{vars.merge_approval_gate}}`; an empty setting means the step is skipped by its own shell step, so
the gate is never asked). With `exact_commit: true` (#1722) the request carries the facts of the change, and
a yes counts only for the commit the request names (see [Outside gates](PLUGIN_API.md#outside-gates)). The
built-in merge approvals are `approval` steps with `wait_for: approval`, `exact_commit: true` and
`wait_sec: 86400`.

### `parallel` — run steps at the same time

```yaml
- id: checks
  type: parallel
  steps: [lint, unit_tests]         # ids of claude or shell steps (at least 2), usually jump_only
- id: lint
  type: shell
  jump_only: true
  run: npm run lint
- id: unit_tests
  type: shell
  jump_only: true
  run: npm test
```

Succeeds when all of them succeed.

### `flow` — run another flow inline

```yaml
- id: release_checks
  type: flow
  flow: release-check               # a flow name
  vars: {test_cmd: "{{vars.test_cmd}}"}
```

Runs in the same workspace. May not contain approval steps.

## Skills

Skills are optional. Leave the fields out and the flow works as before: a plan gate asks for skills and the run locks them.

**Flow `skills.mode`**

| Mode | What happens |
|---|---|
| `planned` | The default. The skills come from the request of the plan gate. |
| `explicit` | The skills are the `ids` you list. They are checked when the run starts, under the same policy as a planned request, and locked at the first agent step. No plan gate is needed; a `SKILL_REQUEST` line of a plan gate is ignored. |
| `off` | No check, no lock and no skill block for the run. This also skips the administrator's `skills.selection.include`. The log says so once. |
| `recorded` | Reserved. It is accepted and runs like `planned` for now. |

- `ids` is required for `explicit` and not allowed for the other modes. Ids are lower-case slugs, not repeated, at most 20.
- Only the top flow decides; the `skills` field of a sub-flow is ignored.

**Step `skills`** (`claude` steps only)

| Value | What happens |
|---|---|
| `selected` | The step gets the locked skills. This is the default. |
| `catalog` | A planner step: it gets the skill catalogue before its prompt and no skill block. The step must be read-only. The lock is still verified. |
| `off` | This session gets no skill block. The lock is still verified. A step with `skills: off` always starts a new session: it does not resume another step's session, because that one may hold a skill block. |

Step `skills` cannot be set together with `skill_role: reviewer`.

```yaml
name: rest-change
steps:
  - id: implement
    type: claude
    prompt: "Implement this: {{task}}"
skills:
  mode: explicit
  ids: [rest-openapi]
```

```yaml
- id: summary
  type: claude
  prompt: Summarise the change in three lines.
  skills: off
```

### Skills in your own flow

- **No skill fields:** the flow works as before.
- **`mode: explicit` with `ids`:** the normal choice for your own flow. The ids are checked when the run starts and locked at the first agent step.
- **`mode: off`:** for a flow that must never get skills.
- **`mode: planned`:** only does something when the flow has the plan gate of the shipped flows: a top-level shell step with the id `risk_gate` or `post_plan` that runs the `skill-request` check, whose plan ends with a `SKILL_REQUEST` line. Copy the check command of a shipped flow and print its checked request in the output of the gate. A matching id and a request line are not enough. Copy a shipped flow for this.

```yaml
name: typed-change
steps:
  - id: implement
    type: claude
    prompt: "Implement this: {{task}}"
  - id: review
    type: claude
    skill_role: reviewer
    permission_mode: dontAsk
    allowed_tools:
      - Read
      - Glob
      - Grep
    prompt: Review the change in this repository. Do not change files.
  - id: summary
    type: claude
    prompt: Summarise the change in three lines.
    skills: off
skills:
  mode: explicit
  ids: [typescript]
```

With the default policy, ids that are not installed or not pinned stop the run at its start with `skills not resolved: …`; `skills.unresolved` can allow a warning for low-risk skills (see "Missing and conflicting skills" in the user guide). A skill never grants tools. See "Automatic skills" in `docs/USER_GUIDE.md`.

## Publishing a flow to users

Only when the person asks for it. A `publish:` section lets people with the role `user` start the
flow and fill in some of its variables:

```yaml
name: ask-a-question
description: Answers a question about the code
workspace: worktree
vars:
  topic: ""
  test_cmd: npm test
publish:
  enabled: true
  name: Ask about the code        # optional: what users see; falls back to name
  description: Answers a question about this repository
  vars:                           # each key must be a variable above; leave out the ones to hide
    topic:
      mode: input                 # the user fills it in
      label: Topic
      help: What should the answer be about?
      required: true
      default: ""
    test_cmd:
      mode: fixed                 # shown to the user, cannot be changed
steps:
  - id: answer
    type: shell
    run: echo "Topic is $FACTORY_VAR_TOPIC"
```

- Modes: `hidden` (same as leaving the variable out), `fixed` (`label`, `help`) and `input`
  (`label`, `help`, `default`, `required`).
- Never write `version`; the server sets it when the flow is saved.
- A published flow (`enabled: true`) cannot have `type: flow` steps.
- Names of inputs use letters, digits, `_` and `-`, and must not give the same environment name as
  another variable (`foo-bar` and `foo_bar` do).
- In a shell step read an input as `$FACTORY_VAR_NAME`, never as `{{vars.name}}`.
- The `message` of an approval step is shown to users. In a published flow it may only use
  `{{task}}`, `{{vars.<name>}}` of a `fixed` or `input` variable (or `github_repo` or `issue`) and
  `{{steps.<id>.output}}`. `{{vars}}`, `{{workdir}}`, `{{run.*}}`, `{{learnings}}` and other step
  fields are refused.

### Security rules for published flows

A user steers a published flow with text, so treat every input as untrusted. The schema refuses
the first two problems when you save; the rest is up to you.

- Never paste user text into a shell command. A flow with a user input is refused when a shell
  `run` has `{{vars.<input>}}` or a bare `{{vars}}`. Read `"$FACTORY_VAR_NAME"` and
  `"$FACTORY_TASK"` instead, always quoted.
- `agent_env` as an input (`mode: input`) is refused: a user could set `NODE_OPTIONS`, `DYLD_*` or
  `BASH_ENV` for agent steps. Also do not publish `test_cmd` as an input, and never `eval` or
  `sh -c` a value users fill in.
- For users' repositories use `workspace: empty` and clone in a `repo_access` step. `worktree` is a
  branch of the server's own folder, so it is refused for users, like `inplace`: the API answers
  403, the flow is not listed, and a user's run of it fails before any step. Only admins (and runs
  without an owner) can use `worktree` and `inplace`.
- Give agent steps only the tools they need. The task and the issue text are untrusted
  instructions.
- Keep secrets out of `vars`. Hidden variables are not secret from the run itself.

See `docs/THREAT_MODEL.md` for what is protected and what is still open.

## Outputs

A step may write `outputs.json` in the run folder (`{{run.dir}}`): a JSON object of short string values, with keys of lowercase letters, digits and `_` (at most 20 keys, 2,000 characters a value, 64 KB in all). The engine copies it into `run.json` as `outputs`. Keys that are not set stay as they were. The built-in `pull_request` output is the URL of the pull request a run opened or found: the `open-pr` block and the daily release's `release_pr` step record it with `node "$FACTORY_TOOLS/pr-output" "{{run.dir}}" "$url" || true`. The tool takes the last non-empty line of the URL, accepts only a `https://github.com/<owner>/<repo>/pull/<number>` address, and always exits 0. A problem is printed to stderr as `pr-output: <reason>`, and an existing `outputs.json` that is not valid is left as it was. Use the same call in your own shell step when a later step must know which pull request the run delivers. Report it best-effort, so that a reporting failure does not fail the step.

## Templates and environment variables

In `prompt`, `message` and `vars` values, `{{…}}` placeholders are replaced:

| Placeholder | Value |
|---|---|
| `{{task}}` | The task text the user typed when starting the run, followed (after a resume) by the answers given on the run page, oldest first, under the heading `## Answers to the questions of this run (oldest first)` |
| `{{vars.NAME}}` | A flow variable |
| `{{workdir}}` | The workspace path |
| `{{run.id}}`, `{{run.dir}}`, `{{run.branch}}` | Run id, the run's own folder (for logs/files), the run's branch |
| `{{steps.ID.output}}` | Output of a step that already ran (empty if it hasn't run yet) |
| `{{steps.ID.ok}}`, `{{steps.ID.exit_code}}` | Whether it succeeded; a shell step's exit code |
| `{{learnings}}` | Lessons saved by earlier runs in this repository (may be empty) |
| `{{context.index}}` | Only in the `prompt` of a `claude` step; any other `{{context.…}}` is refused. The list of the run's context files that the step's role may use (`skill_role`, default `coder`): id, kind, address, the read-only file path, bytes and why it was picked, then the sources left out with a reason code. It never holds source text, and the sources are read with the agent's tools. With no context bundle in the run, it is the issue text (`{{steps.pull_ticket.output}}`). A bundle that cannot be used stops the step before the agent starts. |

Use `{{context.index}}` in a prompt that works from the issue, so that the agent gets only the sources its role may use. Keep `system_prompt` free of it: source text is never placed there.

A flow variable named **`agent_env`** is special: its `KEY=value` pairs (separated by `;` or new
lines) are added to the environment of every agent step — e.g. `agent_env: JAVA_HOME=/opt/jdk21`
so the agent can run `./gradlew`. (`PATH`, tokens, `FACTORY_*` and `SCF_*` can't be set this way; in a
run that never uses the machine's login, `GH_*`, `GITHUB_*`, `GIT_*`, `SSH_*`, `XDG_*` and `LC_ALL` are ignored too.)

**Shell `run` may only use `{{vars.*}}`, `{{workdir}}` and `{{run.*}}`** — never `{{task}}` or
`{{steps.*}}` (that text is untrusted and would be a shell-injection risk). In shell steps, use
these environment variables instead (always quote them: `"$FACTORY_TASK"`):

| Variable | Value |
|---|---|
| `$FACTORY_TASK` | The task text, followed by the answers given on the run page under the heading `## Answers to the questions of this run (oldest first)` (also `$SCF_TASK`) |
| `$FACTORY_OUT_<STEP_ID>` | Output of a step; id upper-cased, `-` → `_` (step `run-tests` → `$FACTORY_OUT_RUN_TESTS`) |
| `$FACTORY_VAR_<NAME>` | A flow variable (`github_repo` → `$FACTORY_VAR_GITHUB_REPO`) |
| `$FACTORY_RUN_ID`, `$FACTORY_WORKDIR`, `$FACTORY_BRANCH` | Run id, workspace, branch |
| `$FACTORY_BASE_SHA` | The commit the run started from (`git diff $FACTORY_BASE_SHA` = everything the run changed) |
| `$FACTORY_REPO_URL` | The stored address of the repository; set only in a marked step that uses a stored token, a deploy key or the GitHub App |
| `$FACTORY_TOOLS` | Folder with helper scripts (below) |
| `$FACTORY_NEXT_<REASON>` | The closing "what to do next" sentence for a comment on the issue. `<REASON>` is `QUESTIONS`, `PLANNER_QUESTIONS`, `APPROVE_PLAN`, `APPROVE_SPLIT` or `APPROVAL`; e.g. `$FACTORY_NEXT_APPROVAL` is "It waits for your approval — reply /approve or /reject." The sentence is fixed per reason. Write `"_${FACTORY_NEXT_APPROVAL}_"` with braces when `_` follows |
| `$FACTORY_FIRST_<REASON>`, `$FACTORY_FIRST_NOTHING` | The bold first line of a comment on the issue. `<REASON>` is the same five as above; e.g. `$FACTORY_FIRST_APPROVE_PLAN` is `**What you need to do:** Reply /approve or /reject.` `$FACTORY_FIRST_NOTHING` is for a comment that needs no answer: `**Nothing needed from you** — it is being worked on.` Print it first, then an empty line (`echo "$FACTORY_FIRST_APPROVAL"; echo`), and always quote it because it contains `*`. When the run's watcher answers questions itself (`auto_defaults`), the `QUESTIONS` and `PLANNER_QUESTIONS` lines say that nothing is needed; `$FACTORY_FIRST_PLANNER_QUESTIONS_PERSON` and `$FACTORY_NEXT_PLANNER_QUESTIONS_PERSON` always ask the person, for questions the watcher does not answer |
| `$FACTORY_FIRST_INFO`, `_MERGE_PR`, `_OPEN_PR`, `_START_PARTS`, `_START_CODING`, `_SHIPS`, `_LOOK`, `_MERGE_RELEASE`, `_DRAFT`, `_FIXED`, `_MERGE_BACK` | First lines for comments that report something (plan, result, split, daily report). Also as `$SCF_FIRST_…`. `INFO` is `**Nothing needed from you**`; `MERGE_PR` is `**What you need to do:** Review and merge the pull request.`; `OPEN_PR` is `**What you need to do:** Open a pull request from the branch.`; `START_PARTS` is `**What you need to do:** Start the new issues when you want them built.`; `START_CODING` is `**What you need to do:** Add the code label to start coding.`; `SHIPS` is `**Nothing needed from you** — it goes to main with the release pull request.`; `LOOK` is `**What you need to do:** Look at the changes.`; `MERGE_RELEASE` is `**What you need to do:** Merge the release pull request when you like.`; `DRAFT` is `**Nothing needed from you** — it stays a draft until the checks pass.` Print one first, then an empty line. To choose, set `first="$FACTORY_FIRST_MERGE_PR"` and print `"$first"` |
| `$FACTORY_FIRST_DECIDED` | The bold first line of the comment that reports technical questions the Foundry decided itself (the `post-plan` command of `issue-plan`). It is `**Nothing needed from you** — the Foundry decided these technical questions itself.` Print it first, then an empty line, and always quote it |
| `$FACTORY_FIRST_FIXED`, `$FACTORY_FIRST_MERGE_BACK` | The hotfix report of `issue-gitflow`: `**Nothing needed from you** — the fix is on main and in develop.` and `**What you need to do:** Merge main into develop, because the fix is not there yet.` |
| `$FACTORY_HOTFIX` | `on`, `off` or `other`: whether this run may take the hotfix path. `off`: the **Hotfixes** setting is off. `other`: the flow is not the unchanged built-in `issue-gitflow`. Set by the engine, for every step |
| `$FACTORY_SELF_SHA`, `$FACTORY_SELF_REPO` | The commit the running Foundry's own checkout was at when it started, and its GitHub repository (`owner/name`, lower case). Empty when the Foundry does not run from a git checkout with a GitHub origin |
| `$FACTORY_LEARNINGS_FILE` | File where lessons for this repository are kept |
| `$FACTORY_DECIDE_TECHNICAL` | `1` when the Foundry may decide technical questions itself for this repository, `0` when it must ask every question. On by default; an admin switches it off in the repository's settings. Read when a run starts or resumes. `0` also when the setting cannot be read |

Every `FACTORY_…` variable is also set as `SCF_…` (e.g. `$SCF_TASK`); the built-in flows use `FACTORY_…`.

**Helper scripts** in `$FACTORY_TOOLS`:

| Script | Does |
|---|---|
| `"$FACTORY_TOOLS/detect-commands" test` | Prints the repository's test command (also `build`, `lint`) — use when `test_cmd` is `auto` |
| `"$FACTORY_TOOLS/test-summary" <marker-file>` | Summarises test reports newer than the marker file |
| `"$FACTORY_TOOLS/secret-scan" [range]` | Checks commits for secrets (pushes are always checked anyway) |
| `node "$FACTORY_TOOLS/story" <view\|body\|text\|comments\|foundry-comments>` | Prints the run's story (issue) as the store answers: `view` is JSON, the others are text or JSON lines. Reads `FACTORY_VAR_GITHUB_REPO` and `FACTORY_VAR_ISSUE` |
| `node "$FACTORY_TOOLS/story" comment` | Posts stdin as a comment on the story and prints the link |
| `node "$FACTORY_TOOLS/story" create --title <title> [--label <label>]...` | Creates a story from stdin and prints its address. Built-in blocks use it instead of `gh issue`, so a flow step does not need `gh` for stories |
| `node "$FACTORY_TOOLS/story" <title\|labels\|comments-labels\|plain-text\|authors>` | Prints one part of the run's story (its title, labels, comments and labels, the plain-text read, or the commenters). Reads `FACTORY_VAR_ISSUE` |
| `node "$FACTORY_TOOLS/story" close --reason <completed\|"not planned">` | Closes the run's story and prints gh's output |
| `node "$FACTORY_TOOLS/story" label [--add <label>] [--remove <label>]...` | Changes the story's labels. Give at least one flag; at most one `--add` |
| `node "$FACTORY_TOOLS/story" open-stories --limit <1-1000> [--comments]` | Prints the repository's open stories as JSON |
| `node "$FACTORY_TOOLS/story" pr-find <branch>` / `pr-review-decision <branch>` | Prints the address of the branch's pull request, or its review decision |
| `node "$FACTORY_TOOLS/story" pr-list --head <branch> --base <branch>` | Prints the open pull requests of a branch pair as JSON |
| `node "$FACTORY_TOOLS/story" pr-open --head <branch> [--base <branch>] --title <title> [--draft] < body.md` | Opens a pull request with stdin as its text. Prints gh's output; the exit status is gh's |
| `node "$FACTORY_TOOLS/story" pr-edit <pr> --title <title> < body.md` | Changes a pull request's title and text |
| `node "$FACTORY_TOOLS/story" pr-comment <pr> < comment.md` | Posts stdin as a comment on a pull request and prints the link |
| `node "$FACTORY_TOOLS/story" pr-ready <pr> [--undo]` | Marks a pull request ready for review, or back to a draft with `--undo` |
| `node "$FACTORY_TOOLS/story" pr-text <pr>` / `pr-review-comments <pr>` / `pr-reviews <pr>` | Prints what the pull request holds: its text, its review comments, its reviews and comments |
| `node "$FACTORY_TOOLS/story" pr-merge <branch> [--match-head <sha>]` | Squash-merges the branch. With `--match-head`, GitHub refuses the merge unless the head is that commit (the sha must be a full commit id). A plugin code platform refuses this option. Live gh: the exit status is gh's |
| `node "$FACTORY_TOOLS/story" pr-merge-state <branch>` | Prints one line `<head> <base> <decision> <yes\|no> <OPEN\|MERGED>`: the head and base of the pull request, its review decision, whether a trusted reviewer (owner, member or collaborator) approved that head, and its state. The merge block uses it. GitHub only; exits 1 for a closed pull request or a value that is not safe |
| `node "$FACTORY_TOOLS/story" pr-checks <branch>` / `pr-checkout <pr>` | Waits for the checks of the branch, or checks the pull request out. Live gh: the exit status is gh's |
| `node "$FACTORY_TOOLS/story" ci-failed-run --branch <branch>` | Prints the id of the newest failed CI run of the branch, or nothing when there is none. GitHub only |
| `node "$FACTORY_TOOLS/story" ci-run <run>` | Prints the workflow, commit, branch and address of one CI run. GitHub only |
| `node "$FACTORY_TOOLS/story" ci-failed-log <run>` | Prints the log of the failed jobs of one CI run. GitHub only |
| `node "$FACTORY_TOOLS/story" permission <login>` | Prints the login's permission on the repository (`admin`, `maintain`, `write`, `triage`, `read`). A local project always answers `admin` |

Flows use `$FACTORY_TOOLS/story` for platform data (stories, pull requests, CI runs, permissions), not `gh`
directly, so that the built-in flows do not depend on GitHub's CLI. The `ci-*` commands are refused for a
local project (exit 1). A store that has no CI calls answers `story: CI is not available for this store`
(exit 1).

Story and pull request subcommands refuse bad input before gh runs (exit 1, `story: …` on stderr): a
pull request number must be digits, a CI run number must be digits, a login must be a GitHub login, and a
branch must not start with `-` or contain spaces.

Two helpers stay GitHub-only and are not in the story tool. `tools/github-ci.mjs` pushes a temporary
`ci/` branch to run the repository's GitHub Actions workflows, which exists only on GitHub. `tools/gh-read-gate.mjs`
is the wrapper that limits `gh` for agent steps with `allow_commands: [read_only]`; it checks `gh` syntax itself.

The Foundry always blocks pushes to protected branches (`main`, `master`, …) and pushes that
contain secrets — a flow cannot turn that off. Push to a new branch and open a pull request.

There is one exception. When an admin switches on **Hotfixes** in Settings, the step `push_main` of
the **unchanged built-in `issue-gitflow`** may push `main` (never delete it), and only that step.
The engine gives it a one-time token for the push; the hook ignores anything else, such as a
`FACTORY_PUSH_ALLOW` set by a step. A flow you write, or a copy of `issue-gitflow` with any change
(a step, a variable default, a limit), never gets this; there `$FACTORY_HOTFIX` is `other`. The
exception is a guard against mistakes, not a wall: a command that skips git hooks still gets
through, so also use branch protection on GitHub for a hard block.

```text
hotfix (an issue with a hotfix label, default `bug`):

  main ──► hotfix/42-… ──► merge ──► tests ──► push main ──► merge main into develop ──► push develop
   │        (tests on main      (main, no fast-forward)        (the issue is closed)       (tests first)
   │         before the change)
feature (everything else):  develop ──► feature/42-… ──► develop      (main: with the daily release)
```

The monitor finds the commit of a fix in the output of the run. A succeeded step `push_develop`
prints a line `COMMIT: <40 characters>`; on the hotfix path the succeeded step `hotfix_done` prints
`MAIN: <40 characters>`. Keep these lines if you copy the flow. Without one, the monitor does not
know the commit and waits for the next server start or `fix_wait_days`.

## Patterns

**Test → fix loop** (the fix continues the coding session; at most 3 fixes):

```yaml
- id: test
  type: shell
  run: "{{vars.test_cmd}}"
  on_failure: fix
- id: fix
  type: claude
  jump_only: true
  resume: implement
  max_visits: 3
  prompt: |
    The tests fail. Fix the code (never weaken or delete tests).
    {{steps.test.output}}
  on_success: test
```

**Review gate** (a second agent reviews; changes are fixed, then reviewed again):

```yaml
- id: review
  type: claude
  agent: codex
  permission_mode: dontAsk
  allowed_tools: [Read, Glob, Grep]
  max_visits: 3
  prompt: |
    Review the uncommitted changes (git diff HEAD) for bugs, edge cases and missing tests.
    Report only real problems. End with exactly one line: VERDICT: APPROVE or VERDICT: CHANGES
  routes: [{if: "^VERDICT: APPROVE\\s*$", goto: commit}]
- id: address_review
  type: claude
  resume: implement
  prompt: |
    Fix these review points:
    {{steps.review.output}}
  on_success: review
```

**Ask a human and wait** (stop the run; the user answers and resumes it):

```yaml
- id: plan
  type: claude
  permission_mode: dontAsk
  allowed_tools: [Read, Glob, Grep]
  prompt: |
    Plan: {{task}}
    If something important is unclear, list your questions and end with the line: NEEDS_INFO
    Otherwise write the plan and end with the line: READY
  routes: [{if: "^NEEDS_INFO\\s*$", goto: ask}]
- id: ask
  type: shell
  jump_only: true
  resume_from: plan               # after the human answered, plan again
  run: printf '%s\n' "$FACTORY_OUT_PLAN"
  on_success: stop
```

**Question kinds.** A planner or epic-questions prompt asks for each question in this form: `**Q<n>. <question>**`, then a line `**Kind:** technical | product | policy | owner_action`, then `**Recommendation:** <option> — <why>` (or `none`). `tools/decide-questions.mjs` reads it: a technical question with a recommendation can be decided by the Foundry, every other question is asked. A missing or unknown kind counts as product, and an ambiguous comment decides nothing.

**Needs line.** An `owner_action` question that waits for a file in the repository adds a line `**Needs:** file <path>` (the path from the repository root, no `..`, no leading `/`). The watcher then checks that file on the develop branch (the default branch without gitflow) and goes on by itself once it is there. Without the line, the question waits for a person. `owner_action` questions are never answered by `/defaults`.

**Commit and push to the run's branch** (never to main):

```yaml
- id: commit
  type: shell
  run: |
    git add -A
    git commit -q -m "$FACTORY_TASK" && git log --oneline -1
- id: push
  type: shell
  repo_access: true
  run: git push -q -u origin HEAD && echo "pushed $(git branch --show-current)"
```

**Open a GitHub pull request** (needs the `gh` CLI):

```yaml
- id: open_pr
  type: shell
  repo_access: true
  run: |
    printf '%s\n\n%s\n' "$FACTORY_TASK" "$FACTORY_OUT_IMPLEMENT" > "{{run.dir}}/pr.md"
    gh pr create --fill --body-file "{{run.dir}}/pr.md"
```

**Work on a GitHub issue** (workspace `empty`; clone, read the issue, report back):

```yaml
workspace: empty
vars: {github_repo: owner/repo, issue: ""}
steps:
  - id: clone
    type: shell
    repo_access: true
    run: gh repo clone "$FACTORY_VAR_GITHUB_REPO" . -- -q && git checkout -q -b "factory/issue-$FACTORY_VAR_ISSUE"
  - id: issue
    type: shell
    repo_access: true
    run: gh issue view "$FACTORY_VAR_ISSUE" --repo "$FACTORY_VAR_GITHUB_REPO" --comments
  - id: implement
    type: claude
    prompt: |
      Implement this GitHub issue:
      {{steps.issue.output}}
  # … tests, review, commit, push, then:
  - id: report
    type: shell
    repo_access: true
    run: gh issue comment "$FACTORY_VAR_ISSUE" --repo "$FACTORY_VAR_GITHUB_REPO" --body "Done on branch $(git branch --show-current)"
```

## Checklist before you answer

1. Every jump target (`on_success`, `on_failure`, `on_no_result`, `routes[].goto`, `resume_from`, `resume`,
   `parallel.steps`) is an existing step id or `next`/`end`/`fail`/`stop`.
2. Fix/handler steps are `jump_only: true`, and every loop has a `max_visits`.
3. The step before a `jump_only` block ends with an explicit `on_success` (usually `end` or a
   later step), or the run falls through into the next non-jump step as intended.
4. Shell `run` uses only `{{vars.*}}`, `{{workdir}}`, `{{run.*}}`; everything else via
   `$FACTORY_…` env vars, quoted.
5. Agent prompts are specific: what to do, what not to do (e.g. "do not commit"), and — when
   the flow routes on the answer — the exact last line to write.
6. Read-only agent steps use `permission_mode: dontAsk` with read-only tools.
7. Nothing pushes to `main`; there is no `git push --force`.
8. Regexes in YAML strings escape backslashes: `"^VERDICT: APPROVE\\s*$"`.
9. Flows that change code have `one_per_repo: true`.
10. Every shell step that calls `gh` or the remote has `repo_access: true`; steps that run tests or
    the build do not; no such step has `sandbox: true` or is in a `parallel` step.
11. Variables a watcher sets are described in `var_info`, and the tier-1 names are used only for their meaning.

## Complete example

```yaml
name: feature-with-review
description: Sonnet implements the task with tests; Codex reviews; fix loops; commit
workspace: worktree
one_per_repo: true
defaults:
  model: claude-sonnet-5-5
  permission_mode: acceptEdits
  allowed_tools: [Read, Edit, Write, Glob, Grep, "Bash(npm *)", "Bash(git diff*)", "Bash(git status*)"]
  max_budget_usd: 5
limits:
  max_cost_usd: 25
vars:
  test_cmd: npm test
steps:
  - id: plan
    type: claude
    model: claude-opus-5-5
    effort: high
    permission_mode: dontAsk
    allowed_tools: [Read, Glob, Grep]
    prompt: |
      Plan how to implement this in the repository, with the files to change and the tests to add.
      Do not modify files.
      Task: {{task}}

  - id: implement
    type: claude
    prompt: |
      Implement the task following the plan. Add tests. Do not commit.
      Task: {{task}}
      Plan:
      {{steps.plan.output}}

  - id: test
    type: shell
    run: "{{vars.test_cmd}}"
    on_failure: fix

  - id: review
    type: claude
    agent: codex
    permission_mode: dontAsk
    allowed_tools: [Read, Glob, Grep]
    max_visits: 3
    prompt: |
      Review the uncommitted changes (git diff HEAD) for this task: {{task}}
      Report only real problems (bugs, edge cases, missing tests), each with file and fix.
      End with exactly one line: VERDICT: APPROVE or VERDICT: CHANGES
    routes: [{if: "^VERDICT: APPROVE\\s*$", goto: commit}]
    on_success: address_review

  - id: address_review
    type: claude
    jump_only: true
    resume: implement
    max_visits: 2
    prompt: |
      Fix the review points you agree with; explain in one line each why you skip the others.
      {{steps.review.output}}
    on_success: test

  - id: fix
    type: claude
    jump_only: true
    resume: implement
    max_visits: 3
    prompt: |
      The tests fail. Fix the code (never weaken or delete tests).
      {{steps.test.output}}
    on_success: test

  - id: commit
    type: shell
    jump_only: true
    run: |
      git add -A
      git commit -q -m "$FACTORY_TASK" && git log --oneline -1
    on_success: end
```
