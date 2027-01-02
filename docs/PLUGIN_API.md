# Plugin API and the public package

The Foundry is published as the npm package `@melomar-it/scf-core` on GitHub Packages. Code that
builds on the Foundry should depend on a release of this package, not on a copy of the source.
The CLI (`scf`, `factory`) keeps working from a git checkout as before.

```bash
npm install @melomar-it/scf-core
```

Install from GitHub Packages: add `@melomar-it:registry=https://npm.pkg.github.com` to `.npmrc`
and sign in with a token that can read packages.

## What is public

The package has one entry point, `@melomar-it/scf-core`. Nothing else is importable: the
`exports` map in `package.json` lists only that entry. A deep import such as
`@melomar-it/scf-core/dist/config.js` fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`.

The public names are (plugin API `0.18`):

| Name | Kind | What it is |
|---|---|---|
| `PLUGIN_API_VERSION` | string | The plugin API version of this release (`"0.18"`) |
| `startServer(options)` | function | Starts the Foundry HTTP server; resolves to its URL, port, `close()` and context |
| `ServerOptions` | type | Options of `startServer` |
| `ConfigSchema` | object | The zod schema of the configuration |
| `Config` | type | A checked configuration |
| `loadConfig(path?)` | function | Reads and checks the configuration file (default: this machine's) |
| `parseConfigText(text, path?)` | function | Checks configuration text the same way |
| `ConfigIssuesError` | class | Thrown when the configuration is not valid |
| `FlowSchema` | object | The zod schema of a flow |
| `Flow`, `FlowStep`, `Step`, `ClaudeStep`, `ShellStep`, `ApprovalStep`, `ParallelStep` | types | The shape of a flow and its steps |
| `parseFlow(text, source?)` | function | Checks flow text and returns the flow |
| `loadFlow(nameOrPath, repo)` | function | Loads a flow by name or path for a repository; returns `{ flow, path }` |
| `listFlows(repo)` | function | Lists the flows a repository can run |
| `FlowParseError` | class | Thrown when a flow is not valid |
| `FlowIssue`, `FlowListing`, `FlowScope` | types | Results of flow checks and listings |
| `runFlow(flow, options)` | function | Runs a flow and resolves to a `RunSummary` |
| `resumeRun(options)` | function | Continues a run at the step where it stopped |
| `RunOptions`, `ResumeOptions`, `RunSummary`, `StepRecord`, `RunStatus` | types | Options and results of a run |
| `PluginApi` | type | The object `register(api)` gets |
| `UsageEvent`, `UsageHandler` | types | A usage event, and the function `api.onUsage` takes |
| `WorkSource`, `WorkItem`, `WorkComment` | types | A work source a plugin supplies, and the items and comments it returns (see [Work sources](#work-sources)) |
| `workSourceContract(make, options?)` | function | The contract tests of a work source, as cases for your test runner (see [Contract tests](#contract-tests)) |
| `ContractCase` | type | One case of the contract: `name` and `run()` |
| `WorkSourceContractSubject` | type | What `make()` returns for the contract tests |
| `ContractFailure` | class | The error a contract case fails with; its message says which rule is broken |
| `NoticeChannel`, `ChannelNotice` | types | A notice channel a plugin supplies, and the notice its `send` gets (see [Notice channels](#notice-channels)) |
| `noticeChannelContract(make, options?)` | function | The contract tests of a notice channel, as cases for your test runner (see [Notice channels](#notice-channels)) |
| `NoticeChannelContractSubject` | type | What `make()` returns for the notice channel contract tests |
| `identityProviderContract(make, options?)` | function | The contract tests of an identity provider (the access-system contract), as cases for your test runner (see [Identity provider](#identity-provider)) |
| `IdentityProvider`, `IdentityRequest`, `IdentityAnswer` | types | The `resolve` a plugin supplies, the request it gets and the answer it returns |
| `IdentityProviderContractSubject` | type | What `make()` returns for the identity contract tests |
| `Directory`, `DirectoryAnswer`, `DirectoryCredentials` | types | The directory a plugin supplies with `api.directory`, the answer it returns and the credentials it gets (see [Directory](#directory)) |
| `CodePlatform`, `NewChange`, `OpenedChange`, `ChangeEdit`, `MergeOptions`, `MergeOutcome`, `ChangeCheck`, `PlatformReview` | types | The code platform a plugin supplies, and the values its functions take and return (see [Code platforms](#code-platforms)) |
| `codePlatformContract(make, options?)` | function | The contract tests of a code platform, as cases for your test runner (see [Contract tests](#code-platform-contract-tests)) |
| `CodePlatformContractSubject` | type | What `make()` returns for the code platform contract tests |
| `OutsideGate`, `OutsideGateRequest`, `OutsideGateAnswer`, `OutsideCheckResult` | types | An outside gate a plugin supplies, and the request, answer and check results it works with (see [Outside gates](#outside-gates)) |
| `outsideGateContract(make, options?)` | function | The contract tests of an outside gate, as cases for your test runner (see [Outside gates](#outside-gates)) |
| `OutsideGateContractSubject` | type | What `make()` returns for the outside gate contract tests |
| `PluginConnector`, `PluginConnectorTool` | types | A read-only connector a plugin supplies, and one of its tools (see [Connectors](#connectors)) |

Plugin points are added to this list and this file when they ship, and the plugin API version rises
with them. Version `0.2` added `api.onUsage` (see [Usage events](#usage-events)). Version `0.3` added
`api.workspaces(store)` (see [Workspaces](#workspaces)) and `api.check(point, fn)` (see
[Checks before a run or a step](#checks-before-a-run-or-a-step)). Version `0.4` added
`api.identityProvider({ resolve })` (see [Identity provider](#identity-provider)). Version `0.5` added
`api.workSource(source)` (see [Work sources](#work-sources)). Version `0.6` added `api.secret(name)`
(see [Secrets](#secrets)) and the contract tests for work sources (see
[Contract tests](#contract-tests)). Version `0.7` added `api.noticeChannel(channel)`
(see [Notice channels](#notice-channels)) and the contract tests for the identity provider (see
[Identity provider](#identity-provider)). Version `0.8` added the `needs` export (see
[Declared needs](#declared-needs)). Version `0.9` added `api.codePlatform(platform)` (see
[Code platforms](#code-platforms)). Version `0.10` added the contract tests for code platforms (see
[Contract tests](#code-platform-contract-tests)). Version `0.11` added `api.outsideGate(gate)`, the
gate an `approval` step with `outside:` waits for (see [Outside gates](#outside-gates)), and `api.alertSource(source)` (`source.poll(signal)` answers the
alerts that fire now; the Foundry sends each new key once through the channels of its own alerts) with
the `alertSourceContract` test suite. Version `0.12` added the optional `redirect` of `api.identityProvider`
for sign-in at another site (see [Redirect sign-in](#redirect-sign-in)); the built-in OIDC plugin
(`plugins/oidc`, #1706) uses it. Version `0.12` also added `api.directory(directory)`, a directory that checks
a user name and password for sign-in and says which groups the person is in (see [Directory](#directory)).
Version `0.13` added `api.connector(server)`, a read-only connector a
plugin supplies (see [Connectors](#connectors)). Version `0.14` added `api.auditSink(sink)` (see
[Audit sinks](#audit-sinks)). Version `0.15` added the optional `finish()` of an identity provider (see
[Posted sign-in answer](#posted-sign-in-answer-finish)). Version `0.16` added `api.faultSource(source)`, a
source of product faults (#1801; the built-in `plugins/sentry` uses it). Version `0.17` added the optional
`poll(request, signal)` of such a source (#2038; see [Fault sources](#fault-sources)). Version `0.18` added
the optional lookups of a code platform, `findChange`, `changeState` and `branchMerged` (#2202; see
[Code platforms](#code-platforms)), and the optional `create`, `edit`, `close` and `reopen` of a work
source (#2201; see [Work sources](#work-sources)). The optional `releases` group of a code platform (#2203) is part of `0.18` as well (see [Releases group](#releases-group-2203)).

The arguments and results of these names are the types in the package's `.d.ts` files. The
exported names and their kinds are kept in `tests/public-api.snapshot.json`; a test fails when
they change without the version changing.

## Plugin modules (`config.yaml`)

A plugin is a module named in `config.yaml`. It runs inside the server process with the same
rights as the Foundry, so only add a plugin you trust.

```yaml
plugins:
  - module: "@your-org/scf-plugin-audit"   # a package name, or an absolute path
    options: { level: info }               # any map; given to the plugin as api.options
```

The module exports `register(api)`, as a named export or as the default export's `register`.
It may be sync or async. The Foundry calls it once, at server start, in the order of the list,
before the queue and the watchers start.

```js
// plugin.mjs
export function register(api) {
  if (api.version !== "0.15") throw new Error("needs plugin API 0.15");
  console.log("audit plugin", api.options.level);
}
```

- `api.version` is the plugin API version (`PLUGIN_API_VERSION`, `"0.15"` in this release). A
  plugin that cannot work with it throws; the start stops with a message that names the plugin.
- `api.options` is a frozen copy of the `options` map of the entry.
- `api.ui(spec)` adds pages, menu items and a settings section to the web interface. See
  [The ui point](#the-ui-point).
- `api.onUsage(handler)` gets the usage events of the runs. See [Usage events](#usage-events).
- `api.workspaces(store)` supplies the list of workspaces. See [Workspaces](#workspaces).
- `api.check(point, fn)` adds a check before a run or a step. See [Checks before a run or a step](#checks-before-a-run-or-a-step).
- `api.identityProvider({ resolve })` supplies the identity provider: who signs in, with their role and workspace. See [Identity provider](#identity-provider).
- `api.directory(directory)` supplies a directory (LDAP, Active Directory) that checks a password for sign-in. See [Directory](#directory).
- `api.accessDecider({ decide })` supplies the connector to your RBAC or policy system: it is asked for each API call. See [Access decider](#access-decider).
- `api.workSource(source)` supplies a named source of work items. See [Work sources](#work-sources).
- `api.outsideGate(gate)` supplies a named gate that answers an `approval` step with `outside:`. See [Outside gates](#outside-gates).
- `api.noticeChannel(channel)` supplies a channel that gets the notices, next to desktop and Slack. See [Notice channels](#notice-channels).
- `api.codePlatform(platform)` supplies a code platform (pull requests, checks, reviews, comments). See [Code platforms](#code-platforms).
- `api.connector(server)` supplies a read-only connector that a config entry with `transport: { type: plugin }` names. See [Connectors](#connectors).
- `export const needs = { settings, secrets, hosts }` (optional) declares what the plugin gets and what it may reach. The Foundry gives it only that. See [Declared needs](#declared-needs).
- `export const apiVersion = "0.5"` (named, or on the default export) declares the plugin API version
  the plugin needs, written `x.y`. Before `register` runs, the Foundry refuses a plugin whose major part
  differs from its own, whose minor part is newer than its own, or whose minor part is older than
  `PLUGIN_API_OLDEST` (`0.1`). The message names the plugin, the version it needs and the version the
  Foundry has. A plugin without `apiVersion` loads as before.
- `export const kind = "…"` (optional) labels the plugin: 1 to 40 lower-case letters, digits or dashes.
  It is shown in the plugin list; a value that does not fit is refused.
- A plugin fails the start when it cannot be found or imported, has no `register`, throws, or does
  not finish `register` within 30 seconds. The server then does not start at all.
- Refused: a relative path, a URL, a built-in Node module, and a module inside a runs folder or a
  repository the Foundry works on. The list has at most 20 entries, and a module may be named once.
- Plugins are set in `config.yaml` only; the web API cannot change them. A change applies after a
  restart.

`scf plugins` and `GET /api/plugins` (admins) list the loaded plugins with their version, kind, declared
plugin API version, what each registered, and what each declared in `needs` (setting keys, secret names
and hosts). Option values and secret values are never shown.

`scf plugins install <module> [--yes]` adds a plugin to `config.yaml`, after a warning that a plugin
runs with full rights. `scf plugins check [--json]` loads the plugins without a server and reports
problems; it exits 1 when there is one.

## The ui point

`api.ui(spec)` adds pages, menu items and a settings section. It may be called once, and only while
`register(api)` runs; a second call, or a call later, throws. Two plugins with the same web address
name stop the start. The address name is the label in lower case, with `@`, `/`, `.` and `_` as `-`.

```js
import { fileURLToPath } from "node:url";

