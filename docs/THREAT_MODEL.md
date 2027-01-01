# Threat model — the multi-user setup

This is the result of the security review of the multi-user Spaghetti Code Foundry (#21, part 2a is
#299). It says what is protected, what #299 fixed, and what is still open. The review was done by
reading the code. `src/refinement/draft.ts`, `src/refinement/talk.ts` and most of `ui/*.js` were
covered by pattern search only, not read line by line.

## Scope and roles

- **Admin.** Can make every API call. Is trusted like the owner of the machine.
- **User.** Has an account with the role `user`. Can use Refinement, Runs and My repositories, and
  can start published flows. Is not trusted with the machine.
- **Outside commenter on GitHub.** Anyone who can comment on an issue of a watched repository.
- **Another machine on the network.** Can reach the server's port if the server listens beyond
  localhost.

**Read this first.** Shell steps and agent steps of a user's run are held by a macOS sandbox profile (#304, #305). SR-O1 is fixed in #302. A step cannot read the Mac account's files, the Keychain or the agent login, and agent steps sign in by a token variable of the server only. This holds on macOS (`sandbox-exec`, a deprecated tool) and on Linux (`bubblewrap`, #1236), with `sandbox.user_runs: required` (default). With `sandbox.user_runs: off` (or `SCF_USER_SANDBOX=off`) nothing is held, and an admin's run is never held. The limits that remain are under "OS sandbox for steps of a user's run". Still give a user account only to people you trust with the token the server sets for the agents.

## User isolation

**Protected by.**
- `api()` in `src/server/server.ts` answers 404 for a route without a rule.
- `authorize()` in `src/server/permissions.ts` reads the owner from the run, never from the request.
- A user starts flows by name from `publishedFlows()` only (`src/server/api-flows.ts`).
- Repositories, credentials and refinement take the owner from the session; a foreign id is 404.

**Fixed in #299.**
- SR-4: `POST /api/runs/:id/resume` with `from` is 403 for a user.
- SR-5: a user's run of an `inplace` flow never runs a step (`src/engine/runner.ts`, `src/engine/isolation.ts`); the start, the flow list and the diff refuse it (`src/server/api-runs.ts`, `src/server/api-flows.ts`).
- SR-6: a user's run without `github_repo` has its own learnings file, so one user's lessons do not reach another user's prompt.

**Fixed in #303.**
- A user's run of a `worktree` flow never runs a step and never calls `git worktree add`; it fails with "This flow works in a branch of the server's folder, so only an admin can run it." This holds on start, resume, approve, reject, answer and the queue, like `inplace` (`src/engine/runner.ts`, `src/engine/isolation.ts`). `POST /api/runs` answers 403 and the flow is not listed for users (`src/server/api-runs.ts`, `src/server/api-flows.ts`).
- The server's git calls for a workspace (`prepareWorkspace`, `repoRoot` in `src/engine/workspace.ts`) run with a clean environment and `-c core.hooksPath=/dev/null -c core.fsmonitor=false`, so a hook or `fsmonitor` setting in the repository does not run.

**Fixed in #817.**
- A user's run, repository, watcher and refinement session outside their workspaces answers 404, the same as an unknown id, on every route that names one, and the lists, search, board, outcomes, usage and epics leave them out. The check is `authorize()` plus `src/server/workspace-scope.ts`, with a scope on every route rule in `src/server/permissions.ts`; a `yes` rule without a scope does not load. An admin is not limited, and the admin-only routes do not change. Plugin routes stay role-only. Tests: `tests/permissions.test.ts`, `tests/workspace-scope.test.ts`.
- Limit: the check covers the API only. Files in the data folder are not split by workspace (SR-O7 still applies). A repository added by a team member lands in `default` until an admin moves it.

**Still open.**
- SR-O1 is fixed in #302; the limits that remain are under "OS sandbox for steps of a user's run".
- Files in the data folder that every step can write (SR-O7).

## OS sandbox for steps of a user's run

Every shell step and every Claude or Codex step of a user's run starts under `/usr/bin/sandbox-exec` with a profile made for that step (`src/engine/os-sandbox.ts`, `src/agents/run.ts`, `src/agents/boxed.ts`). Whatever the agent starts is held too.
- **Reads denied:** the Mac account's home, the data folder, the runs folder and the server's temp folder. Allowed again: the run's own folder, tools, hooks, lock folder, the step's `gh` folder, the folders of `node`, `git`, `claude` and `codex`, and `sandbox.user_read`.
- **Writes** only in the run's folder (not `run.json`, `live.log`, `logs/`), `<runDir>/tmp`, the learnings file, the lock folder and the step's `gh` folder.
- **Also denied:** Keychain lookups (`com.apple.SecurityServer`, `com.apple.securityd`), hard links and clones, unix sockets, `lsopen`, Apple events and launchd job creation. A step cannot call `docker` itself; steps with `sandbox: true` and an image are started by the server.
- **Refusal:** with `sandbox.user_runs: required` (default) a user's run does not start where no sandbox works. `sandbox.user_runs: off` or `SCF_USER_SANDBOX=off` switches it off.
- **Agent steps (#305):**
  - The agent's own sandbox is off, because profiles do not nest. Claude gets no `--settings` sandbox entry (one log line when the flow asked for it). Codex gets `sandbox_mode="danger-full-access"`. A Codex step that would have been `read-only` (plan, review) gets a profile that writes only in `<runDir>/home` and `<runDir>/tmp`.
  - Each run has private agent folders, `CLAUDE_CONFIG_DIR=<runDir>/home/.claude` and `CODEX_HOME=<runDir>/home/.codex`, set by the server. They start empty, so the admin's settings, MCP servers, skills and `config.toml` do not reach the run. A later step can still resume a session.
  - Sign-in is by token variable only. Claude on `anthropic` needs `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`. Codex on `openai` needs `OPENAI_API_KEY` or `CODEX_API_KEY` (a lone `OPENAI_API_KEY` is also passed as `CODEX_API_KEY`). An `anthropic-compatible` provider needs its `api_key_env`. Local providers need none. Without one the step is refused at once, with no fallback try. A signed-out or 401 answer gives the same sentence. A key in a flow's `agent_env` is ignored.
  - The agent program and its install folder are readable; the agent folders in the Mac account's home are not.
- **Area locks:** a running run has a marker in the lock folder, so `tools/area-lock` need not read other runs' `run.json`.

**Limits.**
- macOS and Linux only. Where no sandbox works, a user's run is refused (or, with the setting off, not held); a team's run is always refused. `sandbox-exec` is marked deprecated by Apple.
- On Linux, outside a team's run, `bwrap` shares the host network and its abstract Unix sockets.
- The lock folder and the hooks folder (`hooks/allow/<token>`) are readable by every user's run.
- `ssh` can still be called, but without keys.
- The token is visible to the agent's shell tool, which can send it over the open network.
- A Codex read-only step is held by the outer profile only, not by Codex.
- Docker steps (`sandbox: true` with an image) are held by the container, not by the profile.
- The real `claude` and `codex` were not run in the tests, only the fake agents. Before release, check by hand on a Mac that the real `claude` (with `CLAUDE_CODE_OAUTH_TOKEN`) and `codex` (with an API key) finish a step inside the profile. Result: not recorded yet.
- The network is open: a step can send what it may read to any host.
- Profiles do not nest: `sandbox-exec` started inside a sandboxed step fails.
- With the setting off, and for admin runs, nothing is held. The one exception is the read-only copies of reference repositories, held by file modes and checked before each agent step (see "Reference repositories").

**A team's run on Linux.** The file rules are the mounts above; the userRead folders stay closed.
- **Network:** a namespace of its own. Reachable are only the step's proxy (which allows the listed hosts and no private address), a local model and the engine's scanner launch, each through a Unix socket that only this step has mounted. No other port of the machine, no outside address, no UDP, no DNS (macOS lets a step ask the name resolver) and no abstract Unix socket. `AF_VSOCK`, `io_uring`, the kernel keyring and `TIOCSTI` are refused by a seccomp filter. A step's own nested user namespace gives it no way into the machine's network.
- **Server files:** `run.json` is written in place while a step works. What only the server makes and was not there when a step started is removed when the step ends (or before the run goes on, after a crash). Until then the step's own run can show it, for example in the UI; macOS refuses the write. The server does not read it for a step: `parallel` steps of a team's run go one after another.
- **Not the same as macOS:** the step sees the names (not the content) of the folders above the mounted ones; another process of the server's account that replaces `run.json` by rename during a step would drop its protection until the server writes it again. The bridge and filter are tested on arm64 in a container and on x64 by CI; the real `claude` and `codex` were not run in them.

## Credential leakage (to agents, logs, other users)

**Protected by.**
- The server's GitHub login is not put into a user's run (`ISOLATED_AGENT_ENV` in `src/engine/isolation.ts`).
- Secrets are redacted in logs and API answers (`src/credentials/redact.ts`, `src/server/http.ts`).
- Secrets never appear in API responses, and are not put into shell commands.
- A shell `run` renders only `vars`, `workdir` and `run`; `{{vars.<input>}}` is refused (`src/flow/schema.ts`).

**Fixed in #300.**
- SR-O2: the steps of a user's run start with a short environment (`src/engine/short-env.ts`), not a copy of the server's. A shell step gets a fixed short list, the `FACTORY_…` variables, the isolation variables and the names an admin lists in `step_env.pass`. An agent step also gets the exact variables its own agent and provider need, and `step_env.agent_pass`. Keys of other providers are not passed. The values of the keys named in the config (`api_key_env`) and of five well-known key variables are hidden in logs, live output and API answers (`src/credentials/redact.ts`).

**Fixed in #299.**
- SR-1: the diff reads changes without the server's environment and without any git setting of the workspace or the machine.
- SR-2: bare `{{vars}}` in a shell `run` is refused in a flow with a user input.
- SR-3: `agent_env` cannot be an input, so a user cannot set `NODE_OPTIONS`, `DYLD_*` or `BASH_ENV` for agent steps.

**Still open.**
- The Mac account's agent login, files and Keychain are out of reach of a user's run (SR-O1, fixed in #302). The server's token variable is visible to the agent's shell tool (see "OS sandbox for steps of a user's run").
- The Claude token kept by `scf auth set-token` (#977) is in the secret store, service `spaghetti-code-foundry`, account `claude-oauth-token`. On macOS it is a generic password item of the Mac account's Keychain: anyone who runs commands as that account can read it (for example with `security find-generic-password -w`). On other systems it is an encrypted item in `secrets.json` in the data folder (see "Encrypted secret file without the Keychain (#1234)"): anyone who can read both the credential key and that file can decrypt it. The Keychain lookups of a sandboxed step are denied, and the credential key variables are removed from every step's environment. Still, every Claude step on `anthropic` gets the value as `CLAUDE_CODE_OAUTH_TOKEN` when no variable is set, so the agent's shell tool can read it, as it can read a token variable. The value is never written in plain text to a file, the audit log, a log line or an error; the time it was set is in `ai-token.json` and holds no secret. A problem reading the secret store (also a missing credential key) gives no token and one log line. Do not set the token for a user account you do not trust with it.
- The GitHub Copilot token can now also be stored from the Models page (#1694). The admin's browser sends it once to `PUT /api/admin/copilot/token`, so the token travels over HTTP to this server: on this computer that is plain HTTP to `localhost`, and a remote browser needs HTTPS (the server refuses other plain HTTP unless it is allowed; see "Container published port"). The route is admin-only and says whether a token is stored (`GET /api/admin/copilot`) without ever returning it. The value goes only to the secret store (the same place as `scf auth set-copilot-token`), with one audit line that has no value. It is never written in plain text to a file, a log line, an answer or an error, and a test checks that. A Copilot step gets the token as `COPILOT_GITHUB_TOKEN` and runs no shell commands of its own (USER_GUIDE, chapter 7).
- Global redaction uses every account's secrets on every answer. It is not only protection: a short token such as a common word is replaced in everyone's answers and confirms a guess of another account's secret (SR-O10).
- The Slack webhook is shown to admins, and `GET /api/since` uses the server's login (SR-O9).
- The agent's own provider key is still visible to the agent's shell tool unless the agent CLI hides it (left open from SR-O2).
- A name an admin lists in `step_env.pass` is readable by the shell steps of every user's run; `agent_pass` limits a name to agent steps.
- A value shorter than 8 characters is not hidden in output. The server logs a line for such a key variable.
- Only the exact variable names above are known to be enough for the agents; the fake agents cannot show what the real Claude Code and Codex CLIs need. Setups the built-in provider list does not know (such as Bedrock with `AWS_…` keys) need `agent_pass`.
- Runs that keep the machine's login (an admin's run, or a run without an owner) still get the server's whole environment.

## Prompt injection from repositories and issues

**Protected by.**
- Untrusted text (task, issue text, step output) never goes into a shell command; flows read it through `$FACTORY_…` variables.
- Approval messages of a published flow may use only a small set of placeholders (`src/flow/schema.ts`).

**Fixed in #299.**
- SR-5 and SR-3 close two ways a user could run code outside a clean workspace or change the agent's environment.
- The flow rules are written down: "Security rules for published flows" in `docs/FLOW_AUTHORING.md` and the user guide.

**Still open.**
- Any commenter's answer resumes a needs-info run, and all comments reach the agent (SR-O4).
- `{{run.history}}` and watcher-set variables can be used in a shell `run` of an admin's flow (SR-O8).
- Text in a repository or an issue can steer an agent. Only the tools given to a step limit the damage.

## Path traversal via run and flow ids

**Protected by.**
- `loadRun` (`src/engine/state.ts`) and `src/server/api-runs.ts` accept only `/^[\w-]+$/` for a run id.
- Flow and block names pass `NAME_RE`.

**Fixed in #299.**
- SR-7: `serveStatic` (`src/server/http.ts`) refuses a path in a sibling folder whose name starts with the root's name; `USER_RE` in `src/auth/repo-url.ts` refuses a user name that starts with `-` or `.`. Neither was exploitable.

**Still open.**
- The repository pattern in `turn-actions.ts`, `since.ts` and `health.ts` accepts `..` (SR-O9).

## SSE and log access

**Protected by.**
- `runs/:id/events` is `own`: a user sees only their runs.
- A user's log lines are rebuilt (`userLogLine`), paths are hidden (`hidePaths`) and secrets redacted. Transcripts are admin-only.

**Fixed in #299.**
- SR-5: a user gets 403 for the diff of an `inplace` run; an admin still sees it.
- SR-1: the diff has a time limit.

**Still open.**
- The diff does its git work inside the server process, so a large or slow workspace holds up other requests until the limit (SR-O11).
- Redaction side effects (SR-O10).

## CSRF

**Protected by.**
- `requireSession` wants `X-CSRF-Token` on every request that is not GET (`src/server/api-auth.ts`).
- `access()` in `src/server/net.ts` checks Host and Origin.
- No GET changes state. The cookie is `HttpOnly; SameSite=Strict`.
- No HTML sink in `ui/`: `h()` in `ui/dom.js` writes text nodes, and the CSP blocks inline script.

**Fixed in #299.** Nothing; no hole was found.

**Still open.** Nothing found. The review of `ui/*.js` was by pattern search.

## Session fixation

**Protected by.**
- A new token at every sign-in (`src/server/api-auth.ts`); only a SHA-256 of it is stored.
- The cookie is `HttpOnly; SameSite=Strict`.

**Fixed in #299.** Nothing; no hole was found.

**Still open.** Nothing found.

## Skill integrity

**Protected by.**
- Each skill package has a SHA-256 digest over all its files. Administrator and built-in skills can only be selected when the digest matches the pin in `skills.lock.json` (exact `id@version`, no fallback to another version).
- Repository skills are `unapproved` and cannot be pinned.
- The lock is written with the guarded store code (mode 0600, no symlinks); an unreadable lock makes every skill `unverified` instead of trusted. Health shows changes and lock problems without paths.
- A library source with `trust: community` is used only when it is enabled, has a `review` of its maintainer and licence, and the review names the approved commit. A repository on the shipped community list cannot be given another trust tier. Both are checked when `skill-sources.yaml` is read, before `scf skills import` fetches or `scf skills scan` reads anything.
- A private first-party source (`access: { repo }`) is fetched only with a token for that one registered GitHub App repository, `contents: read`. The token is made fresh for each fetch and is not in argv, the environment of other processes, logs, stop reasons or API responses; it reaches git only through a one-shot `GIT_ASKPASS` file (mode 0600) that is removed afterwards. Git keeps its own empty HOME, https only, no redirects, and the same fsck and size limits. `update` uses the token only for a candidate with the same repository and access as the approved source; a changed destination stops with a fixed message and nothing is fetched.

**Limits.**
- The lock detects a change after the pin, not a bad first copy. A person must check the package before `scf skills pin`.
- Built-in skills are pinned at server start without a person, because they ship with the release.
- Whoever can write the data folder can rewrite the lock.
- The `review` is a person's record in `skill-sources.yaml`. The check is offline: it cannot verify the maintainer, the licence or the content of the commit.
- The token sits in a file in the fetch's temporary folder while git runs. Anyone who can read that folder of the server during the fetch can read it. The token is limited to one repository and to reading it, and it expires.

## Skill tools and connectors

**Protected by.**
- A skill package is scanned when it is loaded, before any file is parsed, for credentials, credential files and live connection endpoints. A hit stops the parse, so no later message repeats a value.
- Findings name the rule only. File names, the folder name and the registry problem are covered too (a credential-looking folder shows as `(name not shown)`).
- `connectors` are slugs, not endpoints, and a package that names them needs `risk: medium` or `high`.

**Limits.**
- The scan is pattern matching. Encoded or split secrets and unusual formats pass, also a YAML escape that only becomes a token after parsing.
- An Oracle TNS descriptor (`@(DESCRIPTION=…)`) and `http(s)` endpoints are not seen. A single-label host such as `kafka` counts as real.
- A skill that names a connector stops the run at the plan gate. Under `skills.tools.missing: degrade` it stops only when the skill is mandatory or is required, directly or transitively, by a mandatory skill; otherwise the run goes on with a warning and the skill's text can still reach sessions. `skills.tools` does not limit what a session can do.
- Before every Claude coder session the locked skills are checked again against the current `skills.tools` and the real step. A skill that needs a shell is not loaded into a step without one. A skill the policy no longer allows, or a locked version with `network` that the gate never saw, refuses the session (under `degrade` it is left out with its dependants). `allowed-tools` in a SKILL.md is never passed on. The step record has `skills.grant`.
- The grant is an estimate from the mode, rule names and sandbox. It decides only which skills are loaded. The repository's `.claude/settings.json` can approve more tools than the record lists. Codex sessions and reviewer steps are not checked.

## Connector credentials (#1741)

**Protected by.**
- The secret of an `http` connector is kept by the engine. It is read from the credential store (`src/connectors/credentials.ts`) under the Foundry's own owner, never a person's, and is not put into the agent's MCP config, arguments or environment.
- The agent gets only `http://127.0.0.1:<port>/<run token>/<route>`. The broker (`src/connectors/broker.ts`) listens on 127.0.0.1 only, one per run, and closes at run end. The run token is 32 random bytes; the route id is 16 random bytes, one per session.
- The broker adds `Authorization` to the request it passes on. Only the exact route is served, only POST, GET and DELETE, and only a short list of request headers reaches the connector. A `tools/call` outside the step's granted tools gets 403 and never reaches the connector.
- Responses are redacted: the secret, the run token and the route id are replaced in what the agent receives. Response headers that echo a secret or token are dropped. Requests over 4 MiB get 413.
- The secret and the tokens are hidden in logs, step records and API answers (`hideValueSource` in `src/credentials/redact.ts`), also after the secret is removed. The secret store is not read by a step's agent.
- A missing entry stops the step with `[connector-credential]`, and an unreadable store with `[connector-credential-locked]`, before any agent starts. A Codex step with a credentialed connector is refused (`[connector-credential-codex]`), because Codex's MCP server address would be visible to other processes.
- The sandboxes deny reads of the connectors folder (`<runDir>/connectors`) except the step's own folder. Without a sandbox, a credentialed connector cannot share a run with another open step (`[connector-isolation]`).

**Limits.**
- The agent holds the broker address and run token for the whole step. Anything that can reach 127.0.0.1 and read that token can use the connector's granted tools until the run ends. The secret itself is never exposed, but the granted tools are usable through the broker.
- The run token is reused for every request of the run. It is not single-use.
- Redaction of a streamed response is line-based. A secret split across two chunks of a long SSE stream is not hidden. This has not been tested with a real long stream.
- Claude Code's OAuth discovery after a 401 has not been checked against the broker, which answers 404 to paths it does not serve.
- A `stdio` connector with a `credential` is still refused (`[connector-stdio]`). The Foundry will not start its process with the secret until issue 4b is done.

**Still open.**
- No real connector has been run through the broker. The tests use a fake MCP server (`tests/fixtures/fake-mcp-server.ts`).

## Plugins from config

**Trust.** A plugin is code that runs inside the server process with the server's rights, so the
trust is that of whoever can edit `config.yaml`. Admins cannot add one from the browser or the API:
`PUT /api/config` refuses a `plugins` key and keeps the stored list, and the settings page only shows
it. The list is read once at start.

**Protected by.**
- A relative path, a URL and a built-in Node module are refused before anything is imported.
- The real path (symlinks followed) of a module must not be inside a runs folder or a repository the
  Foundry works on, so a run's own files cannot be loaded as a plugin.
- A plugin that fails, or does not finish `register` in 30 s, stops the start with a message that
  names it. No watcher or queue starts first.
- `api.options` is a frozen copy. The options and the module path are not in `GET /api/plugins`,
  `scf plugins` or the health line; the health line gets labels and reasons only.

**Limits.**
- No sandbox and no digest pin: a plugin has the server's full access, and a package it imports can
  change on disk. The check is at start only; a change takes effect at the next restart.
- A plugin can read the server's environment and the data folder, which holds the stored
  credentials. Do not add a plugin you have not reviewed.
- Declared `needs` (plugin API `0.8`, see [PLUGIN_API.md](PLUGIN_API.md#declared-needs)) limit only what the
  Foundry hands out: the options it gets, the stored tokens `api.secret` reads, and the hosts a run container
  may reach. A declared host is added to a run container's allow list only for a flow that names the plugin
  in `plugins:`. This is not a sandbox: the plugin's code still runs in the server with full rights, so it
  can read anything the server can read and call any host, whatever it declared.
- A timed-out `import` or `register` cannot be cancelled; it keeps running until the process exits.
- The check that the module is outside the runs folders compares real paths of the module file, not
  of its dependencies: a plugin may import code from anywhere.

## Identity provider (#833)

**Trust.** A plugin that calls `api.identityProvider` decides who is signed in, with which role and
which workspace. Its answer is trusted as to identity: the Foundry checks only the form of the answer.
Whoever can add a plugin can therefore make anyone an admin, as with any plugin ([Plugins from config](#plugins-from-config)).

**Protected by.**
- The provider gets a copy of the request without the Foundry session cookie, so it cannot read the
  Foundry's session token from the request it is given. The copy is frozen.
- The answer is checked strictly (UUID id, name of 1 to 100 characters, roles `admin` or `user` only,
  a workspace id, no other keys). Anything else signs nobody in.
- A throw, a timeout (5 s) or an invalid answer signs nobody in, and no provider text reaches logs,
  problems or responses: only fixed sentences are shown.
- At most 8 provider calls wait at once; further calls are refused without being made, so a slow
  provider cannot pile up work.
- Each API call of a provider session asks the provider again. A changed id or a null answer ends the
  session at once; a provider error answers 503 and does not end it. A session cannot outlive the
  provider's answer by more than one call.
- A provider account is a mirror in `users.json` with no password. Password sign-in, password setting,
  links, resets and edits of the account are refused (409), so a local password cannot be used for an
  account the provider owns. A blocked account cannot sign in, and a recheck never creates an account.
- A local account with the same id or e-mail is never taken over: the provider's sign-in is refused.
- A provider user's workspace scope is its one workspace (or `default`), and an unreadable account gives
  an empty scope (fail closed).

**Limits.**
- The provider's answer is not verified by the Foundry. A compromised or buggy provider is trusted.
- A timed-out `resolve` cannot be cancelled; it keeps running in the provider, and the call still counts
  against the 8 waiting calls until it settles.
- A provider that is slow adds up to 5 s to each API call of a provider session.
- Only one provider is allowed, and the Foundry does not say which one is in use beyond the plugin's name in `GET /api/plugins`.
- A provider-only install with no account may listen on a non-local address; the provider is then the only way in.

**Break-glass account (#834).** While a provider is active, one local admin can still sign in with a
password. This is a deliberate second way in, so it is a standing credential.

*Protected by.*
- The mark is set only on the machine (`scf user break-glass`); no API route or UI sets it. There is one
  mark, and a file with a mark on a provider record or two marks cannot be read.
- Only an active local admin with a password can be marked. A mark is removed by `off`, a reset
  password, a new set-password link, a change to `user`, and a block. A local session counts under a
  provider only while its account is marked (`isBreakGlass`, checked again under the lock).
- Each break-glass sign-in writes its `sign-in` audit line (`target:"break-glass"`) before the session is
  written. If that line cannot be written, the sign-in fails with 500 and no cookie is set.
- Every other local account gets "wrong e-mail or password" while a provider is active, and such failures are audited.

*Limits.*
- The break-glass password works whenever the Foundry is reachable, provider up or not. Anyone who knows it
  can use it while the provider is up too.
- A break-glass session is not rechecked with the provider and lasts up to 7 days; a block or a clearing
  of the mark ends it at once.
- Changing the mark is logged as an account `edit` line, not as a separate action.
- A failed session write after the audit line leaves an `ok` line without a session. The audit is kept
  as the safer side: every attempt that could have succeeded is in the log.
- A broken audit log shuts the break-glass admin out until the log is fixed. The log line says why.

## Service accounts (#866)

**Protected by.**
- A bearer token is read only from a connection on this computer (`requestAccess` in `src/server/net.ts`). The public sign-in routes (`session`, `setup`, `set-password`) refuse it with 403 (`src/server/service-requests.ts`).
- A cookie is ignored when a bearer is present (`sessionUser`, `sessionAlive` and view-as in `src/server/api-auth.ts`, `src/server/view-as.ts`). A bearer plus a stolen cookie never acts as the cookie's account.
- Only the SHA-256 of the token is stored (`token.id`). The token is shown once, at creation and at rotation. The audit line names the account and the route, never the token.
- A scope cannot hold a route in `NEVER_GRANTED` (`src/server/permissions.ts`). It is refused when the scope is saved and again on every request, so an edited `users.json` does not help. A service account has no admin role and no password.
- Every bearer request is audited, refused ones too. A read's line is written before the handler runs; if it cannot be written, the request answers 503 and the handler does not run. A change (`POST`, `PUT`, `PATCH`, `DELETE`) is checked the same way before the handler (live token, audit log can be opened), but its one line, with the status, is written when the response is done (#877). If that late write fails, or the process is killed before it, the change has happened without its line; the server log says so (`auth: … (service-request late)`). This is the one place the 503 promise does not hold for changes.
- The optional `X-SCF-Client` header adds a client label to the line (`client <label>`, last in the detail). The label is chosen by the program: it is cleaned (control and invisible characters removed, cut to 64 characters) and a value that looks like a service token is written as `hidden`. It says which device or client the program says it acted for; it is not proof of the device, and a program holding the token can send any label. The line never holds a body, an answer text or a token.
- A token ends 30 days after its last request, and an admin can revoke it at once. A refused request does not renew a token.
- Data classes (#869, `src/server/data-classes.ts`): `secret` is the set of never-granted routes, so a scope cannot hold it. A `class:<name>` entry covers GET routes only, so a service account cannot change data through a class. A class that is not known is refused when the scope is saved, and `serviceAllows` checks the class again on every request.
- A repository set to `services: none` is closed to every service account (`checkServiceRepos` in `src/server/service-requests.ts`). A refusal is a 403 and is audited. Admin-only routes that name no repository stay open only when they hold no repository data (`REPO_FREE`), and Ask Foundry is closed while any repository is closed, since it reads repository text.
- Acting for a person (#876): `actsFor` swaps only the id the request acts as (`resolveActing` in `src/server/service-requests.ts`). The account keeps `kind: service`, role `user`, its scope and its data classes, so it is never an admin and every request is still checked against them. The link is read on every request, so a person who is blocked, removed or cannot sign in gets 403 with a fixed reason at once, and an open stream ends when the link changes. The audit line names the person by id.
- The link can only point at a person's account, not at another service account (`checkActsFor`, `src/auth/service-accounts.ts`). A managed service's `acts_for` is resolved by name or e-mail at its start, and a name that matches no person or several is refused before anything runs.

**Still open.**
- A token is a bearer secret. Whoever holds it can use it on this computer until it is revoked or expires, within its scope.
- The loopback check does not tell programs on the computer apart. Any program that can read the token can use it.
- A class grant covers every GET route of the class, so a scope with `class:summary` also reads what each summary route shows, including the run list of every repository the account can see. Use `services: none` on a repository that must stay out of reach.
- A route whose admin check sits in its handler and not in the role table was found only for `GET help/usage` and `GET/PUT runs/:id/issue-limit`, which now use `adminOrGranted()`. The other such routes were not reviewed.
- Tokens are not renewed by the server on their own: a program that is not used for 30 days must be given a new token by an admin.
- With `actsFor`, the token sees everything the person can see, within the scope: a scope with `class:summary` reads every run and repository of that person. Link a service account only to a person whose work the program may read and answer.
- A service account's own audit lines (#884, `POST /api/audit/service-line`, `src/server/api-service-line.ts`) hold text the program chose. The Foundry checks only its shape: the words of `event` and `code`, the length and printability of `detail`, and that no token is in it. The text is the program's claim, not something the Foundry verified. The Audit page and `GET /api/audit` do not mark these lines apart from others; the action `service-line` and the account name show where a line came from. A program can write a false line; the line names the account, its person and its client label, so it can be traced, but not proven right. The text is JSON-quoted in the line, so it cannot pose as the `acts for` or `client` parts. Only a service account whose scope lists the route by its own key may write these lines; a person gets 403 and `class:` does not grant it. The route is `admin` data, not a read.
- Flooding: an account may write at most 120 lines a minute (429 with `Retry-After` above that). One `service-line-dropped` line a minute records the overflow, so the log cannot be filled by the program, and the count is kept in memory, so a restart resets it. The limit bounds only the program's own lines; each call still gets its `service-request` line.
- The line is written even under `services: none`, since it names no repository. This does not let the account read a closed repository.

## Managed services (#867)

**Trust.** A managed service is a program the server starts as the same operating-system user, so
the trust is that of whoever can edit `config.yaml`. Admins cannot add one from the browser or the
API: `PUT /api/config` refuses a `services` key and keeps the stored list, and the settings page only
shows the setting. The list is read at start; a change takes effect at the next restart.

**Protected by.**
- The program is started with `spawn` and an argument array, never through a shell. `command` is an
  absolute path with no `.` or `..` parts and no URL (`serviceCommandProblem` in `src/config.ts`), and its
  real path (symlinks followed) must be a file that can be run and must not be inside a runs or
  workspaces folder (`programProblem` in `src/services/setup.ts`).
- The environment is a fixed list of system variables, the configured `env` and two Foundry variables.
  The server's own secrets (credentials, the GitHub and Slack settings) are not passed. `SCF_` and
  `FACTORY_` names cannot be set in `env`, so a config cannot override the Foundry's variables.
- The service token goes in the environment (`SCF_SERVICE_TOKEN`), never on the command line, so `ps`
  does not show it as an argument (another process of the same user can still read the environment). It is a fresh token of the service's own account on each start (only its SHA-256
  is stored), and the account has the scope the config names and nothing more (see Service accounts above).
  The token of a run is revoked when the run stops, and leftovers are revoked at the next start.
- With `public_key`, `<command>.sig` must be a valid Ed25519 signature of the program file, checked
  before every start; a file that does not match is not started, and the reason is a fixed sentence on
  Health. The signature file and the program are read with a size limit (1 KB and 256 MB).
- The token and the values of `env` are removed from the program's output before it is written to
  `<data folder>/services/<name>.log`, including when a secret is split between a line and the next
  one. The log is not shown in the API or on the Health page.

**Limits.**
- No sandbox: the program has the server user's file access, including the data folder with the stored
  credentials, as any plugin does. Do not add a program you have not reviewed.
- The signature is checked against the file at each start, not while the program runs. A file that is
  changed while it runs goes on until the next restart.
- Without `public_key` nothing checks the program file.
- The token is a bearer secret for its scope. The program holds it and can use it on this computer
  until it is revoked, expires or the program stops. Any other program on the computer can use it once it
  is read; the loopback check does not tell programs apart (see Service accounts above).
- Redaction is by exact value: a secret that the program changes (for example encodes it) is not
  removed from the log.
- A program that ignores the stop signal is killed after 5 s; a program that starts its own detached
  processes outside its process group may outlive the stop.

## Shared metrics push (#889)

The install sends its daily report to a receiver (`metrics_sharing.endpoint`). The report is numbers only
(the schema of #893 has no free text), so the risk is where it goes and what the receiver can learn from it.

**Protected by.**
- One network call, the report (`POST`) or one delete (`DELETE <endpoint>/<install>`). It uses `node:http`/`node:https`
  with no connection reuse, no cookie, no redirect, and only `User-Agent: spaghetti-code-foundry/<version>`
  and the content headers (`src/metrics-share/push.ts`). The answer is read only for its status and an
  integer `retry_after` from 1 to 86400 in a body of at most 4 KB; a 2xx body is never read. Nothing from
  the answer is stored or logged.
- The address is checked when the config is read and again before each request (`isShareEndpoint`): https
  only, or plain http to exactly `localhost` or `127.0.0.1`; no user name, password, `?`, `#`, whitespace or
  control characters; at most 2048 characters.
- Consent is checked again after the report is built and right before it is sent (`stillActive`), so a
  yes that is taken back during the build sends nothing. An unreadable `config.yaml` or `users.json` ends the
  tick without a send and without a stop; it is never read as a no.
- A stop (last yes taken back, or sharing switched off) and the new install id are saved before the DELETE
  goes out. A crash in between leaves a delete to send later; a new id is never reused for old data.
- The install id is 128 random bits, not derived from an account, a machine or a repository. It is stored in
  `metrics-share.json` (mode 0600). A DELETE uses only an id that matches 32 lower-case hex characters.
- The DELETE goes to the endpoint the POSTs of that id went to, not to the one now in the settings.
- Failure output is one fixed line per run of failures, with no values, no endpoint and no answer text.
  The last answer (status and kind) is kept in the state file and the preview, never the body.
- One writer: the lock `metrics-share.lock` is held by the tick and by `scf metrics send`. Nothing waits for it.
  A lock whose time is old is taken over.

**Still open.**
- **The endpoint can be changed through the API.** `PUT /api/config` refuses `plugins` and `services` with
  a 400, but it does not refuse `metrics_sharing.endpoint` or `metrics_sharing.timeout_ms`
  (`src/server/api-admin.ts`). An admin can point the reports to another https address, and whoever can edit
  `config.yaml` can too. The comment in `src/settings/exceptions.ts` says these keys are "set in config.yaml
  only"; the code does not enforce that. The fix is to refuse the two keys in `PUT /api/config` the same way
  as `services`.
- The install id is the same from day to day until a stop. The receiver can link one install's reports over
  time. A stop gives a new id. The id is also the key of the DELETE, so it is a secret for the receiver's
  data; it is in the URL of the DELETE, so the access log in front of the receiver records it unless that log
  is off (see `collector/README.md`, #890).
- TLS is trusted through the system's certificate store. There is no pin of the receiver's certificate.
- With `http://localhost` or `http://127.0.0.1` (for tests), the report goes in clear to whatever listens on
  that port. Anyone who can edit `config.yaml` can set it; the address is only accepted for those two hosts.
- Any program that runs as the same user can hold the lock and stop the push for as long as it holds it. This
  only delays the push; it sends nothing.

## Reference repositories (#878, #894)

A watcher can give its runs read-only copies of other repositories of its owner (`src/engine/reference-repos.ts`, `src/engine/reference-check.ts`). The agents read the copies; nothing may change them or put them in the pull request.

**Protected by.**
- A copy sits in the run folder next to the checkout, so it is never part of the pull request. It has no remote, its files are 0444 and its folders 0555 (`.git` too), and Claude's Edit and Write are denied there.
- In a sandboxed run the OS sandbox also refuses writes and `chmod` there. In an admin's run without the sandbox, file modes are the only hold, since a shell step can `chmod`. Before each agent step every copy is checked against its commit: `HEAD`, a clean `git status` (ignored files included, `core.fileMode` off) and the modes. A copy that changed is removed, and the step's reference block leaves it out. The run goes on.
- The check runs before each agent step, and each copy is checked once per step even when several steps start together.
- A user's run without the OS sandbox gets no copy at all (`sandbox.user_runs: off`).
- Each copy records what held it (`held: sandbox` or `held: file modes`) in the run log and in `run.json`.

**Limits.**
- Between two agent steps, a shell step of an admin's run can read and change a copy. The change is seen, and the copy removed, only when the next agent step starts.
- The agent's own shell tool is not held by the file modes. A change it makes can be read by the same agent step, and it is removed before the next agent step.
- The check compares `HEAD`, the working tree and the modes. It does not look at `.git/config` or the refs. A shell step of an admin's run can add a remote to a copy, and nothing in the check sees it.
- A copy whose removal fails is kept, marked unavailable, and stays denied to Claude's write tools.
- The privacy rule (a private reference only for a target known to be private, or `reference_private_ok`) is a separate guard and not covered here; see the USER_GUIDE.

## Depends on across repositories (#976)

**Protected by.** A watcher reads the issue of another repository named in **Depends on** only as follows (`src/queue/cross-deps.ts`, `src/queue/watcher.ts`).
- Only a GitHub repository the watcher's account added counts. A repository another user added is never read, with any sign-in.
- A non-admin's repository with no sign-in of its own (method `none`) is refused before any sign-in is chosen.
- An admin's `none` repository is read with the server's own access. Otherwise its own sign-in is tried first.
- When both repositories have the same GitHub account or organisation (case ignored), the sign-in of the watcher's own repository is tried next. The same sign-in is never asked twice for one read.
- Only the state of the issue is read and kept. The first readable issue is the answer. A 403 or 404 is "cannot read", never "done".
- Nothing is written to the other repository.

**Limit.** The watcher's own sign-in can read the issues of another repository under the same GitHub owner, when it has access to them. This is the intended same-owner case; no other repository is reached with it.

## Shared metrics receiver (#890)

The receiver is a separate Node.js process on the public site (`collector/`, see `collector/README.md`). It takes
the daily reports of #889, keeps them per install and day, serves the public totals and answers the `DELETE` of an
install. It has no access to the site's files.

**What a report reveals.** A report is numbers only: the #893 schema has no free text, and flow, step and model
names are kept only when they are built-in ones (otherwise `custom`). A report names no account, repository, path
or address. Its one identifier is the install id, a random 128-bit value, so the reports of one install can be
linked from day to day until the install stops sharing. Only whoever runs the receiver can read per-install
reports (the data folder, mode 0600). The public `GET /metrics.json` gives totals only, but every number is shown, also one that a
single install gives (`minInstalls` is 1, the owner's choice), so while few installs share, one install's numbers
can be read from it. They are still only counts, durations and tokens, with no account, repository, path or address.

**What an attacker with the install id can do.** The id is the key of `DELETE /api/metrics/<install>`: whoever
holds it can remove that install's stored reports. It does not stop the install's later pushes. The id is also
the key of a report: a new report for the same install and day replaces the one kept, so the day's numbers can be
changed. Guessing an id is not practical (128 random bits), and an id is seen only by the install, its data folder
and a request that carries it. The id is in the URL of the `DELETE`, so the access log of the web server in front
of the receiver must be off for these paths (`collector/README.md`); the Foundry cannot check that from the code.

**Forged reports.** The receiver cannot tell a real install from a program that sends valid reports for random ids.
Such reports change the public totals. The limits bound them: the schema, a body of at most 64 KB, a day within the
last 7 days, 20 requests an hour per install id and 1000 an hour in total. There is no minimum number of installs, so
even one forged id changes the totals.

**Why the receiver cannot reach an install.** The install only makes outbound HTTPS calls to the configured
endpoint (`src/metrics-share/push.ts`) and does not listen for metrics. The report holds no address of the
install, and the receiver stores no IP address and no header other than the content type, so it has no route back
to the install. The answer of the receiver is read only for its status and an integer `retry_after` (1 to 86400
seconds). No URL, command or redirect in an answer is followed, and no cookie is kept. So the receiver can only
move the install's retries, and only until the 7-day limit of the push. Nothing it sends changes a run.

**Protected by.**
- The schema, size, day window and rate checks above, with fixed refusal reasons that never repeat the body.
- No IP address, no header other than the content type and no line per request in the receiver's own log; only a
  failure name is logged.
- One file per install and day, mode 0600; reports older than 400 days are removed.
- The receiver runs as its own process, listens on `127.0.0.1` by default, and stops within 10 seconds on a signal.

**Still open.**
- Forged reports can move the public totals (see above). A signed install id or a proof of a real install would
  close this, and it would cost the anonymity of the install id.
- There is no minimum number of installs: a total can be the numbers of a single install, and someone who reads
  the totals over time can see which changes come from one install while few installs share.
- The access log of the web server in front of the receiver is a deployment setting that the code cannot check.
- The endpoint can still be changed through `PUT /api/config` (see "Shared metrics push (#889)" above).

## Ask Foundry investigation (#970)

Ask Foundry can look up the asker's runs while it answers (`src/help/investigate.ts`, `src/help/tools.ts`, `src/server/help-tools.ts`).

- **No tools in a model call.** A model call never has a tool of its own. The model can only write a short JSON request for one of the eleven look-ups; the server checks it and carries it out, or refuses it.
- **A fixed, read-only list.** Only `list_runs`, `show_run`, `step_log`, `failing_tests`, `issue`, `issue_pulls` and `github_status` exist. `list_runs` and `show_run` map to the `GET` route for runs; the log look-ups are in "Ask Foundry log look-ups (#971)" below; the issue look-ups map to `GET your-turn/detail` and, with `github_status`, are in "Ask Foundry GitHub look-ups and status page (#973)" below. `github_status` reads only a public page and has no route. For every other look-up the server checks the route rule (`findRule`, `authorize`) for the account that asks now, not for the account that asked earlier; the run list uses the same scoping as `GET runs`. A request with another name, an extra key, a bad id or a bad date is refused before anything is read. Refused names are never repeated to the model: the next prompt holds fixed words only.
- **One answer for no access.** An unknown run and another account's run give the same result, so a look-up cannot tell them apart. The result leaves out the cost, the model, the run folder and the owner.
- **Guarded, capped results.** Each value from a run (step errors, issue titles, task lines) is guarded on its own before it reaches the model: a secret is removed, and text that reads like an instruction is held back. The note in the tool log is guarded again and cut to a fixed length. A source that a read limit cuts or drops is named as such. Excerpts stay in the JSON part of the prompt; a reply may cite only the sources the server gave it.
- **Cost, time and daily budget.** The per-call cost (`max_cost_usd_per_turn`), the time of one call (`timeout_seconds`), the question's limits (`max_rounds`, `max_seconds`, `max_cost_usd`) and the daily budget (`daily_budget_usd`) are checked before every model call. The cap of each call is the smaller of what is left of the question and of the day. Spend of another source between two calls counts. A used-up daily budget ends the question; the last call that has to answer is not made in that case.
- **Stop and pause.** A stop or a pause ends the answer: no further model call, no further look-up and no accepted answer, and the temporary folder of each call is removed.
- **Remaining risk.** Turns that run at the same time can each see the same daily amount left and go past it together, and the model CLI can go slightly past its own cap. Model-chosen look-ups cross the permission boundary only inside the asker's own rights; a misled model can read only the runs, issues and pull requests that the asker may read.

## Ask Foundry investigates failed runs by itself (#1602)

With `help.self_heal.enabled` on, Ask Foundry looks into a failed story run that no fixed rule explains, without a person asking (`src/server/help-self-heal.ts`, `src/help/self-heal.ts`, `src/help/self-heal-answer.ts`). Without acting alone (#1603) it changes nothing: its only output is one question to the owner, in the story's status comment and as a "You" next step.

- **Untrusted input.** The failed run's error, log excerpts and workspace text are read into the prompt, and anyone who can write to the issue or the repository can shape them. The answer is treated as untrusted: it must fit a schema (one-line cause, `confirmed`, at most one change); the cause is cut and made plain; the change is kept only when it is literal (no hidden or control characters, no HTML comment, no server path, and it passes the guard unchanged) and is dropped otherwise, never edited.
- **Nothing is applied.** Without acting alone (#1603), no action of Ask Foundry exists in this path. The change text never reaches a shell in any case. The model's text is shown in the status comment in a code block, fenced so it cannot break out. The lead line is the server's own words.
- **Public issues.** The question can land in a story's status comment, which may sit on a public issue. Hence the same guard as the other look-ups, and the question says that nothing was changed. A reader must still check the change before making it.
- **Scope of look-ups.** The look-ups reach only the failed run and its own story (`scopedTools`): another run, another story or an unrelated issue is refused, so the question cannot carry text from elsewhere.
- **One try per failure.** The key is run and failed step; it is written under the same lock as the other records, so a restart gives no new try. A failure with the same fingerprint (repository, flow, step, first error line) within 30 days is not looked into again.
- **Bounded spend.** `per_run_usd` is reserved against `per_day_usd` (UTC) before each investigation, under the lock, and the real cost replaces the reservation. A reservation left by a crash is settled at the poller's next look, as failed and at its full reserved amount (so a crash never frees money). Each model call is also held to `help.max_cost_usd_per_turn` and to the investigation's own cap, so the effective limit is the smaller one.
- **Remaining risk.** A misled model can still write a plausible but wrong cause or change into the question, within its budget; one investigation may run up to `max_seconds`, and the daily limit counts only self-healing spend (Ask Foundry's own `daily_budget_usd` applies to it separately).

## Ask Foundry GitHub look-ups and status page (#973)

Ask Foundry can read an issue, its pull requests and GitHub's public status while it answers (`src/server/help-github.ts`, `src/server/help-github-status.ts`, `src/help/guard.ts` `guardedLine`, `src/stories/github-store.ts`).

- **Who may read an issue.** The `issue` and `issue_pulls` look-ups follow the rule of `GET your-turn/detail`: a user reads only a repository the user owns (`ownsRepo`). An unknown repository and another person's repository get the same answer. The repository's own GitHub sign-in is used, never the server's login for a user; a repository that uses the server's login is refused. A local project has no issue on GitHub and no pull request, and is answered as such.
- **Only read calls, with checked values.** The `gh` calls are `issue view` (fields `number,title,state,labels,comments` and `closedByPullRequestsReferences`), `pr list` with `--head` and a pull request's `api` GET, and the timeline `api` GET of an issue. The store accepts only these forms (`isLookUpCall`); a number is a checked integer and a branch name must match `BRANCH_PATTERN` (no leading `-`, no `..`). Issue text never goes into a command line. No token reaches the model call, and the `gh` environment is the repository's own.
- **Comments and titles are untrusted.** Each text from GitHub (title, label, comment, branch, check name) passes `guardedLine` on its own: the whole original text is checked with its line breaks first, then made one line, and it is checked again after the flattening. A secret is removed. Text that reads like an order is replaced by `(held back)`. A text too long to check is held back as a whole.
- **Capped reads.** At most 5 pull requests are shown, the timeline is read for at most 3 pages, and at most 6 comments are shown (default 5). Each source handed to the model is split into small pieces of whole entries; a source that is held back or cut is named in the look-up's note.
- **Outside address.** `github_status` reads one fixed address (`https://www.githubstatus.com/api/v2/summary.json`) with no token, no cookie and no redirect (`redirect: "error"`). The time limit of 5 seconds covers the headers and the body together, and the body is limited to 512 KB while it is read. An unreachable or late page, or an unreadable answer, gives one fixed note and no source. Every field of the page is validated and treated as untrusted text.
- **Known limits.** The linked pull requests come from `closedByPullRequestsReferences`; its shape was tested only against the fake `gh`, so a field that is missing is reported as "manual links not read" and an entry of another shape is skipped. Two comments that together read like an order can be held back as one source; nothing unsafe is shown, but the comments are not shown either.
- **Not yet covered.** `list_runs` and `show_run` still make their text one line before the check, so a line that reads like `system:` could pass; this is a follow-up to #973.

## Ask Foundry log look-ups (#971)

Ask Foundry can read the log of one step (`step_log`) and the failing tests of a run (`failing_tests`) while it answers (`src/server/help-log-tools.ts`, `src/help/log-read.ts`). **Log text now goes to the model**, which it did not do before: this is the new exposure.

- **Same rule as the transcript route.** A log look-up passes the rule of `GET runs/:id/transcript/:n` for the account as it is now. A role that may not read a transcript gets the fixed sentence "Refused: your role may not read the logs of a run." The asker must also own the run (archived runs included), also for an administrator; another account's run gets the same answer as an unknown one.
- **Path inside the run folder.** The log path is checked as written and again after it is resolved (real path, and the file actually opened). A log outside the run folder is refused with a fixed sentence, and a missing log gets a fixed answer.
- **Bounded reads.** A tail reads at most 128 KB from the end; a search or a test log streams at most 4 MB and stops at the cap. A read never loads a whole log, and the window is the only text the look-up sees.
- **Guard before cut and numbering.** Lines are made readable, private key blocks are masked over the whole window, and secrets are removed (`guard.ts`, with `help.sensitive_patterns`, and the `keepLines` option so removals keep the line numbers) before any line is cut or numbered. Lines that read like an order are held back. A window that is cut at its edge is checked with the context beside the edge, so a secret split by the cap is still removed.
- **Fixed notes.** The tool note holds only fixed words and numbers; the search text is guarded before it is used. A line is cut to a fixed length.
- **Load-sensitive marks (#954).** `failing_tests` also names the failing test files the Foundry marked as load-sensitive. The marks are about the Foundry's own tests, so they are added only for an administrator and only for a run in the Foundry's own repository. Only the file name and a count go to the model.
- **Remaining risk.** The guard recognises known kinds of secret and the patterns that the administrator configured. A secret of a kind it does not know, in a log the asker may read, reaches the model and the model provider as text. Lines that an answer cites are only those the server gave it.

## Ask Foundry workspace look-ups (#972)

Ask Foundry can look at a run's workspace while it answers: `workspace_status`, `workspace_diff`, `workspace_log` and `read_file` (`src/help/workspace-paths.ts`, `src/engine/workspace-read.ts`, `src/server/help-workspace.ts`, `src/engine/diff.ts`).

- **Same rule as the diff route.** A look-up is allowed only when `GET runs/:id/diff` would be: the same `changesHidden` check as `api-runs.ts`, so a run that works in the server's folder shows its changes to an admin only. An unknown run, another account's run and a hidden one give the same answer.
- **Git with fixed arguments.** Git runs with an argument array and no shell, from the allowlist that `runDiff` uses, with `GIT_OPTIONAL_LOCKS=0`, a time limit, `--no-ext-diff --no-textconv`, and the `SAFE_OPTIONS` of `diff.ts` (no fsmonitor, hooks path, attributes or excludes file from the workspace). Status and the unstaged check ignore submodule changes (`--ignore-submodules=dirty`), so a submodule's own git settings are never run; the cost is that status does not report changes inside a submodule. The index and HEAD are read from a private copy, so the workspace's own `.git/index` is not written; its modification time is kept so git does not miss a very recent edit. A test checks that files, `.git/index` and HEAD are unchanged after each look-up.
- **No model text in a command.** A path from the model is checked (`isWorkspacePathSyntax`, `checkWorkspacePath`) and goes only after `--` as a checked argument. Nothing else from the model reaches git.
- **Paths.** `read_file` refuses absolute paths, `..` and empty parts, and a link whose target lies outside the workspace (the file is read through a short-lived process that first confirms it is inside the checked folder). The asker's own rights are checked again for each call.
- **Secret names are never read.** A file is refused by name, with a fixed sentence, when its name is `.env*`, `*.pem`, `*.key`, `id_*`, or it lies under `.git/`. This is a recommendation (issue #972, Q1 option b) and it does not depend on the guard: the guard only catches known patterns, so these files never reach the model. Binary files and files too large to check are not shown.
- **Guarded text, capped.** Diff and file text pass the secret and instruction guard before the model sees it. Each look-up has a read cap (`STATUS_ENTRIES`, `LOG_MAX`, `FILE_LINES_MAX`, `TEXT_CHARS`); a cut is named in the result. A reply may cite a file and line range; the link opens the run on **What changed**.
- **Remaining risk.** A diff section is checked on its own. A multi-line secret that starts outside the section shows only its middle lines, which the secret filter cannot recognise, so such a secret can reach the model. Large diffs that cannot be checked in full are not shown; the asker can ask for one path instead.
- **Remaining risk (shared).** The daily budget and the model CLI limits described above apply to these look-ups too; a misled model can read only the workspaces that the asker may read.

## Ask Foundry resume from a step (#1106)

Ask Foundry can resume a run from an earlier step (`resume-from-step`, `src/help/contract.ts`, `src/server/help-actions.ts`, `src/help/grants.ts`, `src/help/turn.ts`).

- **Admins only, own runs only.** The action is in the roles of `resume-from-step` (admin only). The preview, the confirmation and the start check the route rule of `resume` with `from` (`checkResume`, SR-4: a user gets 403) and that the run belongs to the asker, also for an administrator. Another account's run gets the same answer as an unknown one.
- **The step comes from the asker, from the run's history.** `stepsOf` gives the steps in the run's history that its flow still has, each once, and only ids that match `STEP_ID`. The preview without a step returns that list and no token. A step not in the list is refused (`bad-step`), at the preview and again at the confirmation. The model is told never to name a step (`src/help/turn.ts`), so no model text reaches `from`.
- **The token is bound to the step.** `GrantBinding` carries the optional `step`, and `sameBinding` compares it. A confirmation with another step, or without one, does not match the grant. A new preview for the same reply action replaces the older grant, whatever its step.
- **Checked again at the confirmation.** The state version (which hashes the run's `from`) must still match the preview, and the step is looked up again in the run's history at that moment. Ask Foundry, the action and the account's rights are checked again, and the run must not be active or queued, nor a refinement run.
- **Read back, not assumed.** The result says "done" only when the newest resume of the run went on from the chosen step (`resumeLog`); otherwise it is "unconfirmed" and shown as partly done.
- **Remaining risk.** Going back to a step runs that step and the ones after it again, so their side effects (for example pushes, comments or deployments already made) happen again. The effect text says that the step and the ones after it run again, and the undo text says that what they did is not taken back; the undo is only cancelling the run.

## Ask Foundry fix a run's workspace (#951)

Ask Foundry can run commands in the workspace of a stuck run and resume it (`workspace-fix`, `src/help/workspace-commands.ts`, `src/engine/workspace-fix.ts`, `src/server/help-workspace-fix.ts`). The commands are proposed by the model, so they are treated as untrusted, and it is **ask first**.

- **Admins only, own runs only.** The checks of **Resume the run from a step** apply, for every press. The run must have failed, stopped or been cancelled and not be queued or active. Only a clone inside the run's own folder is changed (`.git` must be a real folder); a run in the server's folder, a branch of it or a team's workspace is refused.
- **An allow-list, and no shell.** A command is a list of words, started as a program with arguments: no `sh`, so no quoting or `;` has a meaning. `checkFixCommand` allows package installs without package names, the repository's build, test and install scripts and the run's own build and test commands, `magick`, `sips`, `cwebp` with files inside the workspace (no `|`, `@`, coder prefixes, `-script` or `-define`), and a few forms of `git status`, `diff`, `add`, `checkout --ours/--theirs` and `rm --cached`. A proposal with one command off the list is dropped; the list is checked again at every press.
- **What is shown is what runs.** The first press shows the commands and the text of the scripts. `shown` is a hash of these, the step, the run's state and a snapshot of the workspace (HEAD, index, files, `.git/config`). The dry check runs only for that hash, and the token of **Run it** is bound to it; the workspace is looked at once more with the run's driver lock held. A command or script that the secret filter would change is not run.
- **Always sandboxed.** Every command, also of the dry check and of an administrator's run, runs in the profile of `sandbox-exec` used for user runs: no read of the data folder, other runs, the home folder or the Keychain, writes only in the run folder (for the dry check only in a throwaway copy, from which the real workspace cannot be read). The environment is the short one without tokens, keys, ssh or the `step_env.pass` list. Only an install may connect out, to port 443; the others may not connect at all. Without a working sandbox nothing runs.
- **Recorded.** An audit line is written before the dry check and before **Run it**; if it cannot be written nothing runs. The step `owner_fix` in the run's history holds who approved, the commands, the output and the diff, with secrets removed and files with secret names left out.
- **Remaining risk.** A build or install script is code of the repository, and the dry check and **Run it** execute it; the sandbox is the limit, not the allow-list. An install can reach any host on port 443 (Seatbelt cannot limit by host), and can send what is in the workspace there, as a user's run can. A script that behaves differently the second time can change other content in the files that were shown; other files stop the resume. Ignored files are neither listed nor compared. The resumed run commits what is staged, so look at the diff before you press **Run it**.

## One-off repository changes a story needs (#952)

A question of kind `owner_action` can name commands; **Your turn** and Ask Foundry can run them and push (`src/queue/owner-change.ts`, `src/engine/repo-change.ts`, `src/server/repo-change.ts`). The commands come from the planner, which reads untrusted issue and repository text, so they are untrusted, and it is **ask first**. The model of Ask Foundry never writes them: the server reads them from the Foundry's own comment on the story.

- **A very small allow-list, and no shell.** `git rm`, `git mv` and `git update-index --chmod` with plain paths. They run no code of the repository and add no new content. Hooks are switched off in the clone, pathspecs are literal, and files that hold checks, hooks, rules or agent settings are refused, both in the command and in the resulting change.
- **Who.** The rule of **Your turn** (or of a story action), and the owner of the repository's watcher; an administrator only for their own, or for a watcher of `config.yaml`. The push uses that repository's own sign-in (an app token limited to `contents: write`), never the server's in place of a stored one.
- **Where.** The develop branch or a feature branch; never a production, default or protected branch, and no force push. The autonomy level must allow a push, and the repository's rulesets decide at the push.
- **What is shown is what runs.** `shown` hashes the repository, the branch, the question comment, the commands, each changed file with its old and new content ids, and the commit message. **Run it** makes the change again in a new clone and pushes only when the hash is the same, after the question and the rights are checked once more. The approval is written to the audit log before the push; if it cannot be written nothing is pushed.
- **Remaining risk.** A removal or a move can break a build; look at the file list. The policy engine of runs (`policy` settings) is not asked, because no run does the push. Someone with write access to the issue comments of the Foundry's account could change the commands; the person sees them before the press.

## Ask Foundry story actions (#1105)

Ask Foundry can restart a story and give it the go (`restart-story` and `go-story`, `src/server/help-story-actions.ts`, `src/help/contract.ts`, `src/help/turn.ts`). A story is named by its repository and issue number in the answer's `about`.

- **Only stories the asker may act on.** The watcher is found first, from the issue watchers of the repository that track or hold the issue (otherwise all of them). The asker must pass the rule of **Your turn** (`your-turn/act`) for that watcher. If not, the answer is 404 "story not found", the same as for an unknown story. Another watcher is never put in the place of the story's own (`storyWatcherFor`, `storyWatchers`). More than one watcher, or a switched-off one, is refused (409 `not-applies`).
- **Only the watcher's own sign-in.** GitHub is reached with the watcher's stored credential (`signIn`). The server's login is never used as a fallback, and a sign-in that does not work is refused (409), not replaced. A local story is read and written under its own lock, with the check again under the lock.
- **Checked again at the confirmation.** The version of the story hashes the watcher id and its label names, the story's state, labels, kind (epic) and whether it is a pull request. A change since the preview gives 409 `stale` and nothing changes. The asker's rights, the switches and the action's role are checked again.
- **Refusals in the words of the rule.** A pull request, a closed story, an epic for `go-story` (also an epic by its tracking body, not only its kind), a label that is already there (`go-story`), and a story with neither label (`restart-story`) are refused at the preview and again at the confirmation. A broken local story is refused before the change (its read rejects); it is never read as valid.
- **Only the watcher's labels.** The labels removed are the watcher's failed and needs-information names, and the label added is the watcher's build label (`go` on a local story). The label names in the words are cut to a fixed length and have control characters removed. No text from the model reaches GitHub.
- **Read back, not assumed.** The story is read again after the write, and the result is `done`, `partly` (some of the labels changed, others not), `not-done`, `missing` or `unconfirmed`. A local write that fails after the file was saved is read back too. The audit line `help-action` records each confirmation.
- **Remaining risk.** The asker's rights decide only whether Ask Foundry may ask for the change; the change itself is made with the watcher's sign-in, which may have more rights than the asker. A removed build label does not undo work that has already started. `go-story` starts a build when a slot is free, and that build costs money, as it does when the label is added by hand.

## Ask Foundry retry with a hint (#1107)

Ask Foundry can retry a failed story with a hint the asker writes (`retry-hint`, `src/server/help-story-hint.ts`, `src/server/story-retry.ts`, `src/server/turn-actions.ts`, `src/help/contract.ts`, `src/help/turn.ts`, `src/help/grants.ts`). The comment and label writes are shared with the run page's **Retry with a hint**, so both post the same text.

- **The asker's text, never the model's.** The hint comes only from the asker, typed in the preview. The model is told never to write it (`src/help/turn.ts`), and the preview without a text asks for one. The text is not kept on the server: the confirmation binds to it by its SHA-256 (`textDigest`, `src/help/grants.ts`), so a changed or missing text does not fit the token and is refused.
- **Same checks as the run page.** The hint is refused when it is empty, longer than 60,000 characters, or holds a Foundry marker (`badText`), and when the asker's name holds a marker. The comment is composed with `composeComment("retry_hint")`, the same text as the run page.
- **Only stories the asker may act on, with the watcher's sign-in.** The checks of the other story actions apply (see "Ask Foundry story actions (#1105)" above), and the comment and label are written with the watcher's sign-in only. The closed-issue check and the failed-label check run at the preview and again at the confirmation.
- **No double post.** Before every post the story's comments are read for the same hint (`hintOnStory`), not the server's memory, so a second confirmation, a restart of the server or a retry after a partial failure does not post it twice. A local story checks the same under its own lock (`guard` in `LocalStore.comment`), and the label is removed under that lock too.
- **Partial failure is reported.** If the comment is posted and the label is not removed (or the reverse), the read-back says so: `partly`, with what was posted and whether the label is still there. If a post fails and the story cannot tell whether it landed, the result is `unconfirmed`. Each GitHub call has a limit of 15 seconds.
- **Refused stale, and busy.** A story that changed since the preview (labels, state or kind) gives 409 `stale` and nothing changes. A second confirmation for the same story while one runs is refused.
- **Remaining risk.** The hint is posted as the asker typed it, on the story, where anyone who can read the issue sees it. It is not checked for secrets or personal data the way a question to the model is (see "Secrets and copied text" in the user guide), so the asker must not type a secret into it. The asker's rights decide only whether the retry may be asked; the post uses the watcher's sign-in, which may have more rights than the asker. Removing the failed label does not undo work that has already started.

## Ask Foundry answer a question (#1108)

Ask Foundry can answer the question the Foundry asked on a stopped story and restart it (`answer-question`, `src/server/help-story-answer.ts`, `src/server/help-story-actions.ts`, `src/server/help-story-hint.ts`, `src/server/turn-actions.ts`, `src/help/contract.ts`, `src/help/turn.ts`). It posts public text in the owner's name, so it is **ask first**: nothing is posted before the **Run it** press.

- **The asker's text, never the model's.** The answer comes only from the asker, typed in the preview. The model is told never to write it (`src/help/turn.ts`), and the preview without a text asks for one. The confirmation binds to the exact comment by its SHA-256 (`textDigest` of the composed comment, which holds the asker's name), so a changed text or name does not fit the token and is refused.
- **Same checks as the hint.** The answer is refused when it is empty, longer than the comment limit, or holds a Foundry marker (`badText`), and when the asker's name holds a marker. The comment is composed with `composeComment("answer")`, the same text as the run page's answer.
- **Only stories the asker may act on, with the watcher's sign-in.** The checks of the other story actions apply (see "Ask Foundry story actions (#1105)" above). The comment is posted and the label removed with the watcher's sign-in only; the comment is signed with the asker's name in its text, not used as the account that posts.
- **The question is read again.** The open question is found from the watcher's hold on the story and the Foundry's own comment (`foundryComment`, only by the account the Foundry posts as). At the preview and again at the confirmation the server refuses (409) when the story does not wait for an answer, or when someone already answered it. At the confirmation the question's digest must match the one in the token, so a question changed since the preview gives 409 `stale` and nothing is posted.
- **Approval recorded first.** The audit line `help-action` with `approved`, the comment's digest and the question's digest is written before the first post. If it cannot be written, the action stops with 503 and nothing is posted.
- **No double post.** Before the post the story's comments are read again, as for a hint (`writeHint` in `src/server/help-story-hint.ts`, shared with **Retry the change with a hint**), so the same answer is not posted a second time; a retry after a partial failure then only removes the label. A second confirmation for the same story while one runs is refused.
- **Partial failure is reported.** The read-back says whether the answer was posted and whether the label was removed; a partly done result names what is still there.
- **Remaining risk.** The answer is posted as the asker typed it, on the story, where anyone who can read the issue sees it. It is not checked for secrets or personal data the way a question to the model is, so the asker must not type a secret into it. The asker's rights decide only whether the answer may be asked; the post uses the watcher's sign-in, which may have more rights than the asker. Removing the label starts the story again, and work that has started is not taken back.

## Ask Foundry file a draft as a story (#1109)

Ask Foundry can file a draft of an answer as a new story (`file-story`, `src/server/help-file-story.ts`, `src/help/store.ts`, `src/help/contract.ts`). The draft is named by its message and index; the server builds the title and body that are filed from the stored draft, never from the request.

- **Only a repository the asker may act on.** The watcher is found by `repoWatcherFor`: the account must pass the rule of **Your turn** (`your-turn/act`), and the watcher must be the owner's (or the account an administrator). Without that, the answer is 404 "repository not found". More than one issue watcher of the repository, or a switched-off one, is refused (409 `not-applies`), so the story never goes to a watcher picked by chance.
- **Only the watcher's own sign-in.** GitHub is reached with `signIn` for the watcher; a sign-in that fails is refused, not replaced by the server's login. A local project is written under its own lock, and the check runs again under that lock.
- **The text is built by the server and checked.** `filedText` removes control characters and HTML comments (closed or not: no hidden text and no Foundry marker), runs the secret filter with `help.sensitive_patterns`, and cuts title and text to `TEXT_MAX`. A draft that cannot be checked for secrets, or that is empty afterwards, is refused and nothing is filed. The story is created with no labels.
- **Checked again at the confirmation.** The version hashes the watcher's id, repository, id of the repository and owner, enabled flag, the sign-in's stamp, and the filed title and body. A change since the preview gives 409 `stale`. The asker's rights, the switches and the action's role are checked again.
- **Filed at most once.** The draft is reserved in `help.json` (`reserveFiling`) before the story is created. A second confirmation, a repeated preview of a filed draft (409), or a retry after a crash or a timeout finds the reservation and creates nothing. The reservation is released only when the check under the local lock refused before anything was written. After a failed or unconfirmed create the draft stays reserved. A story created by a local write that failed after the file was saved is reported as partly committed, not as filed twice.
- **Read back, not assumed.** The new story is read again and the result is `done`, `missing`, `unconfirmed` or `partly` (a local file not committed with git). The words name the story and its address or file. A local story's read-back and a GitHub timeout (`GH_TIMEOUT_MS`) count as "unconfirmed", never as a second try. The audit line `help-action` records each confirmation, without the text of the draft.
- **Remaining risk.** The draft is written by the model and checked only by the secret filter and the markers; a secret of a kind the filter does not know, or text that reads like an instruction, is filed as plain text in the story, where anyone who can read the repository sees it. The story has no labels, so the watcher does not start it on its own. The change is made with the watcher's sign-in, which may have more rights than the asker. A server stopped after the story was created but before its result was stored leaves the draft reserved and the result unshown; it is not filed again, but nothing in Ask Foundry says that it was.

## Ask Foundry watches a run (#953)

Ask Foundry can follow a run and report its end in the conversation (`watch-run`, `src/help/watch.ts`, `src/server/help-watch.ts`).

- **Own runs only.** The preview and the confirmation check the rule of `GET /api/runs/:id` and that the run belongs to the asker, also for an administrator. Another account's run gets the same answer as an unknown one.
- **Checked again when it reports.** The account is read at every look. A blocked or removed account is told nothing, and a run that is no longer the account's own is dropped without a word.
- **No text of the run.** The message and the push are the server's fixed words with the run id and a step id that has the shape of one. No reason, log, task or output of the run is copied, so no secret and no injected text reaches the conversation, Slack or the notices.
- **The investigation is an ordinary question.** It goes through the same admission as a typed one (switches, audience, questions per day, budgets) and writes an audit line (`help-ask`, `watch`). A watch starts at most one.
- **Pushes go to administrators' channels only.** The macOS, Slack and program channels are the server's; only an administrator's watch uses them.
- **Bounded.** At most 10 runs per conversation, each for at most 24 hours.
- **Remaining risk.** A question can be asked, and its cost spent, up to 24 hours after the person confirmed the watch, while they are away. The confirmation says so, and the daily limits apply.

## Ask Foundry acts alone, then says so (#955)

With `help.act_alone` on, Ask Foundry carries out a resume of a failed run, a restart of a failed story or a watch without a press (`src/server/help-alone.ts`, `src/help/alone.ts`). **This removes the press, which was the main defence against a misled model**, so it is off by default and narrow.

- **Prompt injection.** The model reads logs, issue text, comments and workspace files, all of which others can write. Assume such text can make the model propose any action on the list. Three things it cannot do:
  - **Choose which action runs alone.** Only the actions with the repair class `auto` (#915) can: `resume-run`, `restart-story`, `watch-run`. Everything else keeps the press.
  - **Start one nobody asked for.** The server reads the asker's own question, not the answer or anything the model saw: it must be a plain order for that change (`asksFor`, an allow-list: the whole message is short orders; a question mark, a quote or any other word means a press).
  - **Choose the target.** A run or story the question names is the only one that counts; otherwise it is the one of the page. A bare `#N` is tied to the page's repository or the only watched one (`pointsAt`).
- **The same checks as a press.** It goes through the preview and the confirmation: switches, account, role, ownership, state version, the closed-issue gate, the read-back and the audit line. A run of another account is never touched; for a story, an administrator acts alone only on their own runs, or on runs with no owner.
- **Never over a person's decision.** Only a `failed` run: not a stopped, waiting or cancelled one. Not a run that holds content for approval (a resume by an account would approve it), and not one refused by autonomy or a policy. Not a story that waits for an answer or never had the build label.
- **No new way to a repository's protected branches or to more spending.** Only unchanged built-in story flows (for a restart, also the flow the watcher would load now), and nothing while Hotfixes are on. Budgets, autonomy levels and policies apply to the resumed run as always. Nothing here changes settings, permissions or limits, and no action of Ask Foundry can, so it cannot switch this on. Only an administrator can (`PUT /api/config`, never in a service account's scope).
- **Not automated.** `go-story` (it approves an issue's text to be built, and starts new paid work), `retry-hint` and `answer-question` (they post text in the asker's name, which the model may never write), `file-story` (model-written text, possibly from untrusted input, would be published without anyone reading it, and cannot be deleted), `resume-from-step` (the asker picks the step, and side effects happen again), `workspace-fix`, `repo-change` and `cancel-run`.
- **Bounded.** One action per question; at most 2 per run and per story in 30 days, kept in `help-alone.json` so a restart gives no new tries; the question after a watched run failed never acts, so a watch cannot loop.
- **Recorded.** An audit line before the action (nothing happens if it cannot be written) and one with the result, both marked `alone`; the repair log for the daily digest; and the answer says so.
- **Remaining risk.** The resumed run **does** what its flow does: it can push a branch, open or merge a pull request into `develop` and comment, as it would have before it failed, and it costs money. A run that failed because it did something harmful is started again, up to the cap. The request check reads words only: pasted text that is by itself a plain order ("resume it", with no quote marks) counts as the person's request. Injected text can still decide whether the model proposes the requested action, and what the answer says around it.

## Ask Foundry acts alone on an investigated failure (#1603)

With `help.self_heal.enabled`, `help.act_alone` and `help.actions` on, the investigation of a failed story run (#1602) may carry out one safe repair without a person: resume the run, retry the story with a hint, correct the story's status label, or file a story about the failure (`src/server/help-self-heal-act.ts`, `src/help/self-heal-answer.ts`, `src/help/self-heal-acts.ts`). The model's answer is the input, so it is treated as untrusted.

- **Only the four repairs.** The answer names one repair in `action`; anything else, a proposal that also carries a change, or a dropped answer goes to the owner as a question. The "never" list of #955 (merges or releases to `main`, secrets, force pushes, deleted data, spending limits, turned-off checks) is never acted on. Hotfixes on means no resume and no retry.
- **Model text in the outward actions.** The hint is posted on a story, and the story may be public, so it must be plain text (no path, no address of a file, no command starting with `/`), is fenced in the comment, and the comment is signed "Self-healing". A filed story has fixed fields only: its title and text come from the flow, the step and one line of the cause, with the same secret and path checks as other filed text, and it gets no build label. Nothing a filed story says is run by the Foundry.
- **Same checks as a press.** Each repair uses `prepareAnyAction` and `confirmAnyAction`, with an administrator's account and an in-memory proposal in place of a conversation. The switches, the run's state and owner, the story flows a restart needs (`watchersRunStoryFlows`) and the gate of #955 are checked again before each write. Switching a setting off between the investigation and the change stops it.
- **Bounded.** At most one repair per failure. Together with Ask Foundry's own actions alone, a run or a story gets at most 2 in 30 days (`reserveAlone`, `help-alone.json`).
- **Recorded before the change.** The intent is saved to `help-self-heal-actions.json` and an audit line (`help-action`, "alone, self-heal") is written first; if either cannot be written nothing changes. A change whose outcome is not known after a restart is recorded as `unconfirmed` and is never repeated. The repair log gets a `self-heal-action` line (class `auto`), so the daily digest lists it.
- **Remaining risk.** A misled model can still choose a repair that is allowed but wrong: a resumed run does what its flow does (it may push, comment, or spend money, as before), a retried story runs again with the hint, and a filed story is public and cannot be deleted by the Foundry. The only checks are the cause's literal form and the fixed fields. The owner sees each action in the status comment and the audit log; turning off `help.act_alone` stops all of them.

## Stories tested together before develop (#1001)

- **What is new.** Waiting runs leave an offer (branch name and commit) in the lock folder of their repository, and the run that has the merge turn may push their commits to `develop`.
- **Checks.** An offer counts only while its run waits for the merge turn, its branch has the feature prefix, and the branch on the remote is still at the offered commit. A story offers itself only with a current reliability approval. `develop` gets only a commit that `test_develop` passed. A story that stopped waiting is taken out before the push. A waiting run believes it is merged only when git shows its commit in `develop`.
- **Remaining risk.** The lock folder is writable by the shell steps of other runs of this machine (as the locks themselves are). Code run by a test step could forge an offer for a branch that is already on the remote. `merge_batch_size: 1` turns batching off.

## Moving, backups and one active install (#1047)

A bundle (`scf data export --out`, or a scheduled backup) is a copy of the data folder.

- **Secrets.** They are left out unless the whole bundle is encrypted with a passphrase (`--encrypt`, or `backup.passphrase_file`, which only its owner may be able to read). On systems without the Keychain, restoring them also needs the credential key (see "Encrypted secret file without the Keychain (#1234)").
- **Import.** A bundle holds settings and flows that run commands on the computer, so import only a bundle you made. A dry run writes nothing, and after an import the watchers, schedules and queued runs wait for an administrator's confirmation.
- **Two Foundries.** A retired install does no work. Status comments carry an install id, and watchers pause when another one is seen. A data folder copied by hand has the same id and is not noticed.
- **Remaining risk.** A bundle that is not encrypted can still hold private data, such as run history. Keep it as safe as the data folder itself.

## SonarQube projects on a shared server (#1223)

The Foundry makes one project per repository on the SonarQube server of Settings (`scf-repo-<id>`, visibility private). A scan sends the repository's code to that server, so the code is only as private as the server.

- **Who can see the code.** A private project is visible only to the users the server gives access to. The token's user creates the projects and is their creator, so give that user only what it needs (Create Projects and Execute Analysis). Anyone with administration rights on the SonarQube server can see every project, as on any shared server; the Foundry cannot limit that. Keep the server's users to people who may read every repository the Foundry watches.
- **Compared with Foundry permissions (#1350).** Access to a project is decided only by the SonarQube server's own users and permissions. The Foundry's rights do not carry over: a Foundry user who may use a repository (roles, workspaces, the owner of a run, #817) can still lack access to its project on SonarQube, and a SonarQube user who has no Foundry account can see every project the server gives them. The Foundry does not manage the server's users or project permissions, and it does not limit what the server shows. Only the administrator of the SonarQube server can change who sees the code.
- **Who can change the server.** Only an administrator of the Foundry can store the token or set the address. A repository's switch (**Scan with SonarQube**) is in its Run settings; off means no project is made and no scan is run for that repository.
- **Names.** The project name is `owner/name` (or the name of a local folder, never its path). The key is the Foundry's record id, which holds nothing of the repository's content.
- **The token.** It is kept in the secret store (the macOS Keychain, or the encrypted `secrets.json` on other systems; see "Encrypted secret file without the Keychain (#1234)"). The Foundry reads it to check the connection, to look up a project, to make a project and for the daily scan. The scan steps (`sonar_scan` and `sonar_fix_rescan`) of the unchanged built-in `release-daily` flow and their scanner get it in their environment. It is never written in plain text to a record, a log, an answer or an agent's environment. A failure shows a fixed text.
- **Removal.** Removing a repository in the Foundry does not delete its project on the server. The project, and the code in it, stays until someone deletes it in SonarQube.
- **Remaining risk.** A server that the Foundry reaches over `https` but does not run itself (a hosted SonarQube) holds the code under that provider's terms. Only send a repository to a server you trust with that code.

## Encrypted secret file without the Keychain (#1234)

Off macOS, stored credentials and tokens are kept in `secrets.json` in the data folder (see the USER_GUIDE, chapter 7). The macOS Keychain is unchanged.

**Protected against.**
- **A copy of the data folder** (a backup, a stolen disk, a copy by hand). Each item is encrypted with AES-256-GCM under a key derived from the master key. The service and account names are bound to each item, so an item cannot be moved to another name. Without the master key the values cannot be read.
- **Plain text on disk.** No value is written unless it is encrypted. With no master key the Foundry refuses to store a credential and changes nothing.
- **Where the key is kept.** The master key comes from outside the data folder: a file named by `SCF_CREDENTIAL_KEY_FILE`, a systemd credential `scf-credential-key`, or a Docker secret `scf-credential-key`. It is read and never written by the Foundry, and is not part of a backup bundle.
- **A key kept beside the data.** The master key must not be inside the data folder, also not through a symbolic link. A key file named by `SCF_CREDENTIAL_KEY_FILE` must be owned by the current user with no group or other permission bits (Windows: the operator confirms the ACL with `SCF_CREDENTIAL_KEY_ACL_CHECKED=1`).
- **Leaks in answers, logs and steps.** Secrets are not returned by the API. The key's value is hidden by the redactor, and the key variables (`SCF_CREDENTIAL_KEY_FILE`, `SCF_CREDENTIAL_OLD_KEY_FILE`, `SCF_CREDENTIAL_KEY_ACL_CHECKED`, `CREDENTIALS_DIRECTORY`) are removed from the environment of every step. A fixed message never names the key, its file content or its path.
- **Half-done key changes.** `rotate-key` rewraps `secrets.json` before it rotates the data key, under the auth lock; a restart in between leaves a store that still reads, and a second run finishes the change.

**Not protected against.**
- **A process that can read both the key and the file.** The encryption protects only a copy of the data folder taken without the key. Any process that can read the master key (its file, the systemd credential or the Docker secret) and `secrets.json` can decrypt every item. That includes a process of the same user or running as root, and the Foundry server while it runs (the key is in its memory).
- **Compromise of the running server.** Decrypted values are in memory while the server uses them. A process that can read the server's memory gets them.
- **Key rotation.** `scf credential rotate-key` rewraps the live `secrets.json` under the new key, then rotates the data key of the stored credentials. It does not touch backups or other copies; those still open with the old key. Destroying the old key makes them unreadable. Rotation does not change the secrets themselves: a token that may have leaked must be replaced at its service.
- **Key loss.** Without the key every item in `secrets.json` is gone (stored credentials, the Claude and SonarQube tokens, the SMTP password, AI account secrets), and nothing in the Foundry or in a backup recovers them. Keep a copy of the key apart from the data folder and its backups, as safe as the secrets. After a loss, each secret must be got again from its service and stored again. While `secrets.json` still holds items made under the lost key, storing under a new key is refused with "not made with the current credential key".
- **Backups and recovery.** A bundle holds `secrets.json` and `credentials.json` only when it is encrypted with a passphrase (see "Moving, backups and one active install (#1047)"), and never holds the key. A restore needs the key that its `secrets.json` was encrypted with. That can be an older key than the one configured when the bundle was made: after a new key is configured, the file stays under the old key until `scf credential rotate-key` runs or a secret is stored. Keep each key until no backup made under it is needed. Give that key as the current key, or as `SCF_CREDENTIAL_OLD_KEY_FILE` together with a new key and run `scf credential rotate-key`. Keep the passphrase too; it is a separate thing from the key.
- **Metadata.** The service and account names, the number of items and the file sizes are not encrypted.
- **Unchecked setup.** The Foundry does not check who owns a Docker secret or a systemd credential, nor the Windows ACL (the operator confirms it). Tests cannot change file owners, so the owner check is tested only for the files the test can create.
- **Steps that already hold a token.** A token variable set for the server (for example `CLAUDE_CODE_OAUTH_TOKEN`) is passed to agents as before; this change does not stop that (see "Credential leakage").

**Check.** `scf credential check` reads the master key, decrypts every item and every stored credential, and writes nothing. `scf credential rotate-key` is the way to change the key. See the USER_GUIDE for the commands and the messages.

## Container published port (#1370)

In a container, the server listens on all addresses inside it, so a port the host publishes can reach it. The server cannot see how the host bound that port: a request through a port mapping comes from the container network's gateway, not from loopback. Without a choice, such requests are refused as plain HTTP from another computer (`HTTPS required`). `SCF_TRUST_GATEWAY` (`1` for the default gateway, or an IPv4 address) makes that one peer count as this computer: no HTTPS, local access, and its sign-in throttle is keyed by the forwarded address. Outside a container nothing changes. The rule is in `src/server/gateway.ts` and `src/server/net.ts` (`access()`, `isTrustedPeer()`).

**Protected against.**
- **Other computers, by default.** Without `SCF_TRUST_GATEWAY` nothing changes for a request through a published port: it needs HTTPS or `allow_insecure_http`, as before.
- **Other containers on the same network.** They reach the Foundry from their own address, not from the gateway, so they are not trusted by the `1` rule.
- **A wrong setting.** An unreadable route table, an invalid value, or the variable outside `SCF_CONTAINER=1` trusts nothing, and the start log says why.
- **A forwarded header from the wrong peer.** `X-Forwarded-For` and `X-Forwarded-Proto` count only from the trusted peer, as before.

**Not protected against.**
- **Anyone who reaches the published port.** With the trust set, every connection that arrives through the gateway is treated as this computer. If the port is published on `0.0.0.0`, a LAN address or without a bind address, other computers on the network arrive from the gateway too and are treated the same way: no HTTPS, and passwords and session cookies cross the network unencrypted. The Compose default binds the port to `127.0.0.1` on the host; the USER_GUIDE warns against any other address.
- **Host processes.** Any process on the host that connects to the published port is treated as this computer (its traffic also comes from the gateway). This is the same trust as loopback on the host, not a separate protection.
- **Wrong gateway.** `SCF_TRUST_GATEWAY=1` reads the default gateway at start. On Docker Desktop the traffic may come from another address; then the trust does not match, and requests are refused as `HTTPS required` (this fails safe). Set the address explicitly in that case. An explicit address trusts exactly that address, so check it before you set it.
- **Unchecked network.** The Foundry cannot check how the host bound the port or which network the container joined. The operator confirms it; the tests cannot run Docker, so the networking was checked by reading the code, not on a real host.
- **Local setup page.** The first admin can be made in the browser with the trust set. Anyone who reaches the setup page first, through a path the trust covers, sets the admin's password; before the admin exists, bind the port only to this computer and create the admin at once.

## Run containers (#1238)

With `containers.runs: on` (#1451, #1452) every step of a run runs in one container made for that run. The container gets only the credentials its steps need (`runCredentials` in `src/containers/credentials.ts`): the agent sign-in of each agent and provider the flow uses, and a read-only GitHub App token for the run's own repository. A step that signs in to the repository runs elsewhere, in the GitHub container (below). The credentials are written to the tmpfs `/scf/secrets` (`noexec`, mode 0600) with `docker exec -i`, on stdin only, so they are not in `docker` arguments, the container's environment or any log. They are gone when the container is removed.

**What an agent in a run container can still do.**
- **Use the network, within the list.** The container reaches the outside only through its run's egress proxy (#1468), which tunnels to the hosts on the run's list: GitHub, the package registries, the model hosts of the flow's agents and the workspace's `hosts`. So an agent can still send what it can read to any of those hosts, and a list host that accepts uploads (for example a public paste or storage host added to the workspace) is an open path. The proxy does not inspect traffic inside a tunnel.
- **Use the GitHub token while the run lasts.** The token is limited to the run's repository and to `contents: read` (clone and fetch). It cannot push, open pull requests or touch other repositories. It is a GitHub App token, so it expires after about an hour; a long run's fetch then fails. A run gets no token when it has no repository, or when its repository uses a personal token or a deploy key, since neither can be limited to reading.
- **Use the agent sign-in while the run lasts.** The sign-in is a copy of the owner's stored Claude token (`scf auth set-token`) or of the AI account's key. These are long-lived: the copy stays valid after the run ends, because the container's removal does not revoke it. The owner may rotate the token. A sign-in for a provider the flow does not use is not given.
- **Use the granted connector tools while the step runs (#2126).** A Claude Code step can call the connector tools it was granted, through the relay. Those calls reach the connector's upstream from the server, so what the connector does with them is what it does outside a container. The step's grant, and the connector's hosts on the run's list, bound them.
- **Use the processors and memory up to the limits.** `containers.cpus`, `containers.memory_mb`, `containers.max_minutes` and the process limit (512) apply to the container.
- **Read the shared cache.** The container can read what the run's own mounts give it: the workspace (read-write), the step requests and results, the Foundry's `tools/`, built code and git hooks (read-only), and the run's files folder (read-write). A step's output is hidden in the run's log where it contains a credential value, but the agent itself sees the value it was given.
- **Read the workspace.** Everything the run's workspace holds is readable and writable by the agent, as in any step.

**The GitHub container (#1522).** A shell step that gets a repository sign-in (`repo_access` with a stored token or the GitHub App) does not run beside the agent. The service pauses the run container and starts a second one on the run's network, with the same workspace and run files and with exchange folders that the run container never sees. It gets the step's sign-in (the App's token for that one repository, or the stored token with the rights its owner gave it) and no agent sign-in, package cache or Docker. It is removed before the run container goes on; when it cannot be removed, the run container stays paused and the run fails.

The agent could have written anything into the two shared folders, so before the step: links and other special files are removed from the run's files; the workspace is refused when it holds a repository other than `.git` or `repo/.git`, or one of those is not a complete plain folder, has settings beyond the allowed keys, or names another repository as `origin`; a saved branch name that git could read as an option or refspec is refused; and git settings from the environment switch off `core.fsmonitor`, submodule recursion and folders that only look like a repository, and replace the checkout's hooks. No other GitHub sign-in of the server is passed to the run container. **What is left:** the agent can forge the files the steps keep, so the gates that read them (approval, tested `develop`, the saved branch name) do not hold against a hostile agent: it could get commits pushed that were not tested or approved. The pre-push hook still protects the protected branches. The step also still reads the workspace the agent wrote. A step or tool that runs a program from the workspace would run it with the sign-in (no built-in step does), and a link in the workspace that points outside it is not removed. A deploy key is not supported in a container. A fresh run whose flow has such a step, and whose repository has neither the GitHub App (with an installation) nor a stored token, stops before its first step (#2078), so no container starts for a sign-in it cannot use; the check reads only the record's method and installation id, never the secret.

**What an agent in a run container cannot do.**
- **Push.** The run container's token cannot push. A push is made only by a step that signs in, in the GitHub container; the autonomy rules are checked on the server before it, and the pre-push hook (read-only, from the Foundry) runs inside it.
- **Reach the server's files.** The engine, `run.json`, the logs and the evidence are not mounted. The files a run keeps (`{{run.dir}}/…`) are in `<run>/files`; the server copies only a fixed list of names between that folder and the run folder (`EXCHANGED_FILES`), and only plain files directly in it (#1522). The content of those files is written by the container. **In a container run the gates that read them (`risky-approval.json`, `risky-stale`, `develop-tested`, `approval.json`, `learn.json`) are not a boundary against a hostile agent**: any process in the container can forge them. A forged `docker-api.json` can make the server open a story about the Docker test environment (its fields are checked strictly), and a forged `baseline-stop.json` can hold the repository's queue. The request folder is read-only, so the agent cannot write a step request.
- **Reach the broker or a connector's secret (#2126).** A connector step in a run container calls its granted tools through a relay on the container's `127.0.0.1` (see `docs/DESIGN.md`, "Connectors in a run container"). The relay holds no broker token and no route address, and the secret is added on the server. The grant check is the broker's, so a tool outside the grant answers 403. The server makes the upstream call itself, and an `http` upstream must be a public address (a loopback, private or host address is refused, also after a name lookup). The container still cannot open the server's port, which is what keeps the token away from it.
- **Get the server's login or other runs' credentials.** A run gets only its own container's credentials. A run has no GitHub token for another repository, and no machine credential.
- **Get a ChatGPT login (#1511).** A Codex step in a container signs in with an API key (or an AI account's key) only. The owner's ChatGPT login (`auth.json`) is never copied into the container. The container's Codex folder is made clean before each Codex step (no configuration, MCP servers, plugins, hooks, skills, `AGENTS.md`, rules or sign-in), and a login Codex writes during the step is deleted when the step ends. The key is the long-lived copy described above. Keeping the login out was decided in #1514 (option C, not lent): a lent login that is taken back after a refresh can be lost if the container dies, and a login with no refresh token has not been checked with the real `codex` CLI. See `docs/DESIGN.md` ("Run container Codex login (#1514)").
- **Reach this computer.** The run container is on its own internal Docker network, which has no route out and no gateway address on the host, so it cannot reach the Foundry server's port, `host.docker.internal`, `gateway.docker.internal` or other local services (#1468). Its only way out is the egress proxy, which refuses private, loopback, link-local and host addresses. A local model (Ollama, LM Studio) is therefore not reachable from a run container. Not checked on a real Docker host yet: a person must confirm it on Docker Desktop for macOS.
- **Keep a privilege.** The container runs with `--read-only`, no privileged mode, no host network, no host PID or IPC namespace and no added capability; the tmpfs `/scf/secrets` is `noexec`.
- **Keep the credentials after the run.** The tmpfs is gone with the container, and a failed write removes the container at once.
- **Fake a step's exit code or hide a crash (#1466).** The exit code comes from `docker exec` and `docker inspect` through the container service, and is kept under `<data>/containers/steps/`, which is not a mount of the run. A container's own `exit.json` cannot change it: a `{"code":0}` written by the container with Docker's 3 fails the step with 3. An out-of-memory or stopped container fails the step with a log line saying so.

**Not protected against.**
- **A credential that is still valid.** The copy of a long-lived Claude token or an AI account key outlives the run. Only the owner can revoke it.
- **A value the agent has already read.** The redaction in the run's log hides a credential value in output the server records; it does not stop the agent from using a value it was given.
- **Unchecked Docker behaviour.** The unit tests use fake services and no Docker Engine. The `container run` job (#2079) runs a short flow on the GitHub runner's Docker Engine (Linux), so the run folder, the `{{run.dir}}` file, the mount of `dist/`, the `repo_access` start, pause and removal, and the cleanup by label are checked there once the job is green; a person must confirm that. Not checked on a real engine: `docker exec -i` stdin on Docker Desktop for macOS, and a tmpfs with `uid=`/`gid=` on Docker Desktop, which are checked by reading the code only. Codex's own sandbox (`read-only` and `workspace-write`) inside a run container, and whether the real `codex exec` accepts the key passed as `CODEX_API_KEY`, were not run; the tests use a fake Codex.

**What the server does with the workspace (#1472).** With `containers.runs: on`, the repository broker does not open the workspace's `.git` for `branch`, `status`, `commit` or `push`: the container runs those git calls. A push comes as a `git bundle` of `HEAD` that the container writes to its results folder. The server copies it without following links (a link, a non-file, a file with more than one link, or one over 2 GiB is refused), verifies it and fetches it into a fresh bare repository the server makes in the run's own folder, then pushes from there with the run's token. So a `.git/config` the agent wrote (`core.fsmonitor`, `core.hooksPath`, a filter, a global or system setting) is never run by the server on this path, and the `unsafeGitSettings` check is not used. The pre-push secret scan and the protected-branch rule still run. A container run cannot clone or fetch through the broker, so it has no server-side checkout to read. Not checked with a real Docker Engine: a person must confirm on Docker Desktop for macOS that the server can read and remove the bundle the container writes, since the file's owner may differ.

## API reviewer (#1629)

An admin can make the reviewer an `api:` model (`api:anthropic:<model>`, `api:openai:<model>`, or the
provider's default model), which is one read-only call through the provider's API with no Claude Code or Codex.
Parts 1 and 2 of #1395 (#1627, #1628) built it; this section is the threat model for the choice on the Models
page and in a repository's roles (`src/server/api-agent-roles.ts`, `ui/agent-roles.js`).

- **Opt-in, per role, off by default.** The reviewer is Codex unless an admin picks an API choice for `reviewer`, globally or for one repository. The coder is never an API model: `roles.coder: api:…` is refused with a 400 (`src/config.ts`, `API_CODER_REFUSED`), in `config.yaml`, on the Models page and in a repository's roles. A choice that has no key on the server is shown as not ready and cannot be saved.
- **Code goes to the provider.** The diff and the files the review asks to read are sent to the provider. The page shows that next to the choice ("API review, no repository search — the diff and requested files are sent to …"), and the run log says the same. The review has no repository search; its only tools are `read_file` and `list_files`, which answer only for paths on the caller's allow-list, relative to the workspace, and never write a file or start a process (`src/steps/api-tools.ts`). Code that must not leave the machine needs a local model or no API reviewer.
- **The key is only in the server process.** The key is read from the server's environment (the provider's `api_key_env`, else `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`) in `src/agents/api-step.ts`. It is not in `config.yaml`, not in an API answer, not in a log line, and not passed to an agent's environment. A run in a run container, or in a run with an assigned AI account, refuses the API reviewer, so the server's key is never used for a run that a container or a user's account should hold.
- **Model output is untrusted.** The review text is data: it is written to the step's log and kept as the step's output, and no step runs it or passes it to a shell. The model has no shell tool.
- **Not protected against.** The provider sees everything in the review's context, and the provider's own retention applies. A key that is leaked from the server's environment (for example by an admin's own shell) is not made safer by this choice.

## Deploy token

The GitHub deploy token (#1789) starts the deploy pipeline. It is stored with `scf auth set-deploy-token`, or with `PUT /api/admin/deploy/token` by an admin, in the Keychain (service `spaghetti-code-foundry`, account `deploy-github-token`) or in the encrypted secret file off macOS (see "Encrypted secret file without the Keychain (#1234)").

**Protected against.**
- **Agent steps and shell steps.** No step of a flow gets the token in its environment: not a Claude, Codex or Copilot step, and not a shell step. Nothing writes it into `process.env`, a plain file or a step's environment. A test runs each kind of step and checks that none of them sees it. Only the server-side deploy call may read it.
- **Leaks in answers, logs and errors.** The value is registered with the redactor (`hideValueSource`), so it is hidden in step output, the run log and the server log, and in API answers and errors. `GET /api/admin/deploy` returns only `{ tokenSet }`, and the status line of `scf auth status` shows only that a token is stored. A failure is logged in fixed words, never with the error text.
- **Non-admins.** The three routes are admin-only, and `admin/deploy` is in the list of paths that no role may be granted.
- **A change that is not recorded.** Each set or clear first writes a pending record (`deploy-token-pending.json`: the action, the actor and the time, never the value). It is removed only after the audit line (`deploy-token-set` or `deploy-token-clear`, without the value) is written. If the process stops in between, the next server start (or the next change) writes one `failed` line that says the outcome is not known. While the lock is held by another process, the server retries after 1, 5, 15 and 60 seconds, then every 5 minutes.
- **A changed token seen by another process.** A change writes a marker (`deploy-token-rev.json`, a random id) before it touches the secret store. A process that sees a new marker reads the stored value again before it hides anything. When the store cannot be read, everything is hidden (the redactor fails closed).

**Not protected against.**
- **An account that can read the secret store.** On macOS anyone who runs commands as the Mac account can read the Keychain item. Off macOS, a process that can read both the credential key and `secrets.json` can decrypt it.
- **The running server.** The server reads the token for the deploy call, so a process that can read the server's memory gets it.
- **A token that has leaked.** Removing or replacing it here does not revoke it at GitHub. Revoke it there too.

Keep the token for a deploy pipeline you trust, and use a GitHub token that can only start that deploy.

## Open findings

Issues are filed without the label `Factory_go`. In this build `gh` was not available, so the
numbers say "not filed yet". The next build files them and writes the numbers here; it files
nothing twice.

| Id | Severity | Finding | Issue |
|---|---|---|---|
| SR-O1 | Fixed | Agent steps were not held by the operating system. Fixed in #302 (shell steps in #304, agent steps in #305). Limits: macOS and Linux (bubblewrap) only, and the macOS tool is deprecated; the token is visible to the agent's shell tool; the lock and hooks folders can be read; Codex read-only steps are held by the outer profile only; Docker steps are held by the container; with `sandbox.user_runs: off` nothing is held; the real CLIs were not run in tests | #302 |
| SR-O2 | Fixed | The steps of a user's run saw the server's whole environment. Fixed in #300; what stays open is listed under "Credential leakage" | #300 |
| SR-O3 | Fixed | Any user could connect any repository the GitHub App is installed on. Fixed in #301: each account has a list of app repositories, an admin is not limited, and existing connections are marked, not cut off | #301 |
| SR-O4 | Medium | Any commenter's answer resumes a needs-info run (`src/github.ts:273-279`), and all comments reach the agent | not filed yet |
| SR-O5 | Low | The connection test connects to any host and port, and git follows the first redirect | not filed yet |
| SR-O6 | Low | `POST /api/repos` answers 409 for a repository of another account and lets an unverified token claim a name first | not filed yet |
| SR-O7 | Low | Files in the data folder that every step can write: `hooks/pre-push`, `hooks/allow/<token>`, `<runDir>/sign-in/key`, the learnings files | not filed yet |
| SR-O8 | Low | `{{run.history}}` and watcher-set variables can be used in a shell `run` of an admin's flow | not filed yet |
| SR-O9 | Low | `GET /api/config` shows the Slack webhook to admins; `GET /api/since` uses the server's login; the repository pattern accepts `..` | not filed yet |
| SR-O10 | Medium | Redaction uses every account's stored secrets on every answer (`src/credentials/redact.ts`, `src/server/http.ts`) | not filed yet |
| SR-O11 | Low | The diff does its git work inside the server process | not filed yet |