export function register(api) {
  const ui = api.ui({
    dir: fileURLToPath(new URL("./ui", import.meta.url)),   // the plugin's folder: pages and files live here
    pages: [{ id: "report", title: "Report", module: "report.js", roles: ["admin", "user"], files: ["style.css"] }],
    menu: [{ page: "report", label: "Report", roles: ["admin"] }],
    settings: {
      title: "Report",
      fields: [{ key: "days", kind: "number", label: "Days to show", default: 7, integer: true, min: 1, max: 90 }],
    },
  });
  console.log(ui.name, ui.settings().days);            // the current values, defaults filled in
}
```

- **`dir`** is the folder the files are read from. It must not lie inside a folder where runs write.
- **`pages`** (at most 20): `id` (lower case, letters, digits and `-`, at most 40), `title` (at most 80),
  `module` (a `.js` file in `dir`), `roles` (`admin` and/or `user`) and optional `files` (at most 20 files
  of `.js`, `.css` or `.svg`). A file must exist and be at most 1 MB.
- **`menu`** (at most 20): `page` (an `id` above), `label` (at most 40) and `roles`. The roles must be a
  subset of the page's roles.
- **`settings`** (optional): a `title` (at most 60) and `fields` (at most 50). A field has `key`, `kind`,
  `label` and optional `help`, `default`. Kinds: `number` (`integer`, `min`, `max`), `yes-no`, `text`,
  `list` (`maxItems`) and `choice` (`choices`). A value that does not fit the field is refused.
- Anything else in the spec, a wrong type or an unknown key, is refused with a message; the start stops
  and names the plugin.

What the page gets. The module must export `render(box, ctx)`; it may return a cleanup function. `ctx`
has `kit` (the UI kit, see [UI_COMPONENTS.md](UI_COMPONENTS.md)), `h` and `mount` (the DOM helpers),
`role`, `readOnly`, `plugin` and `user` (`id`, `name`, `role`). Text is added as text, never as HTML.

Addresses and access. A page is at `#/plugins/<name>/<id>`, and its module at `/plugins/<name>/<module>`.
Each file has its own rule, listing the roles of every page that uses it. A file no rule lists is refused:
404 with no rule, 401 without a session, 403 for a role not listed. Admins pass all rules. The menu item
and the page appear only for the roles they name.

Settings. `api.ui(...).settings()` returns the values in `config.yaml` under `plugin_settings.<name>`, with
the defaults filled in. The settings page shows one card per section; a save goes through
`PUT /api/config`, which checks each key against the fields of the loaded plugin.

The public package names do not change with this point: `ui` is a member of the plugin `api` object, and
its types are not exported from `@melomar-it/scf-core`. `PLUGIN_API_VERSION` is `"0.15"` in this release.

## Usage events

`api.onUsage(handler)` gets one event for each fact of a run. It may be called at most 10 times per
plugin, and only while `register(api)` runs. A later call, or a value that is not a function, throws.

```js
export function register(api) {
  api.onUsage((event) => {
    if (event.name === "run.finished") console.log(event.runId, event.status, event.costUsd);
  });
}
```

The events are the type `UsageEvent`, told apart by `name`. Each has `id`, `time` (ISO 8601), `runId`
and `workspace` (the id of the run's workspace, `default` when it has none). When known, it also has
`repository` (`owner/name`) and `issue` (a number).

| Name | When | Fields besides the common ones |
|---|---|---|
| `run.started` | a run starts; never again on resume | none |
| `step.finished` | once for each step record of a run | `step`, `stepType`, `ok`, `agent`, `provider`, `model`, `tokensIn`, `tokensCached`, `tokensOut`, `costUsd` (`null` when the price is unknown), `durationMs`, `earlierCostUsd` |
| `run.finished` | a run ends as succeeded, failed or cancelled | `status`, `reason`, `durationMs`, `costUsd` |
| `issue.done` | a story run succeeded | none |
| `issue.split` | a story run whose last step is a successful split | `parent` (optional), `parts` (the numbers of the parts) |
| `issue.failed` | a story run failed | none |

A run that is stopped or waiting sends no `run.finished`. A cancelled run sends `run.finished`, and no
issue event. `reason` is `none` when the run succeeded; otherwise it is the kind of failure: `code`,
`factory`, `limit` or `decision`. `costUsd` of a run is its total, the one in the run summary. `earlierCostUsd`
is the cost of paid tries that came before the one the record shows (a retry or a fallback model);
the total already counts them, so do not add them again.

**Ids and once.** Each id names one fact: `<runId>:started`, `<runId>:step:<index in the history>`,
`<runId>:finished:<resumes>` and `<runId>:issue:<resumes>`. The Foundry sends each event once, as far
as it can tell. Delivery is best effort with no outbox: if the process stops after `run.json` is saved
and before an event is sent, that event is lost and is not replayed. A reader can drop duplicates by
`id`.

**Privacy.** Events hold only ids, numbers and fixed words. They never hold task or issue text, step
output, error text, secrets, paths or file content. A step id, provider or model that looks like a
secret or an absolute path is sent as `redacted`. Other characters than letters, digits and `_ . / : -`
become `_`, and the value is cut at 200 characters. The flow name is not in any event.

**Handlers.**

- A handler gets a frozen copy of each event. Each handler has its own queue of at most 1000 events. When
  the queue is full, further events for that handler are dropped and the drop is reported.
- Handlers run outside the run's own call stack. The run never waits for a handler, and its result and
  timing do not change because of one.
- A call that takes more than 5 seconds is reported. After 3 calls of one handler are still running, the
  handler is skipped and its events are dropped (reported).
- A handler that throws, or whose call times out, is reported. A report is logged once per plugin and
  reason, and is listed as a plugin problem by `scf plugins` and `GET /api/plugins`.
- A synchronous loop inside a handler cannot be stopped. It blocks the server process, so keep the
  synchronous part of a handler short, and do slow work in a queue of your own with a limit.

**Where the events are kept.** Every valid event is also appended to
`<data folder>/usage/usage-YYYY-MM.jsonl`, one JSON object per line, in the UTC month of the event.
The file and its folder are private to the user (mode 0700 and 0600). A symbolic link, a file that is
not a plain file, and a named pipe are refused.

**Lifetime.** A subscription belongs to the set of plugins that loaded it. `close()` of the server
removes the handlers, so no later event reaches a plugin; events still queued are dropped. When a
plugin fails to start, the handlers of the plugins loaded before it are removed too. Two servers in
one process deliver events only to their own plugins.

## Workspaces

`api.workspaces(store)` supplies the list of workspaces: teams with members and limits, each repository,
watcher and run in exactly one of them. `store.list()` returns the whole list at once, not a promise, in the
shape of the `workspaces` list of `config.yaml`: each entry has `id`, `name`, `members` (account ids) and `limits`.
When a plugin supplies the list, it replaces the `workspaces` of `config.yaml`, and it is checked the same way.

```js
export function register(api) {
  api.workspaces({
    list: () => [
      { id: "team-api", name: "API team", members: ["6f1c2a3e-0000-4000-8000-000000000001"], limits: { max_concurrent: 2 } },
    ],
  });
}
```

- It may be called once per plugin, and only while `register(api)` runs. A later call, or a `store` without
  a `list` function, throws.
- Only one plugin may supply the list. A second plugin that calls it gets a line in the problem list
  (`scf plugins`, `GET /api/plugins`) and its list is not used; the first one stays.
- A `list()` that throws, returns a promise or returns a list that is not valid puts every account in
  `default`. The reason is reported once, in the problem list.
- A plugin that does not supply the list leaves `config.yaml` in charge.
- **Team review rules.** A `review_rules` text in the list is read as the team's rules, as in `config.yaml`. `scf workspaces downgrade` does not change a plugin's list, and the side file it writes is not read for a plugin's list. Before you start a version from before team review rules (#1733), make the plugin's `list()` leave out `review_rules`; the steps are below.

**Going back to an older version.** The version before #1733 refuses a list that has `review_rules`, and then every account lands in `default`. `api.version` cannot tell the two versions apart: #1733 did not change the plugin API version. So the plugin needs a switch you set in `config.yaml`:

1. Keep the rule texts in the plugin's own source or store. The Foundry never saves them, and `scf workspaces downgrade` does not touch a plugin's list.
2. Before you go back, set `options: { omit_review_rules: true }` on the plugin's entry in `config.yaml` and restart. The plugin's `list()` then leaves out `review_rules`. If the plugin declares `needs.settings`, add `omit_review_rules` to that list too, and keep its other options: the loader gives the plugin only the declared keys.
3. While the switch is on, this version applies no team rules from the plugin either. Membership and limits stay as they are.
4. After you upgrade, remove the option and restart. The rules come back.

```js
// The team rules live in the plugin's own store; the Foundry never saves them.
const TEAMS = [
  { id: "team-api", name: "API team", members: ["6f1c2a3e-0000-4000-8000-000000000001"], limits: {}, review_rules: "NO RAW SQL\n" },
];

export function register(api) {
  // Set options: { omit_review_rules: true } before you go back; remove it after the upgrade.
  const omit = api.options.omit_review_rules === true;
  api.workspaces({
    list: () => TEAMS.map(({ review_rules, ...team }) => (omit || review_rules === undefined ? team : { ...team, review_rules })),
  });
}
```

The switch is a convention: the command cannot check a plugin's list. It works for plugins that follow this example.

## Checks before a run or a step

`api.check(point, fn)` asks your function before work starts. `point` is `"run.before"` (once per run
start, before the run's workspace is made) or `"step.before"` (before each step). It may be called
at most 10 times per plugin, and only while `register(api)` runs.

```js
export function register(api) {
  api.check("step.before", (input) => {
    if (input.runCostUsd > 5 && input.stepType === "claude") {
      return { outcome: "warn", reason: "this run has cost over $5" };
    }
    return "allow";
  });
}
```

- `fn` gets a frozen copy of: `point`, `runId`, `flow`, `workspace`, `owner` (`admin`, `user` or `none`),
  and, when known, `repository`, `issue`, `step`, `stepType`, `visit`, and `runCostUsd` (the cost of the
  run so far). It gets no text of the issue, the prompt or the output.
- The answer is `"allow"` (or nothing), or `{ outcome, reason }` where `outcome` is `"allow"`, `"warn"` or
  `"stop"`. `reason` is one line of up to 200 characters.
- `stop` ends the run at that point, with the reason in the run log. A `run.before` stop at the start of a
  new run ends it as `failed`; a resume asks again and stops the run at its step. `warn` and `allow` let it go on.
  The first `stop` of all checks wins.
- The answer appears in the run log the same way as a policy decision: `· plugin <name> · step.before <step>: stop — <reason>`.
- **Fail open.** A check that throws, takes longer than 5 seconds, or answers something that is not valid
  is logged (`the check failed`) and listed in the problem list (`scf plugins`, `GET /api/plugins`); the
  run goes on. A check that still has three calls running is not asked again; the call is skipped, with the same log line.
- The built-in limits (`limits.issue_cost_usd`, `limits.monthly_budget_usd`) are not plugin checks: they
  fail closed, see [the user guide](USER_GUIDE.md#8-costs-dashboard-and-evals).

## Identity provider

`api.identityProvider({ resolve })` makes your account system the source of sign-in, roles and
workspaces (#833). It may be called once, and only while `register(api)` runs. With no provider,
nothing changes: the Foundry's own accounts sign people in. Detect it with
`typeof api.identityProvider === "function"`.

This provider is the access-system contract (#1775): sign-in, roles and groups come from your
company's systems through this one documented shape. `workspace` and `groups` are its optional
parts, so a provider that gives only `id`, `name` and `roles` is complete and keeps working unchanged.

```js
export function register(api) {
  api.identityProvider({
    resolve(request, signal) {                       // sync or async; returns null or an answer
      const id = myAccounts.fromCookies(request.headers.cookie);   // your own lookup
      if (!id) return null;                          // nobody is signed in
      return { id: id.uuid, name: id.displayName, roles: [id.isAdmin ? "admin" : "user"], workspace: id.workspace };
    },
  });
}
```

- **`request`** is a frozen copy of the request: `method`, `url`, `headers` (lower-case names) and
  `remoteAddress`. The Foundry session cookie is removed; other cookies stay.
- **`signal`** is an `AbortSignal` that is aborted at the deadline. Stop your work when it fires.
- **The answer** is `null` (nobody) or an object with exactly these keys: `id` (a UUID; it is lower-cased),
  `name` (1 to 100 characters), `roles` (`"admin"` and/or `"user"`; any other role is refused), and
  optional `workspace` (a workspace id; an unknown one becomes `default`), and optional `groups` (a list of
  up to 200 group names, each 1 to 256 characters, trimmed, without control characters; any other shape is
  refused as `REASON_BAD`), and optional `platformLogin` (the GitHub login of the person, 1 to 39 characters
  matching `GITHUB_LOGIN_RE` in `src/auth/identity.ts`: letters, digits and single hyphens, not at the start or
  end; an invalid value refuses the whole answer). It is kept in memory only and is used by `platform_access`
  (#1711) to check repository permissions. No other key is allowed.
  When the admin has set **Identity provider groups** (setting `identity.group_roles`), the groups decide the
  roles, workspaces and repositories of the person; a person with no matching group gets no access. If the
  groups give more than 20 grants, the answer is refused as `REASON_GROUPS`. Without such rows, or without
  `groups` in the answer, `roles` and `workspace` are used as before.
- **Limits.** `resolve` has 5 seconds. At most 8 calls can be waiting at once; a call beyond that is
  refused without asking. A rejection after the deadline is handled, and nothing is logged twice.
- **Failure.** A throw, a rejection, a timeout or an invalid answer signs nobody in. The problem is listed
  once, in fixed words (`scf plugins`, `GET /api/plugins`). No text from your provider reaches logs,
  problems or responses.
- **A refused sign-in is not a fault (#2150).** A throw from `resolve`, `redirect` or `finish` that has an own
  data property `signInRefused: true` means the person's request was refused (a made-up, resent or altered
  answer). It signs nobody in, but it is not listed as a problem and does not change the health. Use it only
  for a refusal; a provider that cannot be reached, is misconfigured or times out must throw without the mark.
  The problem list is read live: a later call that works removes the reasons of that function.
- **Wrong use stops the start.** A second `identityProvider` call (in this plugin or another), a call after
  `register(api)` has ended, or a provider without `resolve` gives a `PluginLoadError` that names the plugin.
  A call after the whole start has finished is only listed as a problem.

**What the Foundry does with an answer.** On `GET /api/session` the Foundry signs the person in, sets the
session cookie and creates or updates a mirror record in `users.json` (`source: "provider"`, with the
name, role and `workspace`). The record has no password. Every later API call asks `resolve` again:

- a different id, or `null`, ends the session (401);
- a provider error answers 503 and keeps the session;
- a changed name, role or workspace applies on the next call;
- a blocked or deleted account is refused, and a recheck never creates an account.

While a provider is active, the Foundry's own password sign-in answers 401, `POST /api/setup` answers 409,
and password and profile changes of provider accounts answer 409. Blocking and deleting still work. A
provider user sees only its one workspace (or `default`) and cannot read `GET /api/info`; an admin can.
Each sign-in is audited as `sign-in` with `target: "identity-provider"`, and later actions carry the
account's id as `by`.

### Redirect sign-in

A provider that signs people in at another site (OIDC, SAML) adds an optional `redirect` to the same
`api.identityProvider` call (#1706; plugin API `0.12`). The built-in OIDC plugin in `plugins/oidc` is an
example: it uses this with the authorization-code flow and PKCE, and needs no code of your own.

```js
api.identityProvider({
  resolve(request, signal) { /* as above */ },
  redirect(step, request, signal) {                  // step: "start" | "callback" | "logout"
    if (step === "start") return { location: "https://idp.example.com/authorize?…", cookies: [{ name: "scf_idp_flow_ab12cd34", value: "…", maxAgeSeconds: 600 }] };
    if (step === "callback") return { location: "/", cookies: [{ name: "scf_idp_session_ab12cd34", value: "…", maxAgeSeconds: 28800 }] };
    return { location: "https://idp.example.com/logout", cookies: [{ name: "scf_idp_session_ab12cd34", value: "", maxAgeSeconds: 0 }] };
  },
});
```

- **Routes.** `GET /api/identity/start` calls `redirect("start")` and `GET /api/identity/callback` calls
  `redirect("callback")`; both need no session. `DELETE /api/session` ends the local session and calls
  `redirect("logout")`. The browser is not sent anywhere on sign-out: the answer is `200 {"ok":true}`, the
  cookies of the logout answer are set, and the `location` of that answer is checked but not used. A failure
  answers 503, and the local session is still ended. Without a `redirect` function, the three routes answer
  404 and nothing changes.
- **The answer** is `{ location, cookies? }`. `location` is a path that starts with one `/` (not `//` or `/\`),
  or an `https:` address, or an `http:` address to `localhost`, `127.0.0.1` or `[::1]`; no user information,
  no spaces or control characters, at most 2048 characters. `cookies` is at most 4 entries of `name`,
  `value` and `maxAgeSeconds` (0 to 86400). A cookie name must match `scf_idp_` plus 1 to 32 letters, digits
  or `_`; the session cookie name can never match. Any other shape is refused and nobody is signed in.
- **Cookies.** The Foundry sets each one with `HttpOnly`, `SameSite=Lax`, `Path=/` and `Secure` on https.
  A good answer is a 302 with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.
- **Limits.** `redirect` has 5 seconds. At most 8 calls can wait at once (`logout` has 4 more places, so a
  waiting sign-in can never stop a sign-out). A throw, a timeout or an invalid answer gives a fixed 503 text
  that names no provider detail; nothing of your provider's text reaches responses, logs or problems.
- **Sign-in.** After the callback, the browser's next `GET /api/session` calls `resolve` as usual, so the
  identity rules above (groups, roles, workspace, the mirror record) apply unchanged.

#### Posted sign-in answer: `finish`

A provider whose own site posts the sign-in answer as a form (SAML) can add an optional
`finish(request, form, signal)` (#2055). `form` is a frozen object of the posted fields. It returns the same
`{ location, cookies? }` as `redirect`, checked by the same code.

- **Route.** `POST /api/identity/finish` needs no session. It answers 404 when there is no provider or the
  provider has no `finish`, 415 for any content type other than `application/x-www-form-urlencoded`, and 413
  for a body over 64 KiB or more than 20 fields. A field named twice gives 400. A good answer is a 303 to the
  `location`, with the `scf_idp_*` cookies set as for `redirect`. A throw, a timeout, an invalid answer or 8
  calls already waiting gives the same fixed 503 text. `finish` has 5 seconds and its own 8 places.
- **Same site.** The `location` must be a path on this server (one `/`, not `//` or `/\`). An absolute address
  is refused, so the route cannot be used as an open redirect.
- **Other sites may post.** The route skips the Origin check, on this one path only. The host and https checks
  stay. The provider must verify the posted answer itself (for SAML, the signature).
- **Cookies and Lax.** A cross-site POST does not carry the `SameSite=Lax` cookies that `start` set. Set the
  cookies you need in the `finish` answer and point the `location` at `GET /api/identity/callback`, where the
  Lax flow cookie is sent again.
- **Contract test.** The last case of `identityProviderContract` checks that `finish` is a function when given.
  When the subject has `finish: { request, form }`, `finish` must answer a valid same-site redirect.

### Identity contract tests

`identityProviderContract(make, options?)` turns the rules above into test cases. It is exported from
`@melomar-it/scf-core` and imports no test framework. Each case is `{ name, run() }`; `run()` returns
a promise that rejects with `ContractFailure` when the provider breaks a rule. The cases call your
`resolve` directly; they never take the sign-in slot.

```ts
// accounts.contract.test.ts (vitest)
import { describe, it } from "vitest";
import { identityProviderContract } from "@melomar-it/scf-core";
import { accountsProvider, signedInRequest, anonymousRequest } from "./accounts.js";

describe("accounts identity provider", () => {
  for (const c of identityProviderContract(() => ({
    provider: accountsProvider(),                   // { resolve } as passed to api.identityProvider
    signedIn: signedInRequest(),                    // a request of a signed-in person
    signedOut: anonymousRequest(),                  // a request with nobody signed in
    person: { id: "6f1c2e0a-3b4d-4e5f-8a9b-0c1d2e3f4a5b", name: "Ada", role: "admin" },
  }))) {
    it(c.name, () => c.run());
  }
});
```

- **`make()`** builds the subject. It runs again for every case, so each case starts fresh. It may
  return a value or a promise. `person.id` is required; `name`, `role`, `workspace` and `groups` are
  checked only when you give them. `role` is `"admin"` or `"user"`.
- **Options.** `timeoutMs` is the deadline of making the subject: a whole number from 1 to 30000,
  default 5000. A bad option throws a `TypeError` at once. Each call to `resolve` still has the 5 s
  limit of the Foundry, so a slow but valid lookup is not allowed to pass longer than production does.
- **Cases.** The cases run in this order:

  1. has a `resolve()` function
  2. answers a valid person for a signed-in request
  3. answers the expected person
  4. answers the expected groups (optional)
  5. answers the same person on the next request
  6. answers `null` when nobody is signed in

- **Failures.** A broken rule rejects with `ContractFailure`, and its message starts with
  `identity provider:` and names the rule. Nothing of the provider reaches a message: no error text,
  no answer value, no key name and no request content (requests often hold a token). A call that does
  not answer in time fails and its signal is aborted.

The Foundry's own tests run these cases against an in-file fake provider, so a provider that passes
them meets the same rules as the runtime check.

## Directory

`api.directory(directory)` supplies a directory (LDAP, Active Directory; #1708): it checks a user name and a
password for sign-in, and reads a person again later. It may be called once, and only while `register(api)`
runs. Detect it with `typeof api.directory === "function"`. The directory is a plugin's job: the Foundry ships
one in `plugins/ldap/`, and the hand-written LDAP client there is an example of a directory that works.

- **`signIn({ username, password }, signal)`** gets the user name as typed (trimmed, case kept, 1 to 256
  characters, no control characters) and the password (1 to 200 characters). It answers `null` when the person
  is unknown or the password is wrong, or an answer. It may throw when the directory cannot say.
- **`lookup(id, signal)`** reads a person again by the `id` that `signIn` gave. It answers `null` when the
  person is gone or disabled.
- **The answer** is `null` or an object with exactly these keys: `id` (a UUID; it is lower-cased), `name`
  (1 to 100 characters), and `groups` (the groups of the person, as the directory names them; for LDAP the full
  DNs, at most 1000 groups, each 1 to 1024 characters, no control characters). Any other shape is refused.
  The role is always `user`: the roles come only from the `identity.group_roles` rows (see
  [Identity provider](#identity-provider) for the rows). No matching row means no access.
- **`signal`** is an `AbortSignal` aborted at the deadline of 10 seconds. Stop your work when it fires.
- **Limits.** At most 8 calls can be waiting at once; a call beyond that is refused without asking. A sign-in
  with an empty or over-long name or password is refused without reaching the plugin.
- **Failure.** A throw, a rejection, a timeout, an invalid answer or a person matched more than once signs
  nobody in. The problem is listed once, in fixed words (`scf plugins`, `GET /api/plugins`). No text from the
  directory, and no password, reaches logs, problems or responses.
- **Order.** The directory is asked only after the Foundry's own password check of a local account failed, so
  a local account always wins with its own password. It is not asked while an identity provider is active.
- **Rechecks.** A directory session is asked again at most every 5 minutes. A person who is gone, has no
  matching group, or has a different id ends the session. A directory that does not answer gives 503 and keeps
  the session; the next call asks again.
- **Wrong use stops the start.** A second `directory` call (in this plugin or another), or a call after
  `register(api)` has ended, gives a `PluginLoadError` that names the plugin, as for the identity provider. A
  plugin that does not support API `0.12` can check `api.version` and throw, like any other plugin.

Groups and roles are read the same way for an identity provider and a directory: see the rows of
`identity.group_roles` in [Identity provider](#identity-provider). The directory is not a source of
`platformLogin`: the answer has no such key, so a directory account gets no GitHub login from the directory.

## Access decider

`api.accessDecider({ decide })` connects the Foundry to your company's RBAC or policy system (#1710).
It may be called once, and only while `register(api)` runs. With no decider, permissions work as
before. Detect it with `typeof api.accessDecider === "function"`.

```js
export function register(api) {
  api.accessDecider({
    decide(question, signal) {                       // sync or async; returns { decision }
      const { account, permission, place } = question;
      const ok = policy.allows(account.id, permission, place.workspace, place.repository);
      return { decision: ok ? "allow" : "deny" };
    },
  });
}
```

- **`question`** is a frozen copy: `account` (`id`, `kind` `"person"` or `"service"`, `role` `"admin"` or
  `"user"`), `permission` (the permission of the route) and `place` (`workspace`, and `repository` when the
  call names one). It has no name, e-mail or token.
- **`signal`** is aborted at the deadline, and when a client disconnects from a request that passes its
  signal on (the feed and notice long-polls). Stop your work when it fires.
- **The answer** must be exactly `{ decision: "allow" }` or `{ decision: "deny" }`. Any other key or value
  is refused.
- **When it is asked.** For each API call that passed the Foundry's own checks (sign-in, role, workspace,
  repository access). A `deny` always wins: nothing the Foundry allows locally overrides it. The question
  also applies to admins and to the break-glass account.
- **Only the route's permission is asked.** A permission that a handler checks inside its own code (for
  example `start-work` and `release` in `POST runs`) is not sent to the decider.
- **Limits.** `decide` has 5 seconds. At most 32 calls can be waiting at once; a call beyond that is
  refused without asking. The Foundry asks at most 16 questions at a time; up to 64 more wait for a turn
  inside the same 5 seconds, which include the time spent waiting. A question that is still waiting when
  the request disconnects is dropped and never sent to `decide`.
- **Failure.** A throw, a rejection, a timeout, an invalid answer or the waiting limit refuses the call:
  the answer is `403` with the text "your company's access system could not be asked; try again later"
  (a deny gives "your company's access system does not allow this here"). The problem is listed once,
  in fixed words (`scf plugins`, `GET /api/plugins`). No text from your system reaches logs, problems or
  responses.
- **Lockout.** A decider that is broken or slow refuses every API call, for everyone. To recover, remove
  the plugin from `config.yaml` and restart the server.
- **Wrong use stops the start.** A second `accessDecider` call (in this plugin or another), a call after
  `register(api)` has ended, or a decider without `decide()` gives a `PluginLoadError` that names the
  plugin. A call after the whole start has finished is only listed as a problem.

## Work sources

`api.workSource(source)` supplies a named source of work items (#1767, part 1 of #1644). It may be
called once, and only while `register(api)` runs. Detect it with `typeof api.workSource === "function"`.
In this release the watcher does not read a plugin source yet: the supply, the checks and the GitHub
adapter are in place, and a watcher that picks a source comes in a later part. The GitHub issues
source is the built-in one and keeps its own path.

```js
// plugin.mjs
export function register(api) {
  api.workSource({
    name: "tracker",                                   // 1 to 40 lower-case letters, digits or dashes, starting with a letter
    async listOpen(status, limit, signal) { return [{ id: 1, title: "Fix it", body: "", statuses: [status], state: "open" }]; },
    async read(id, signal) { return null; },           // null when there is no such item
    async postComment(id, body, signal) { return { id: "c1" }; },
    async editComment(id, commentId, body, signal) {},
    async addStatus(id, status, signal) {},
    async removeStatus(id, status, signal) {},
    async isClosed(id, signal) { return false; },
  });
}
```

The source has seven functions, and may also have four write functions (plugin API 0.18, #2201). Each may
return a value or a promise.

| Function | Arguments | Answer |
|---|---|---|
| `listOpen` | `status` (a status name), `limit` (1 to 1000), `signal`, and optionally `after` (a cursor, see below) | an array of open items with that status; more than `limit` are cut to `limit`. With `after`, only the items after the cursor |
| `read` | `id`, `signal` | `{ item, comments }`, or `null` when there is no such item |
| `postComment` | `id`, `body`, `signal` | `{ id }`: the id of the new comment (a string) |
| `editComment` | `id`, `commentId`, `body`, `signal` | anything; the answer is not read |
| `addStatus` | `id`, `status`, `signal` | anything; the answer is not read |
| `removeStatus` | `id`, `status`, `signal` | anything; the answer is not read |
| `isClosed` | `id`, `signal` | `true` or `false` |
| `create` | `item` (`{ title, body, statuses }`), `signal` | the new item as a valid item with `state` `"open"`; the Foundry returns it |
| `edit` | `id`, `change` (`{ body }`, or `{ title, body }`), `signal` | anything; the answer is not read |
| `close` | `id`, `reason` (`"completed"` or `"not_planned"`), `signal` | anything; the answer is not read |
| `reopen` | `id`, `signal` | anything; the answer is not read |

- **Writes (#2201).** `create`, `edit`, `close` and `reopen` come as a set: give all four or none. A source
  with one to three of them stops the start with a `PluginLoadError` ("come as a set"). A source without
  them works as before; each write on its handle then rejects with `work source "<name>": <fn>() is not
  supported`, with no call to the plugin and nothing in the problem list. `create` checks the title (1 to
  1000 characters, no control characters), the body, and the statuses (at most 100, each a name, none
  repeated); `edit` needs a body and may give a title; `close` takes only the two reasons above. A bad
  argument is a `TypeError` before the plugin is called. The plugin gets frozen copies. Writes are sent once
  and never repeated: a lost answer is not retried.

- **Cursor.** `after` is `{ createdAt, ids }`: the creation time of the last item the Foundry took, and the ids
  (up to 1000 positive whole numbers) of the items already taken at exactly that time. An item is after the
  cursor when its time is later, or equal with an id that is not in `ids`. A plugin that gets a cursor answers
  only the items after it, oldest first. A malformed cursor is refused before the plugin is called. A plugin
  may ignore `after` and answer the oldest items as before; the Jira watcher then logs that later tickets wait.
- **Item.** `id` (a positive whole number, unique in the source), `title` (1 to 1000 characters),
  `body` (text, at most 100000 characters), `statuses` (up to 100 names), `state` (`"open"` or
  `"closed"`; `listOpen` only accepts `"open"`), and optional `createdAt` and `updatedAt` (dates).
- **Comment.** `id` (a string, up to 100 characters), `author`, `body`, `createdAt` (a date) and
  `mine` (`true` for a comment the Foundry wrote through this source). A `read` answer has at most 5000 comments.
  Optional `authorId` (#1947): the source's id of the author, such as a Jira account id. It is 1 to 128 letters, digits, `:`, `_` or `-`; a value outside that is an invalid answer. The Jira plugin fills it from `author.accountId` and leaves it out when the id does not fit. The Linear plugin fills it from the user id of the author (a UUID), and leaves it out when the id does not fit.
- **Ids are numbers.** A comment id is a string. Names are text up to 100 characters with no control
  characters.
- **Limits.** Each call has 30 seconds. The `signal` is aborted at the deadline; stop your work when it
  fires. At most 8 calls may be waiting at once; a call beyond that is refused without asking. A call
  that runs past its deadline keeps running in your code, but its answer is ignored.
- **Failure.** A throw, a rejection, a timeout, a refused call or an answer that is not valid makes the
  call fail with a message in fixed words, such as `work source "tracker": read() failed`. The text of
  your error is not passed on. Each problem is listed once in the problem list (`scf plugins`, `GET /api/plugins`).
- **Wrong use stops the start.** A second `workSource` call (in this plugin or another), a call after
  `register(api)` has ended, a source without all seven functions, or a source with only some of the four
  writes gives a `PluginLoadError` that names the plugin.
- **Names.** The name `github` is reserved for the built-in source. A second plugin with a name that is
  already supplied is not used; the problem list says which plugin holds the name, and the first one stays.
- **Removal.** When the plugin is disposed, or the start fails after this plugin, its source is removed,
  and any handle kept from before refuses every call.
- **Not in this part.** A source cannot search for items or tidy closed items. A watcher that uses a plugin
  source will not run flows that read the item with the story tool, and comments from a plugin source cannot
  approve or overrule a run. Branches, pull requests, merges and CI stay with the repository.

### Contract tests

`workSourceContract(make, options?)` turns the contract above into test cases. It is exported from
`@melomar-it/scf-core` and imports no test framework, so you run it with the runner you already use.
Run it against your own source before you install the plugin. Each case is `{ name, run() }`; `run()`
returns a promise that rejects when the source breaks a rule.

```ts
// tracker.contract.test.ts (vitest)
import { describe, it } from "vitest";
import { workSourceContract } from "@melomar-it/scf-core";
import { createTracker } from "./tracker.js";

describe("tracker work source", () => {
  for (const c of workSourceContract(async () => {
    // A fresh fixture for every case. Use a test server or a disposable project, never real work.
    const tracker = await createTracker({ fixture: "contract" });
    return {
      source: tracker.source,                       // the source under test (name "tracker")
      open: { id: 1, status: "ready" },             // open, with this status; at most 1000 items have it
      missing: 9999,                                // an id with no item
      closed: 2,                                    // a closed item
      // unusedStatus: "scf-contract-none",         // optional: a status no item has (default shown)
      // addedStatus: "scf-contract-added",         // optional: a status the open item does not have yet
    };
  })) {
    it(c.name, () => c.run());
  }
});
```

- **`make()`** builds the subject. It runs again for every case, so each case starts from the same
  fixture. It may return a value or a promise. It must answer an object with `source`, `open`
  (`id` and `status`), `missing` and `closed`. The four ids differ from each other, and the
  statuses (`open.status`, `unusedStatus`, `addedStatus`) differ from each other.
- **Options.** `timeoutMs` is the deadline of one whole case, the making of the subject included: a
  whole number from 1 to 30000, default 4000. A bad option throws a `TypeError` at once.
- **Cases.** The cases run in this order:

  1. has a valid name and all seven functions
  2. lists open items with a status
  3. lists nothing for a status no item has
  4. reads an item with its comments
  5. answers null for an item that is not there
  6. tells that an open item is not closed
  7. posts a comment and answers its id
  8. edits the comment it posted
  9. adds and removes a status
  10. tells that a closed item is closed
  11. shows a posted and edited comment on the next read
  12. shows an added status, and not after removing it
  13. creates an item and reads it back
  14. edits the title and text of an item it created
  15. closes an item it created, and tells that it is closed
  16. reopens an item it closed

- **Write cases (13 to 16).** They run only when the source has all four write functions. A source without
  them passes these cases at once, with no call. A source with only some of them fails them, and case 1
  fails too, with the "come as a set" text.
- **The fixture changes.** Cases 7 to 9 and 11 to 12 post comments and add and remove a status on the
  open item. Cases 13 to 16 create up to five items per run, and some are left closed. Point all of them
  at a disposable fixture only.
- **Failures.** A broken rule rejects with `ContractFailure`. Its message names the source, the call and
  the rule, for example `work source "tracker": read(1) answered an item that is not valid: title: ...`.
  Text from your source is cut to 300 characters, and control characters are shown as spaces. A call
  that does not answer within the case deadline fails with `did not answer within 4 s`.
- **Passing answers.** The checks are the rules of this section: item and comment shapes, the
  `open` and `closed` states, `null` for a missing item, `true` or `false` from `isClosed`, and
  that a comment or status you change is shown by the next `read` or `listOpen`.

The Foundry's own tests run the same sixteen cases against the built-in GitHub work source and against a
test fake, so a source that passes them meets the same rules as the built-in one. Later contract parts add suites for other
plugin kinds in the same style.

## Code platforms

`api.codePlatform(platform)` supplies a code platform, such as GitLab, for the change requests (pull
requests), checks, reviews and comments the Foundry works with (#1873, part 1 of 4 of #1776). It may be
called once per plugin, and only while `register(api)` runs. Detect it with
`typeof api.codePlatform === "function"`. The server opens pull requests through a plugin platform for a
repository that names it in `code_platform.repositories` (#1875); the built-in GitHub platform keeps its own
path, and an install without plugins behaves as before. A shell step on such a repository that runs
`story pr-open` or `story pr-merge` goes through `openChange` or `mergeChange` (#1876). `mergeChange` is called
only for a pull request that the same run opened. Checks, reviews and comments do not use a plugin platform yet.

```js
// plugin.mjs
export function register(api) {
  api.codePlatform({
    name: "gitlab",                                    // 1 to 40 lower-case letters, digits or dashes, starting with a letter
    async openChange(change, signal) { return { id: 7, url: "https://gitlab.example/a/b/-/merge_requests/7" }; },
    async updateChange(repo, id, edit, signal) {},     // answers nothing
    async mergeChange(repo, id, options, signal) { return { merged: true, sha: "abc1234" }; },
    async checks(repo, ref, signal) { return []; },
    async reviews(repo, id, signal) { return []; },
    async comment(repo, id, body, signal) { return { id: "n1" }; },
  });
}
```

The platform has six functions. Each takes an `AbortSignal` last and may return a value or a promise.
Three more lookups are optional (#2202, plugin API `0.18`): a platform gives all three or none. A platform
that gives only one or two is refused at load, and the problem list names the missing ones.

| Function (optional) | Arguments | Answer |
|---|---|---|
| `findChange` | `repo`, `head` (a branch); `signal` | `{ id, url }` of the open change whose head is `head`, or `null` when there is none |
| `changeState` | `repo`, `id`; `signal` | `"open"`, `"merged"`, `"closed"` or `"gone"` (the change does not exist) |
| `branchMerged` | `repo`, `base`, `head` (a branch or a commit id); `signal` | `"merged"` when `head` has no commit that `base` lacks, `"not_merged"` otherwise, or `"gone"` when `base` or `head` does not exist |

- **Use.** These answer what a store needs (`findChange` after a run opened a change, `changeState` after a
  merge or close, `branchMerged` to tell whether a branch has landed). The Foundry calls them only on a
  platform that gives all three; a handle without them has no such methods.

| Function | Arguments | Answer |
|---|---|---|
| `openChange` | `change`: `repo`, `head`, `base`, `title`, `body`, optional `draft`; `signal` | `{ id, url }`: `id` a positive whole number, unique in the repository |
| `updateChange` | `repo`, `id`, `edit` (at least one of `title`, `body`, `base`, `state` as `"open"` or `"closed"`); `signal` | nothing: the answer must be `undefined`, any other answer is refused |
| `mergeChange` | `repo`, `id`, `options` (`method` `merge`, `squash` or `rebase`, optional `expectedHead`); `signal` | `{ merged, sha? }`; `merged: false` when the change was not merged (for example not open, or the head moved) |
| `checks` | `repo`, `ref`, `signal` | an array of `{ name, state, url? }` (at most 500); `state` is `pending`, `success`, `failure`, `neutral`, `skipped` or `cancelled` |
| `reviews` | `repo`, `id`, `signal` | an array of `{ id, author, state, body, submittedAt? }` (at most 1000); `state` is `approved`, `changes_requested`, `commented`, `dismissed` or `pending` |
| `comment` | `repo`, `id`, `body`, `signal` | `{ id }`: the id of the new comment, a string |

- **Repositories and refs.** `repo` is `owner/name` (or `group/sub/name`), each part up to 100 characters
  of letters, digits, `_`, `.` and `-`. A `ref` is a branch or commit name up to 255 characters; an
  `expectedHead` is a commit id of 7 to 64 lower-case hex digits.
- **Limits.** Each call has 30 seconds. The `signal` is aborted at the deadline; stop your work when it
  fires. At most 8 calls may be waiting at once; a call beyond that is refused without asking. A call
  that runs past its deadline keeps running in your code, but its answer is ignored.
- **Failure.** A throw, a rejection, a timeout, a refused call or an answer that is not valid makes the
  call fail with a message in fixed words, such as `code platform "gitlab": comment() failed`. The text of
  your error is not passed on. Each problem is listed once in the problem list (`scf plugins`, `GET /api/plugins`).
  A bad argument (for example a `repo` that is not valid) is refused the same way, and your function is not called.
- **Wrong use stops the start.** A second `codePlatform` call in the same plugin, a call after
  `register(api)` has ended, or a platform without all six functions or without a valid `name` throws. The
  throw stops the start, and the message names the plugin.
- **Names.** The name `github` is reserved for the built-in platform, and a plugin that uses it stops the start.
  A second plugin with a name that is already supplied is reported in the problem list and is not used; the
  first one stays.
- **Removal.** When the plugin is disposed, or the start fails after this plugin, its platform is removed,
  and any handle kept from before refuses every call.
- **Hosts (#2006).** The platform's own host is not known to the plugin API. The admin lists it in
  `config.yaml` under `code_platform_hosts`, with the platform name and the host (and an optional `ca_file`).
  The Foundry then connects a repository by the platform name and the repository path, as
  `https://<host>/<name>` (or `git@<host>:<name>`). The CA file is given to git for that host only, in the
  connection test. The plugin does not read the list and gets no CA file; a plugin that talks to its host
  itself keeps its own `ca_file` option, as in [The GitLab plugin](#the-gitlab-plugin). Runs on such a
  repository are not supported yet (#1969).

### Releases group (#2203)

A platform may give an optional `releases` group: eleven functions that list, make, publish and remove
releases, attach and remove files, and read and make tags. It is all or none: a group with a function
missing, or a function that is not a function, is refused at load, and the problem list names it. A
platform without the group loads as before. Nothing in the Foundry calls the group yet.

| Function | Arguments | Answer |
|---|---|---|
| `list` | `repo`; `signal` | an array of releases (at most 1000) |
| `get` | `repo`, `id` | the release, or `null` when there is none |
| `latest` | `repo` | the newest published release, or `null`; a draft is never answered |
| `createDraft` | `repo`, `release`: `tag`, `body`, `prerelease`, optional `commit` (7 to 64 lower-case hex digits) | a draft release with that tag |
| `updateNotes` | `repo`, `id`, `body` | nothing |
| `publish` | `repo`, `id` | the release, no longer a draft |
| `remove` | `repo`, `id` | nothing; a release that is not there counts as removed |
| `uploadAsset` | `repo`, `id`, `file`: `name`, `file` (an absolute path) | `{ id, name, url?, size? }` of the asset |
| `removeAsset` | `repo`, `id`, `assetId` | nothing; an asset that is not there counts as removed |
| `tagRef` | `repo`, `name` | `{ name, commit }`, or `null` when there is no such tag |
| `createTag` | `repo`, `tag`: `name`, `commit`, `message` | `{ name, commit }` of the new tag |

- **Inputs.** Arguments are checked before any call. A tag is not empty, has no whitespace, control
  character or `..` and does not start with `-`; it has no length limit. An asset name is a word character
  followed by up to 254 letters, digits, `_`, `.` or `-`. A file path is absolute, at most 4096
  characters, with no control character. Release notes are at most 1,000,000 characters; a tag message is
  1 to 100,000 characters. A refused argument fails in fixed words, and your function is not called.
- **Answers.** Each answer is checked in shape. A release has a valid id, tag and `draft` and `prerelease`
  flags, and at most 1000 assets with unique ids. `createDraft` must answer a draft with the tag asked for,
  `publish` a release that is no longer a draft, and `uploadAsset` an asset with the name asked for.
  `createTag` must answer the tag name asked for, at a commit that one of the two commit ids starts with
  (an abbreviation is accepted). A bad answer fails in fixed words; its text never reaches a log.
- **Limits.** Each call has the 30 seconds of the contract, except `uploadAsset`, which has 10 minutes.

### Code platform contract tests

`codePlatformContract(make, options?)` turns the rules above into test cases. It is exported from
`@melomar-it/scf-core` and imports no test framework. It returns twenty-one cases `{ name, run() }`; give each
one to your runner. Eleven of them test the optional parts: five for the lookups and six for the releases
group. Each of these passes without a call when the platform does not give that part. The cases open, edit,
comment on, close and merge changes, and make releases and tags, so run them only against
a disposable repository, never a real one.

```js
// gitlab.contract.test.ts (vitest)
import { describe, it } from "vitest";
import { codePlatformContract } from "@melomar-it/scf-core";

describe("gitlab code platform", () => {
  for (const c of codePlatformContract(async () => {
    const project = await createProject({ fixture: "contract" }); // a disposable test project, never a real one
    return {
      platform: gitlabPlatform(project.token),  // your platform object, from the same module as register()
      repo: project.repo,                       // owner/name of the disposable repository
      head: project.head,                       // a branch with a commit that base does not have
      base: project.base,                       // the branch the changes go into; not head
      headCommit: project.headCommit,           // optional; a commit id of head. Required when the platform has branchMerged
      missing: 999999,                          // an id with no change in repo
    };
  })) {
    it(c.name, () => c.run());
  }
});
```

- **Subject.** `make()` runs once for each case and must answer a fresh object with `platform`, `repo`,
  `head`, `base` and `missing`. `headCommit` (a commit id of `head`, 7 to 64 lower-case hex digits) is
  optional, but required when the platform has `branchMerged`. Each case opens at most one change from `head`.
  `releaseTag` is a tag name for the release cases (the same rules as a tag above); it is required when the
  platform has `releases`, and then `headCommit` is required too. The release cases make a tag at `headCommit`.
- **Cases.** The platform has a valid name and six functions; a change opens and its id and address
  are checked; it is updated; the checks of `head` and the reviews of the change are read in their shape;
  two comments get two ids; a change merges once, and the second merge answers `merged: false`; a merge
  is refused when `expectedHead` does not match; a closed change does not merge; and a missing change is
  refused by `updateChange`, `reviews`, `comment` and `mergeChange` (the last answers `merged: false`).
  When the platform has the optional lookups, five more cases run: a change is found by its head after it
  opens; it is not found after a merge or a close; the state after a merge and after a close is `merged` and
  `closed`; a missing id answers `gone`; and `branchMerged` answers by branch and by commit id.
  When the platform has the `releases` group, six more cases run: a draft is made, read, listed and given new
  notes; a draft is published, and `latest` answers it; a file is uploaded to a draft and removed again; a
  release is removed and is then neither found nor listed; a tag is made and its commit is read; and a
  missing release and a missing tag each answer `null`.
- **Options.** `timeoutMs` is the deadline of a whole case, the making of the subject included: a whole
  number from 1 to 30000, default 4000. A bad option throws a `TypeError` at once.
- **Failures.** A broken rule rejects with `ContractFailure`. Its message starts with the platform's name
  and names the call and the rule, for example `code platform "gitlab": comment("owner/name", 7) answered
  something that is not { id } with an id of 1 to 100 characters`. Text from your platform is cut to
  300 characters, and control characters are shown as spaces. A call that does not answer within the
  case deadline fails with `did not answer within 4 s`, and its signal is aborted.
- **Passing answers.** The checks are the rules of this section: the answer shapes, the states, `merged`
  as true or false, and the `sha` of a merge when one is given.

The Foundry's own tests run the same cases against a test fake. The built-in `github` code platform
is not built on this contract yet.

### The GitLab plugin

`plugins/gitlab/` supplies a work source and a code platform, both named `gitlab`. Its tests run both
contract suites (`workSourceContract` and `codePlatformContract`) against its own fake,
`tests/fixtures/fake-gitlab.ts`. Its mapping of GitLab to the Foundry's terms:

| Foundry | GitLab |
|---|---|
| work item | issue (`iid`), its labels as statuses, its notes as comments; system notes are left out |
| `repo` | project path, URL-encoded in the request |
| change id | merge request `iid` |
| `checks` | jobs of the newest pipeline of the ref |
| `reviews` | approvals (`approved_by`), with state `approved` |
| `comment` | merge request note |
| `findChange` | open merge request whose `source_branch` is the head, from this project (forks are skipped) |
| `changeState` | merge request `state`: `opened` and `locked` are `open`; 404 is `gone` |
| `branchMerged` | repository compare call: no commits between base and head is `merged`; 404 is `gone` |
| `create`, `edit`, `close`, `reopen` | issue `POST` (with `labels` as a comma list), issue `PUT` with `description` and `title`, and `PUT` with `state_event` `close` or `reopen` |
| `releases` group | GitLab release (id = the tag name); release links for the files; generic package `scf-release-files` for the bytes; tags through the repository tags API |

- **Issue writes (#2201).** GitLab keeps no close reason for an issue, so both `completed` and `not_planned`
  send `state_event: "close"`; any other reason is refused before a request. The GitLab plugin keeps
  `apiVersion "0.9"`, so older Foundries still load it and ignore the four writes.
- **Releases (#2203).** A draft is a release with a `released_at` far in the future, which GitLab shows as
  "upcoming"; publishing sets it to now. Each uploaded file is stored once as a generic package, at a path
  built from a hash of its name and bytes, and linked from the release, so a rerun writes the same path. A
  link name already on the release is refused before the upload. `createDraft` with `prerelease: true` is
  refused before any request, since GitLab has no pre-releases. A 404 on `remove` or `removeAsset` counts as
  done. A file must be a regular file (not a symlink, FIFO or folder) of at most 100 MiB; the read stops when
  the call is cancelled. These are not yet checked against a live GitLab.

- **Merges.** `mergeChange` reads the merge request first and merges only when it is open and its head is
  valid. It sends the head it read as `sha`, so a head that moved answers `merged: false`. A `rebase` merge is
  refused before any request, since GitLab does the rebase in the background.
- **Lookups.** `findChange` pages through the open merge requests of the source branch, at most 500; when the
  scan is cut short before a match, the call fails rather than answering `null`. A malformed entry fails the
  call. `changeState` fails for 401, 403 and 5xx, and never answers `gone` for them. A squash merge is
  `not_merged` in `branchMerged`, since its commits are not in the target branch.
- **Job states.** A failed job that is allowed to fail is `neutral`; a blocking `manual` job is `pending`; a
  non-blocking `manual` job is `skipped`. An unknown job state is `pending`.
- **Transport.** Requests use `node:https` only when the plugin has a `ca_file`, with that PEM added to the
  system roots for its requests. Otherwise they use `fetch`. Redirects and `http:` URLs are refused, and
  certificate checks are never turned off.
- **Writes.** A write is sent once and never repeated. If its answer is lost, the caller sees only the
  generic failure, so the write may have happened in GitLab.

Its options, the start rules and the user steps are in the user guide under "GitLab work source and code
platform".

### The Linear plugin

`plugins/linear/` supplies a work source named `linear`. Its tests run the work-source contract suite
against its own fake, `tests/fixtures/fake-linear.ts`, which answers Linear's GraphQL requests over a
loopback server in the chain test. Its mapping of Linear to the Foundry's terms:

| Foundry | Linear |
|---|---|
| work item | issue; id is the issue `number`, title `ENG-123: <title>` |
| `statuses` | labels, the workflow state name, and `assignee:<user id>` (read only) |
| `authorId` | the user id of the comment's author |
| `mine` | a comment the plugin's own key wrote |
| `addStatus` / `removeStatus` | a known state name moves the issue; any other name is a label |

- **Options.** `token_secret` (the stored token), `team` (one team key), `api_url` (https only), and the
  optional `status_in_progress` and `status_done` names. A key is refused as an option.
- **Paging.** `listOpen` reads at most 10 pages, and fails past that rather than returning a partial list.
  Label lookups are capped the same way.
- **Writes.** A write is sent once. If its answer is lost or partly failed, the caller gets "outcome unknown".
- **Token.** Sent only in the `authorization` header to the configured address; never in an error, a log
  or the returned data.

The user steps are in the user guide under "Linear work source".

## Secrets

`api.secret(name)` (plugin API `0.6`) reads one stored token by its name, so a plugin can call a
service without the token in `config.yaml` or in the environment (child processes get the environment,
so a token there would reach them). Detect it with `typeof api.secret === "function"`.

```js
export function register(api) {
  const token = api.secret("tracker-token");   // a string, or undefined when none is stored
}
```

- **Storing.** An admin stores the token through the credentials API, as a `token` credential:
  `POST /api/credentials` with `{"type": "token", "name": "tracker-token", "secret": "<token>"}`. The
  Credentials page lists it with its fingerprint, never the secret; it does not add one.
- **Which one.** The stored token of that name belonging to the oldest active admin that has one.
  `undefined` when none has it.
- **Each call reads the store again**, so a token that was removed is not used after that. Read it at
  the moment of each use rather than keeping the value.
- **Names.** 1 to 100 characters, no control characters and no spaces at either end. A name that
  starts with `repo:` (the repository tokens and keys) is refused. A bad name throws a `TypeError`.
- **When.** During and after `register(api)`, until the plugins are disposed; a call after that throws.
- **Failure.** If the store cannot be read, the call throws `secret(name): the stored credentials cannot
  be read`, with no cause, so no value can reach a log.
- **Keep it out of output.** The value and anything made from it (a header, a URL) must not reach logs,
  problem messages or responses. The plugin's own errors should use fixed words.

## Declared needs

`export const needs` (plugin API `0.8`) lists what a plugin gets and what it may reach. The Foundry
checks the list before `register` runs and then hands out only what is listed.

```js
export const needs = {
  settings: ["site", "email"],                 // the option keys api.options holds
  secrets: ["tracker-token"],                  // the stored tokens api.secret may read
  hosts: [{ option: "site" }, "status.example.com:8443"], // the hosts a run container may reach
};
```

- **Settings.** `api.options` holds only the listed keys. Any other key in the plugin's `options` in
  `config.yaml` is left out and listed once as a plugin problem, with the key name only. Without
  `settings`, the plugin gets all its options.
- **Secrets.** `api.secret(name)` works only for a name listed in `secrets`. Any other name throws and is
  listed once as a plugin problem. A plugin with no `needs` gets no secret at all.
- **Hosts.** The hosts are added to the egress allow list of a run container only when a flow names the
  plugin in its `plugins:` key (see [FLOW_AUTHORING.md](FLOW_AUTHORING.md)); a host the plugin did not
  declare stays blocked there. Each host is `host` or `host:port`, at most 10 per plugin. A wildcard
  (`*.example.com`), `localhost`, a private or IPv6 address, or an invalid host is refused.
- **`{ option: "<key>" }` entries** take the value from the plugin's options. For a secret, the value is
  the name of a stored token; for a host, it is an https address, and its host is used. The key must be in
  `settings` when that list is given.
- **Limits.** At most 50 setting keys, 10 secrets and 10 hosts.
- **Invalid `needs`.** A `needs` that does not fit stops the start with a message that names the plugin,
  before `register` runs. Problems are fixed words and never hold an option value.
- **Shared labels.** When two loaded plugins have the same label, neither one's hosts are added; a flow
  that names that label gets only a `network:` line in its log.
- **Cleanup.** The hosts of a plugin are removed when the plugins are disposed, and when a start fails.

**This is not a sandbox.** `needs` limits what the Foundry hands out (options, secrets and run-container
hosts). The plugin's code still runs inside the server process with the server's full rights: it can read
the environment, the data folder and any file the server can read, and it can make any network call from
the server. Only add a plugin you trust, as the section "Plugin modules" above says.

## Notice channels

`api.noticeChannel(channel)` supplies a channel that gets the notices (#1773, part 7 of #1644). The
built-in channels are desktop and Slack, and they stay as they are: a plugin channel is one more
place a notice goes, so a notice reaches the channels a user has set up and the plugin's channel.
It may be called once, and only while `register(api)` runs. Detect it with
`typeof api.noticeChannel === "function"`.

```js
// plugin.mjs
export function register(api) {
  api.noticeChannel({
    name: "chat",
    // send() gets a frozen copy of the notice and the signal of its deadline.
    send(notice, signal) {
      return postToChat(notice.title, notice.message, notice.url, signal); // true when delivered
    },
  });
}
```

- **The notice.** `send(notice, signal)` gets `title`, `message` and, when the notice has one, `url`:
  an http or https link, opened by a click. The copy is frozen; the channel cannot change the notice
  for the other channels.
- **The answer.** `send` answers `true` (delivered) or `false`, directly or as a promise. Anything else
  counts as not delivered.
- **Deadline.** Each send has 10 seconds. The `signal` is aborted at the deadline and when the plugin
  is disposed, so pass it to your HTTP call. A send that throws, does not answer in time, or answers
  something else gives `false`, and the notice still goes to the other channels.
- **Waiting sends.** At most 8 sends wait at once for one channel. A notice that comes while 8 are
  waiting is not sent to that channel, and the problem list says so.
- **Problems.** A problem is listed once, in fixed words, such as `notice channel "chat": send() has 8
  sends waiting`. The text of your error is not passed on. The list is in `scf plugins` and
  `GET /api/plugins`.
- **Wrong use stops the start.** A second `noticeChannel` call (in this plugin), a call after
  `register(api)` has ended, a channel without a name or a `send` function, or a name that is not one to
  forty lower-case letters, digits or dashes gives a `PluginLoadError` that names the plugin.
- **Names.** The names `desktop`, `slack`, `mail` and `command` are reserved for the built-in channels.
  A second plugin with a name that is already supplied is not used; the problem list says which plugin
  holds the name, and the first one stays.
- **Removal.** When the plugin is disposed, or the start fails after this plugin, its channel is
  removed, its pending sends are aborted, and any handle kept from before answers `false`.
- **Not in this part.** Slack has not moved out of the core; it sits behind the same contract.

### Notice channel contract tests

`noticeChannelContract(make, options?)` runs the rules above as test cases. It is exported from
`@melomar-it/scf-core` and imports no test framework. `make()` returns the channel under test, a
second channel of the same kind that is set up so delivery fails (it must answer `false`), and,
optionally, `received()`, which counts the notices the far end got. When `received` is given, each
delivered notice must raise the count by one.

```ts
import { describe, it } from "vitest";
import { noticeChannelContract } from "@melomar-it/scf-core";
import { createChat, createBrokenChat } from "./chat.js";

describe("chat notice channel", () => {
  for (const c of noticeChannelContract(async () => {
    const chat = await createChat({ fixture: "contract" }); // a disposable test room, never a real one
    return {
      channel: chat.channel,
      failing: createBrokenChat().channel,
      received: () => chat.count(),
    };
  })) {
    it(c.name, () => c.run());
  }
});
```

The cases check the name and the `send` function, a notice with a link, one without, text with
markup characters, a message of 600 characters, and a failing delivery that answers `false` without
throwing. `timeoutMs` (default 4000, up to 30000) is the deadline of one whole case. A broken rule
rejects with `ContractFailure`. Foundry's own tests run the same cases against a fake channel.

## Outside gates

`api.outsideGate(gate)` supplies a named gate: a system outside the Foundry (a scanner, a change board)
that answers the check results or the approval that an `approval` step with `outside:` waits for (#1772,
part 6 of #1644). It may be called once, and only while `register(api)` runs. Detect it with
`typeof api.outsideGate === "function"`.

```js
// plugin.mjs
export function register(api) {
  api.outsideGate({
    name: "scanner",                                   // 1 to 40 lower-case letters, digits or dashes, starting with a letter
    async ask(request, signal) {
      const scan = await myScanner.latest(request.repository, request.branch, signal);   // your own lookup
      if (!scan) return { state: "pending", reason: "the scan has not run yet" };
      if (scan.clean) return { state: "passed", reason: "no findings" };
      return { state: "refused", reason: `${scan.count} findings`, checks: [{ name: "sast", state: "failed" }] };
    },
  });
}
```

- **`request`** is a frozen copy of: `wait` (`"checks"` or `"approval"`, as the step says), `runId`, `flow`,
  `workspace`, `step`, `visit`, `attempt` (1 for the first ask, then 2, 3 ...), and, when known, `repository`,
  `issue` and `branch`. It has no text of the task, the prompt, the output or any path.
- **The answer** is `{ state, reason?, checks? }`. `state` is `"pending"` (keep waiting), `"passed"` or
  `"refused"`. `reason` is one line, cut to 200 characters; a missing reason shows as `no reason given`.
  `checks` is a list of up to 50 results, each with `name` (1 to 100 characters), `state` (`"passed"`,
  `"failed"` or `"pending"`) and an optional `summary`.
- **Exact commit (#1722).** A step with `outside.exact_commit: true` (the merge approvals of `issue-gitflow`
  and `release-daily`, which take the gate name from `{{vars.merge_approval_gate}}`) adds `request.change`:
  `commit` (the commit a yes must name), `base`, `files`, `added`, `removed` and up to 10 `gates` entries, each
  with `name`, `state` (`passed` or `off`), `accepted` and optional `rule`, `severity` and `key`. These are
  counts and ids only: no path, code or message text. The answer may name `commit`; with `request.change` a
  `passed` counts only when its `commit` is `change.commit`, and any other commit, or none, is still pending.
  Both fields are optional, so a gate that ignores them works as before.
- **Limits.** Each call has 10 seconds, or less when the wait has less time left. At most 8 calls per gate may
  be waiting at once; a call beyond that is refused without asking. A call that ignores the `signal` keeps
  counting as waiting until its promise settles, so a gate that hangs soon has its calls refused.
- **Cancellation.** The `signal` is aborted at the call's deadline and when the run is cancelled. Pass it on to
  your own requests (`fetch(url, { signal })`) and stop your work when it fires.
- **Asking again.** One wait asks many times with the same request; only `attempt` counts up. A resume starts a
  new wait with `attempt` 1. Make `ask()` safe to repeat: read only, with no effects outside (do not open a ticket
  or start a scan per call). Once you answered `passed` or `refused` for a request, answer the same when asked
  again (contract case 5). Use `runId`, `step` and `visit` as a key when your system needs one.
- **What the step does.** The Foundry asks at once, then every `every_sec` of the step (default 30 s, 5 to 3600),
  until `wait_sec` (default 3600 s, 10 to 86400) is over. `passed` lets the step succeed; the `approval.consume`
  policy check still applies to it and can refuse it. `refused` goes to `on_failure` when the step has one.
  Without `on_failure` the run stops with `stopped by plugin <name>: <reason>`. `pending` means keep waiting.
- **Fails closed.** A missing gate, three failed calls in a row (a throw, a timeout, or an answer that is not
  valid), or no decision within `wait_sec` stops the run. A resume asks the gate again. A cancel ends the wait,
  and the step runs again when the run goes on.
- **Failure.** A failed call is listed once in the problem list (`scf plugins`, `GET /api/plugins`) in fixed
  words, such as `outside gate "scanner": ask() failed`. The text of your error is not passed on.
- **Wrong use stops the start.** A second `outsideGate` call (in this plugin or another), a call after
  `register(api)` has ended, or a gate without a valid `name` or `ask` gives a `PluginLoadError` that names the plugin.
- **Names.** A second plugin with a name that is already supplied is not used; the problem list says which
  plugin holds the name, and the first one stays.
- **Removal.** When the plugin is disposed, or the start fails after this plugin, its gate is removed, and any
  handle kept from before refuses every call.

### Outside gate contract tests

`outsideGateContract(make, options?)` gives the contract of a gate as test cases, in the same style as
[`workSourceContract`](#contract-tests). It imports no test framework. Each case is `{ name, run() }`, and
`run()` rejects with a `ContractFailure` when the gate breaks a rule.

`make()` builds a fresh subject for each case and returns `{ gate, passed, refused, pending }`: your gate, and
what to change in the default request so that the gate passes it, refuses it, or still waits for it. The
cases run in this order:

1. has a valid name and an ask function
2. passes the request it should pass
3. refuses the request it should refuse, with a reason
4. answers pending for a request that still waits
5. keeps a settled answer when asked again

`timeoutMs` (option) is the deadline of one whole case, the making of the subject included: a whole number from
1 to 30000, default 4000.

```ts
// scanner.contract.test.ts (vitest)
import { describe, it } from "vitest";
import { outsideGateContract } from "@melomar-it/scf-core";
import { createScanner } from "./scanner.js";

describe("scanner outside gate", () => {
  for (const c of outsideGateContract(async () => {
    const scanner = await createScanner({ fixture: "contract" });   // a disposable fixture, never real work
    return {
      gate: scanner.gate,
      passed: { repository: "scf-contract/clean" },
      refused: { repository: "scf-contract/findings" },
      pending: { repository: "scf-contract/new" },
    };
  })) {
    it(c.name, () => c.run());
  }
});
```

## Connectors

`api.connector(server)` supplies a read-only connector: an MCP-style server a plugin runs for the
Foundry (#1941, part 1 of #1937). It may be called once, and only while `register(api)` runs. Detect it
with `typeof api.connector === "function"`.

The config names the connector with the `plugin` transport. The `name` of the connector must equal its `id`:

```yaml
connectors:
  - id: docs-site
    title: Docs site
    transport: { type: plugin, plugin: "@your-org/scf-plugin-docs" }   # the plugin's package name or file name
    tools:
      - name: docs-site/search
        access: read
```

```js
// plugin.mjs
export function register(api) {
  api.connector({
    name: "docs-site",                                    // the id in config.yaml
    tools: [
      { name: "search", access: "read", description: "Search the docs", inputSchema: { type: "object" } },
    ],
    async call(tool, args, signal) {                      // returns the answer as text
      return await myDocs.search(args.query, signal);     // your own lookup
    },
  });
}
```

- The config entry has no `credential`. It may leave out `hosts`, as above (`hosts: []` is the same); a list with a host is refused. An older Foundry refuses an entry without `hosts`, so write `hosts: []` there.
- Every tool has `access: "read"`. A tool that writes is refused, and so is a connector with no tool.
  A tool name is 1 to 100 letters, digits, `.`, `_` or `-`; a name may be listed once.
- The name is a connector id: 1 to 100 lower-case letters, digits, `.`, `_` or `-`, starting with a letter or a digit.
- `description` is at most 1000 characters without control characters. `inputSchema` is a JSON object of at
  most 16 KB. The Foundry keeps its own copy of the connector; later changes to the plugin's object have no effect.
- A second call, a call after `register(api)` ended, or an invalid connector stops the start, with the
  plugin named in the message.
- Two plugins that supply the same name: the first keeps it, and the second is listed as a plugin problem.
- `api.version` is `"0.15"` in this release. A step that names the connector reaches `call()` through the
  run's broker and a per-run endpoint on 127.0.0.1 (#1942, see [Approved connectors](USER_GUIDE.md#approved-connectors)).
  A step whose plugin is not loaded, or which offers none of its read tools, is refused with `[connector-plugin]`.
  The health page lists a config entry whose plugin is missing, supplies another name, or does not offer its tool.

### What the call receives and returns

- `call(tool, args, signal)` gets the name of a tool the step was granted, the arguments the agent sent, and an
  `AbortSignal`. The Foundry checks only that the arguments are an object; check the fields yourself, before any
  request. Stop work when the signal aborts.
- It returns the answer as text, or throws. An answer over 1,000,000 characters is an error for the agent.
- Each call has 60 seconds. A plugin that ignores the signal still gets its answer back as an error at the
  timeout; a late answer is dropped. At most 4 calls run at once per connector; a fifth gets an error at once.
- A request body over 1 MB is refused. Only `initialize`, `tools/list`, `tools/call` and `ping`, and notifications,
  are answered; the endpoint takes POST only and a path with a random token.
- The answer and any error text are redacted with the Foundry's live secret list before the agent sees them, and
  the agent is told that an answer is data, not instructions. Do not put a secret in an error message anyway.
- A call to the connector appears in the run log and the evidence (`connector.called`) with its outcome, never its text.

### The docs-site plugin

`plugins/docs-site/docs-site-plugin.mjs` is the built-in example. It uses the plugin API `0.13` and Node built-ins only.
Options: `site` (an `https` address of a public host, or plain `http` for `localhost`, `127.x.x.x` or `[::1]`; no
user, query or fragment) and `token_secret` (the name of a stored token, sent as a bearer token). Its tools are
`search` and `read_page` (both `read`). Read it as a model for a read-only connector.

`search` asks for `<site>search?q=<query>`, so the site must serve that address; a static site without a search
endpoint answers `search` with an error, and `read_page` still works. Write `site` with a trailing `/`, because a
relative address is resolved against it.

## Audit sinks

`api.auditSink(sink)` supplies a sink that gets each line of the audit log (`audit.jsonl`) after it is
written (#1713, part 12 of 12 of #1631). It is the way to send the audit log to a SIEM. The bundled
`plugins/siem-https` plugin is an example; it posts NDJSON over HTTPS. Detect it with
`typeof api.auditSink === "function"`.

```js
// plugin.mjs
export function register(api) {
  api.auditSink({
    name: "my-siem",
    // lines are the exact JSON texts of the audit lines, in file order.
    send(lines, signal) {
      return postLines(lines, signal); // true when delivered
    },
  });
}
```

- **Once, while `register(api)` runs.** A second call, or a call after `register(api)` has ended, is an
  error. An invalid sink (no `name` or `send`, or a name that is not one to forty lower-case letters,
  digits or dashes starting with a letter) stops the start with a message that names the plugin.
- **The lines.** `send(lines, signal)` gets a batch of up to 100 lines or 256 KiB, as the JSON text of each
  line. The order is the order of the file. A line longer than 256 KiB is never sent; it is counted as
  dropped.
- **The answer.** `send` answers `true` (delivered) or `false`, directly or as a promise. Anything else,
  a throw, or a timeout counts as not delivered. The batch is then tried again after 1 second, and the
  wait doubles up to 60 seconds. The place moves on only after `true`.
- **Refused.** `send(lines, signal, answers)` gets a third argument, `answers`, which lists `"refused"`. Answer
  `"refused"` only when the receiver refuses the lines for good (a wrong or expired token, a permanent 4xx
  error); it is shown as a problem after the first try, and the batch is still tried again. Your sink must not
  answer `"refused"` unless `answers` lists it: an older Foundry passes no list. A refusal stays shown until a
  send works, so answer `false` for temporary failures (5xx, timeouts, network errors).
- **Deadline.** Each send has 10 seconds. The `signal` is aborted at the deadline and when the plugin is
  disposed, so pass it to your HTTP call.
- **Never blocking.** The audit write does not wait for a sink, and a sink cannot fail a write. Only the
  running server sends; a command that only loads the plugins sends nothing.
- **At least once.** A line can arrive twice, for example after a restart or a crash before the place was
  saved. When the admin has turned audit ids on (`scf audit ids on --older-versions-read-ids`), a line carries
  an `id` (a UUID) that is the same on each send, so the receiver drops a repeat by `id`. Without an `id` (ids
  off, or a line written before they were turned on), the receiver has no reliable key: keep the line, and do
  not drop it by its body or `time` (two different events can look alike). A line written again by the role or
  SCIM replay after a crash gets a new `id`.
- **Lines removed first.** When the audit clean-up (`audit.retention_days`) removes lines before the sink
  sent them, they are not delivered. They are counted, and the problem list shows the count.
- **Place.** Each sink keeps its place in `audit-sink-<name>.json` in the data folder. The file holds a
  position and counts, never line text.
- **Problems.** A problem is listed in fixed words (for example, a send that keeps failing, or lines
  dropped). The text of your error is not passed on. The list is in `scf plugins` and `GET /api/plugins`.
- **Names.** A name that another plugin already supplies is not used; the first one stays and the problem
  list says which plugin holds it.
- **Removal.** When the plugin is disposed, its sink stops and its pending sends are aborted.
- **No contract tests yet.** Unlike work sources and notice channels, this point has no contract test
  suite in the package. Test your sink against a fake receiver on this computer.

## Fault sources

`api.faultSource(source)` supplies a named source of product faults (#1801, part 3 of 10 of #1638).
The core hands a source one signed webhook request from a repository whose `product_signals` entry names
`fault_source`; the source checks the vendor's own signature and maps the body to one fault. The bundled
`plugins/sentry` plugin is the example. Plugin API `0.16` added it. Detect it with
`typeof api.faultSource === "function"`.

```js
// plugin.mjs
export function register(api) {
  api.faultSource({
    name: "my-tracker",
    // request.body is a Buffer of the raw bytes; request.headers has lower-case names (no login,
    // no cookie, no X-Signature); request.secret is the stored signing secret; request.settings
    // holds the repository's fault_source settings (plain text, at most 20).
    webhook(request, signal) {
      if (!signatureOk(request.secret, request.body, request.headers["x-my-signature"])) return { kind: "refused" };
      return { kind: "fault", fault: { key: "123", title: "Crash", text: "details" } };
    },
  });
}
```

- **Once, while `register(api)` runs.** A second call, or a call after `register(api)` has ended, is an
  error. A source with no `name` or `webhook`, or a name that is not one to forty lower-case letters,
  digits or dashes starting with a letter, stops the start with a message that names the plugin.
- **The answer.** `webhook` answers one of `refused` (the signature is wrong: the sender gets 401),
  `ignored` (an event that is not a fault: `{ ok, ignored }`), `invalid` (a body that is not a usable
  report: 400), `settings` (the repository's settings are not usable: 503), or `fault` with a report.
  Anything else counts as a failure (503). It may return a promise.
- **Resolved (#1802).** `{ kind: "resolved", key }` says that the fault with that source key is resolved. The
  core notes it (`{ ok, id, resolved: true, noted }`) and does not change the fault; a key the core does not
  know is answered `{ ok, ignored }`. The core fills `request.answers` with the kinds it accepts
  (`FAULT_WEBHOOK_ANSWERS` in `src/fault-sources/contract.ts`), so answer `resolved` only when that list
  includes it; on an older core, answer `ignored`. A `resolved` answer for a fault that was never reported
  is lost, because nothing is stored for it. Notes are kept in `product-faults.resolved.json`. The bundled
  `plugins/pagerduty` plugin is the example: `incident.triggered` is a `fault`, `incident.resolved` a `resolved`.
- **The report.** `key` is the source's own id of the fault (the same key is the same fault; at most 200
  characters and no control characters). `title` (up to 2000 characters) and `text` (up to 8000) are
  required; `frame` (1000), `culprit` (1000) and `link` (2000) are optional. The core redacts every text
  on its full value and then cuts it, so a plugin must not cut a field itself: a field over its limit
  makes the answer invalid. A `link` is kept only when it is `https` without a user or password, and
  at most 500 characters.
- **Signature first.** Check the signature before you read any field of the body. Use a comparison that
  takes the same time for every value (for example `timingSafeEqual` in `node:crypto`).
- **Deadline.** Each call has 5 seconds. The `signal` is aborted at the deadline, so pass it to your HTTP
  or parsing work. A call still running at the deadline keeps its place in the limit below until it ends. At most 4 calls wait at once; a fifth is refused
  and answered as a failure.
- **Never passed on.** Only the fixed words above reach the caller. The text of your error is not
  passed on, and it is not stored.
- **Names.** A name another plugin already supplies is not used; the first one stays and the problem
  list says which plugin holds it.
- **Removal.** When the plugin is disposed, its source is removed; a call made after that is refused, and
  an answer that comes after it is refused too.
- **Secrets.** The signing secret is given to the source in memory only. It is never stored by the core,
  logged, or returned in an answer. Do not put it in your own log lines either.
- **Stored result.** The core writes the report as an `alert` record of the fault store, with the source's
  name, key, link and culprit kept in `product-faults.sources.json` (see `docs/USER_GUIDE.md`,
  "Faults in your product").
- **Polling (plugin API 0.17, #2038).** A source may also have `poll(request, signal)`. A repository whose
  `fault_source` sets `poll_minutes` (1 to 1440) is asked for new faults at that interval, with the stored
  `credential` as `request.token` (in memory only). The request holds `repo`, `token`, `settings`, `cursor`
  (what you answered last time; undefined before the first answer), `started` (the time polling began for the
  repository; the first poll reads from there) and `now`. Both times are ISO times.
  - **The answer.** `refused` (the token is wrong: the poll stops until the next look, and nothing is stored),
    `settings` (the settings are not usable), or `reports` with `faults` (oldest first, at most 500, keys
    unique, each report as in `webhook`), a `cursor` (1 to 200 characters, no control characters) and, when
    more is left to read, `truncated: true`. The core does not read the cursor; it saves it only after every
    report is recorded, so the same faults may come again. Keys make that a no-op.
  - **Deadline.** Each poll has 30 seconds, and at most 2 polls wait at once; a third is refused and answered
    as a failure. The `signal` is aborted at the deadline and when the server stops.
  - **Stored.** The core keeps the cursor in `product-fault-polls.json` (see `docs/USER_GUIDE.md`, "Faults in
    your product"). Do not put the token in the cursor: a cursor that holds the stored token is not saved.
- **No contract tests yet.** Test your source against a fake of the vendor on this computer, and send
  no request to the real service from a test.

## Semantic versioning

The version of the package is `MAJOR.MINOR.PATCH`. The plugin API version `x.y` names the
public surface that the release has.

- **Patch** (`0.1.1`): fixes only. No names are added, removed or changed.
- **Minor** (`0.2.0`): names may be added. Before 1.0, a minor release may also remove or change
  names; say so in the release notes.
- **Major** (`1.0.0`, `2.0.0`): needed for any removal or change of a name from 1.0 on.

The plugin API version follows the same rule: its `y` part rises with a minor release, and its `x`
part with a major one. The release notes of every release carry a line
`Plugin API: x.y (see docs/PLUGIN_API.md)`. The release workflow adds it.

Behaviour that is not in the table above (log text, file layout under the data folder, the
web interface, the flows built into the Foundry) is not part of the promise. The built-in flows
can change in any release.

## Releases

A release is a git tag `vMAJOR.MINOR.PATCH` that matches `version` in `package.json`. The
workflow `.github/workflows/publish.yml` runs on each such tag. It stops if the tag and the
version differ, runs the build and the public API test, checks that the package imports under its
name and that deep imports are blocked, and publishes with the repository's `GITHUB_TOKEN`
(`packages: write`). No other secret is needed. A second job then writes the plugin API line into
the release notes.
