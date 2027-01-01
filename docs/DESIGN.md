# Spaghetti Code Foundry — design

How the Foundry is built and why. For how to use it, see the [user guide](USER_GUIDE.md); for
the format of flows, [FLOW_AUTHORING.md](FLOW_AUTHORING.md); for the reasons behind many of
these choices, [LESSONS_LEARNED.md](LESSONS_LEARNED.md).

- [1. What it is](#1-what-it-is)
- [2. Design principles](#2-design-principles)
- [3. The parts](#3-the-parts)
- [4. Flows and the engine](#4-flows-and-the-engine)
- [5. Agents and models](#5-agents-and-models)
- [6. The queue](#6-the-queue)
- [7. Watchers: from GitHub issue to merged code](#7-watchers-from-github-issue-to-merged-code)
- [8. The two pipelines](#8-the-two-pipelines)
- [9. Branches: gitflow](#9-branches-gitflow)
- [10. What happens next](#10-what-happens-next)
- [11. Accounts, roles and repositories](#11-accounts-roles-and-repositories)
- [12. Safety](#12-safety)
- [13. Data on disk](#13-data-on-disk)
- [14. The server and its restarts](#14-the-server-and-its-restarts)
- [15. The web interface](#15-the-web-interface)
- [16. Tests](#16-tests)
- [17. Self-repair](#17-self-repair)
- [18. Where it is going](#18-where-it-is-going)

---

## 1. What it is

An AI coding factory that runs on one machine. Work is described as **flows**: YAML pipelines of
agent steps (Claude Code or Codex), shell steps, approvals and branches. The Foundry runs them
headlessly against git repositories — from a task someone types, or automatically from GitHub.

Its main use: put one label on a GitHub issue, and the Foundry asks the open questions, plans,
codes, tests, reviews and merges the story, asking a person only when it has to.

![Today in the Admin view: what waits for you, what is running and what finished](images/home.png)

Node.js and TypeScript (ESM), no web framework, no database. About 15,000 lines of source and
about 27,800 tests (counted on 2026-12-13).

---

## 2. Design principles

1. **Facts by code, judgement by agents.** Whatever can be checked by a shell step (tests pass,
   size is under the limit, the branch is clean, no secret is pushed) is checked by a shell step.
   Agents plan, write and review.
2. **A person only where a person is needed.** A risk score decides; questions are asked up
   front; everything else continues by itself, at once.
3. **Always say what happens next.** Every story and run has one plain sentence: who acts next
   and what they do.
4. **Runs are isolated and resumable.** Each run has its own folder and its own copy of the
   code. Any run can be continued from the step where it stopped.
5. **State lives in files and on GitHub.** No database. A run is a folder; the queue is a file;
   the backlog and its status are GitHub issues and labels.
6. **Safe by default.** Protected branches, a secret scan, budgets, read-only tools for
   reviewers, permissions enforced on the server.
7. **Text from outside is data.** Issue text, comments and step output never become part of a
   shell command.
8. **Small parts, no magic.** Plain modules, plain JavaScript in the browser, flows generated
   from shared blocks.

---

## 3. The parts

```mermaid
flowchart LR
  subgraph People
    B[Browser]
    C[Command line: scf]
  end
  subgraph Foundry["Foundry server (one Node.js process)"]
    API[HTTP API + permissions]
    W[Watchers]
    Q[Scheduler / queue]
    E[Engine]
    N[Next step, Your turn, board, health]
  end
  subgraph Outside
    GH[(GitHub: issues, labels, branches)]
    A1[Claude Code CLI]
    A2[Codex CLI]
    L[Local models]
  end
  D[(Data folder: runs, queue, accounts, config)]

  B --> API
  C --> E
  API --> Q
  API --> N
  W -->|every few minutes| GH
  W --> Q
  Q --> E
  E -->|agent steps| A1
  E -->|agent steps| A2
  A1 -.-> L
  E -->|shell steps: git, gh, tests| GH
  E --> D
  Q --> D
  N --> D
```

| Folder | What it holds |
|---|---|
| `src/engine/` | Runs a flow: steps, jumps, budgets, guards, resume |
| `src/steps/` | The step runners: Claude Code, Codex, shell |
| `src/agents/` | Choosing agent, provider and model; limits, retries, sign-out |
| `src/flow/` | The flow format (schema), loading, blocks, publishing to users |
| `src/queue/` | Scheduler, watchers, dependencies between issues, status comments |
| `src/stories/` | The story store: one interface for a repository's stories and pull requests, GitHub behind it |
| `src/server/` | HTTP API, permissions, board, health, Your turn |
| `src/auth/`, `src/credentials/` | Accounts, sessions, repositories per user, stored tokens |
| `src/next-step.ts`, `src/words.ts`, `src/errors.ts` | The one vocabulary: what happens next, status words, explained errors |
| `ui/` | The web interface: plain JavaScript modules |
| `flows/`, `blocks/`, `scripts/build-flows.mjs` | The shipped flows, the block library, and the generator |
| `tools/` | Helper programs that flows call |

### The story store (#734)

`src/stories/store.ts` defines `StoryStore`: everything the Foundry does with a repository's stories
(issues) and change requests (pull requests). `storeFor(repo)` returns the store of a repository, one
instance per repository string. Today it is always `GitHubStore` (`src/stories/github-store.ts`), which
wraps the functions of `src/github.ts` with the same arguments and timeouts, and calls `gh` directly
where no such function exists. The data types (`Issue`, `RestIssue`, `Comment`, `UpsertResult`) stay
in `src/github.ts`; the store reuses them.

- **No session in the store.** A store keeps no `gh` session. Each call runs in the caller's session
  (`withGhEnv`), as before.
- **Inputs are checked first.** Issue numbers, pull request references, commit SHAs and list sizes are
  checked before `gh` runs, so they cannot become `gh` options or API paths.
- **The synchronous part.** `tools/waits-for` runs `gh` itself, synchronously, so it cannot await the
  store. `store.sync(run)` returns a `SyncStories` (`get`, `list`, `setBody`) bound to the caller's
  runner (a `GhCall`). A confirmed not-found gives `undefined`; a malformed answer or another `gh` error
  throws. The body of `setBody` goes on stdin.
- **The status marker is unchanged.** `upsertStatusComment` still finds the Foundry's comment by
  `<!-- claude-factory status -->`; `BOT_MARKER`, `BOT_MARKERS` and `STATUS_MARKER` are not changed.
- **Every story call goes through the store.** The guard, `tests/story-store-guard.test.ts`, scans `src/`,
  `blocks/`, `tools/` and `scripts/build-flows.mjs` for story calls (`gh issue`, `gh pr`, `gh api` on issues,
  pulls, labels, check runs, or the issue-state GraphQL). Outside `src/stories/github-store.ts` and
  `src/github.ts` there is no story call: the allowlist in that test is empty (#739). The helper scripts in
  `tools/` (`create-split`, `split-family`, `post-questions`, `decide-questions.mjs`, `daily-branch`,
  `issue-digest`) load `dist/stories/store.js` and use `storeFor(repo).sync(gh)`, with the same `gh` runner
  and `FACTORY_GH_BIN` as before. A new story call goes into the store, never into a file.
- **A caller that owns its process.** `openChangeWith` takes a runner: the store builds the `gh` arguments
  and the broker starts the process, with its exact environment, pinned secrets and limits.
- **Flow steps use `tools/story`.** The built-in blocks that read or write a run's story call
  `node "$FACTORY_TOOLS/story"` (#737) instead of `gh`. Change-request (pull request) steps and the
  inline steps of the built-in flows use it too (#738): `open-pr`, `merge`, `ci` and `pr-comments`
  call its `pr-…` subcommands. The tool loads `dist/stories/store.js`, so a step reaches the store
  through one helper, and bodies go through stdin, never a shell argument. Where gh's output or exit
  status must reach the step whole (`pr-open`, `pr-merge`, `pr-checks`, `pr-checkout`), the store runs
  gh with `ghInherit` (`src/github.ts`): gh writes straight to the step's stdout and stderr, and the
  exit status is gh's (a signal gives 128 plus its number). Every other call goes through `gh()`.
- **A local store for a project without GitHub (#764).** `LocalStore` (`src/stories/local-store.ts`,
  `new LocalStore(dir, repo)`) implements the same `StoryStore`. A story is a file in
  `<dir>/.scf/stories/` (the format of `src/stories/story-file.ts`). `src/stories/local-map.ts` scans the
  folder and maps the files to `RestIssue`, `Issue` and `Comment`. Every call reads the files again, so a
  hand edit is seen at the next call. Numbers come from `next-number`, or one above the highest number
  found when it is missing; a number is never reused, because `next-number` is written before a story
  is created. A write takes the lock `.scf/stories/.lock`, created exclusively with the holder's PID and
  a token. A lock whose holder is gone, or that is older than 5 s without a readable holder, is taken
  over under a guard file (`.lock.takeover`). Waiting has a limit (10 s by default). A write goes to a
  temp file and is then renamed (`writeAtomic`). A file that cannot be read is never dropped or
  overwritten: lists show it as a story titled "cannot be read" with the reason in its body, `get`
  reports it, and a write to it fails. Pull request methods fail with "Pull requests are not available
  for a local project". `storeFor` still returns `GitHubStore` for every repository. The shared contract suite
  (`tests/story-store-contract.ts`) runs against both stores.
- **The flow steps on a local store (#765).** `LocalStore` implements the `step…` methods of `StoryStore`
  and `sync(run)`. The texts are built in `src/stories/local-text.ts` from a `StoryView` (`toView()` in
  `local-map.ts`, the gh `issue view --json` shape), not by running the jq programs of `github-store.ts`.
  Every comment has a stable id: `nextCommentId()` gives the next one above the highest used, and
  `comment_top` in the front matter keeps a removed comment's id from being given out again. Writes from
  the synchronous part use `withStoryLockSync()` (`story-lock.ts`), which blocks while it waits for the
  lock, so `sync` is for a tool process only. Both paths share one write body (`applyChange()`).

### Code platform layer (#1726)

The story store also covers the code platform's releases, tags, CI runs and permissions, so
another platform needs one store and nothing else in the server calls `gh` for repository data.

- **Methods.** `StoryStore` has the commit reads (`branchHead`, `fileAt`, `compareCommits`), the CI
  reads (`ciRuns`, `ciJobs`, `ciJobLog`, `ciRun`, `ciRunLog`, `ciLatestFailed`, `ciWorkflowRuns`), the
  caller's permission (`permission`) and `releases(run)`, which returns the tag and release calls on the
  caller's `PlatformRunner`. Reads return the platform's text unchanged; the caller parses it. A release
  is always created as a draft.
- **Sessions stay with the caller.** The release calls that need the caller's own `gh` sign-in take its
  runner; `sessionRunner` in `src/github.ts` turns a time limit that throws into a rejection. Errors from
  the runner pass through unchanged.
- **Inputs are checked first.** Branch names, SHAs, file paths, workflow names, upload URLs and tag names
  are checked before the platform CLI runs. The tag check is loose, so names such as `rel+1/x` still work.
- **Local projects.** `LocalStore` rejects every new call with "Releases, tags and CI runs are not
  supported for a local project", except `permission()`, which returns `admin` because the owner of the
  machine owns the project.
- **Not moved yet.** Repository connection, move to github.com, the repository broker, the local watcher,
  self-update, the skill catalogue and two permission checks in `src/turn-actions.ts` still call `gh`
  directly. Self-update and move-to-github belong to github.com and may stay.

### Store contract and fake platform (#1728)

Every `StoryStore` adapter is held to one behaviour by a shared contract suite, and tests run it
without real services.

- **The fake.** `FakeStore` (`tests/fixtures/fake-store.ts`, built on `FakePlatform` in
  `tests/fixtures/fake-platform.ts`) is an in-memory store with issues, comments, labels, change
  requests, checks, releases, tags and CI runs. `openChangeWith` records a change only after its runner
  succeeds, so a runner that rejects leaves nothing behind. Its `sync()` lists and views change requests
  with its own field list and rejects an unknown JSON field, as `gh` does.
- **The suite.** `describeStoreContract(name, makeStore, { texts? })` (`tests/store-contract.ts`) runs the
  story cases of `tests/story-store-contract.ts`, then the cases for states and labels, the status
  comment and its two markers, `findChange`, `changeState` and `branchMerged` (also with a commit id as
  the head), the not-found errors and the not-supported errors. `texts: false` skips the cases that need
  the text steps. Each test gets a fresh subject from `makeStore`.
- **A subject.** `makeStore` returns a `StoreSubject`: the `store`, the `login` its comments are written
  under, and what the adapter can do. Give `branches` (a `BranchSeed` that makes branches and fast-forwards
  them) when the store has change requests. Otherwise give `noChanges`, the exact error text every
  change-request call must reject with. Give `noPlatform` when the store has no CI, commits, tags or
  releases. A subject with neither `branches` nor `noChanges` fails with "give branches or noChanges".
- **The adapters.** `tests/fake-store.test.ts` runs the suite on `FakeStore` and adds its own cases for
  checks, CI, releases, tags, change requests and `sync`. `tests/github-store-contract.test.ts` runs it on
  `GitHubStore` with the fake `gh`; the fake answers the contract only with `FAKE_GH_CONTRACT=1`, so the
  other `gh` tests keep their answers. Branches come from a bare git repository. `tests/local-store.test.ts`
  runs it on `LocalStore`. Its error texts are written out in full, so a changed text in `src/` fails.
- **A new adapter.** Add a test file that calls `describeStoreContract` with a `makeStore` for the new
  adapter, and fake its platform calls the way `tests/fixtures/fake-gh.sh` does. Each run should take a
  few seconds; a longer file is split or moved to unit tests.

### The public package (#780)

The package `@melomar-it/scf-core` has one public entry, `src/index.ts`, and `package.json`
`exports` lists only `"."`, so a deep import into `dist/` fails. `index.ts` re-exports each name by
hand, with no `export *`, so adding or removing a public name is a visible edit. The build writes
`.d.ts` files (`declaration: true` in `tsconfig.build.json`), so consumers get the types.
`tests/public-api.test.ts` compares the real exports (values by kind, types from the text of
`index.ts`) with `tests/public-api.snapshot.json`, and `apiChange` decides whether a change needs a
minor or a major bump. `PLUGIN_API_VERSION` is checked against the snapshot. The publish workflow
runs on `v*.*.*` tags, checks that the tag matches `package.json`, and before `npm publish` imports the
package by name. `scripts/release-notes.mjs` writes the `Plugin API:` line. The public surface and
the promise are in [PLUGIN_API.md](PLUGIN_API.md).

### Plugins from config (#781)

`src/plugins/load.ts` loads the `plugins:` list of `config.yaml` once, in `startServer`, after the
config is checked and before the queue and the watchers are built. `loadPlugins` resolves each
module (a package name through `import.meta.resolve`, an absolute path as it is), checks that its
real path is not inside a runs folder or a repository (`blockedDirs`), imports it under a 30 s
deadline, and calls `register(api)` under the same deadline. The first failure throws a
`PluginLoadError` that names the module; `startServer` logs it and rethrows, so there is no
half-started server. `api` is frozen and holds `version` (`PLUGIN_API_VERSION`) and a copy of
`options`; the plugin points are added to it by the parts after this one.

The registry (`ApiContext.plugins`) is read-only after start. `pluginProblems` combines the problems
recorded at runtime with a check of the file: when `config.yaml` now lists other plugins than the
loaded ones, or cannot be read, the health line shows it. `PUT /api/config` refuses a `plugins` key
(400), and a save without the key keeps the stored list (`withStoredPlugins`), so the settings page
cannot change it. The settings inventory lists `plugins.*` as exceptions: the file is the only place to set them.

### Identity provider (#833)

A plugin may supply one identity provider (`api.identityProvider({ resolve })`, plugin API `0.4`). The
provider owns sign-in, role and workspace; the Foundry keeps a mirror record per account in `users.json`
(`source: "provider"`, optional `workspace`) so the places that call `getUser(id)` keep working, and the
scheduler's account check does not cancel the queued work of an unknown account.

- `src/auth/identity.ts` is the slot, the 5 s deadline with an `AbortSignal`, the 8-call cap and the
  strict answer check (zod, `.strict()`). It imports only zod and `workspaces/list.ts`, so `plugins/load.ts`
  can use it without a cycle. It reports fixed reasons only.
- `src/server/identity-session.ts` copies the request without the session cookie, and signs in or rechecks.
  Reads of the stores happen after the provider answers, so a change made meanwhile wins.
- `src/auth/provider-users.ts` writes the mirror record under the auth lock. A recheck takes no lock when
  nothing changed and never creates a record.
- `src/server/api-auth.ts` asks the provider on every API call of a provider session (`requireSession`), and
  `GET /api/session` signs in. While a provider is active, sessions of local accounts do not count, and
  password sign-in, setup and password routes are refused.
- Provider accounts have no password; `src/auth/users.ts` refuses the password and profile actions with
  `provider-account` (409) and leaves local admins alone in `hasAdmin` and `isLastAdmin`.
- `src/server/workspace-scope.ts` gives a provider user its one workspace; `src/server/server.ts` checks
  authentication after the plugins register, so a provider-only install may listen on a non-local address.

### GitHub access check (#1711)

With `platform_access.enabled` on, `authorize()` decides from the cache alone. Before a request is
authorized, `preparePlatformAccess(user)` starts the GitHub permission reads for the person's repositories
and waits at most `prepareMs`; a read still pending counts as no access for that request, and its answer is
stored when it arrives. Reads are fetched with `gh` through `execFile`, deduplicated per key (account, login,
method and credential), capped at 4 at once with a waiting queue, and cached 5 min (good) or 60 s (failed).
`src/server/platform-access.ts` holds the cache and the limits; `src/server/workspace-scope.ts` holds the
checks (`checkPlatformScope`, `runInScope`, `queueInScope`, `briefInScope`, `sessionPlatformRefusal`).
Logins are kept by `src/auth/platform-logins.ts`: an admin's link is set under the auth lock, the audit line
is prepared first and an intent is kept until the line is written, so a replay at start-up writes a missing
line once. The audit is therefore at least once, and a duplicate after a stop between the line and the intent
removal is accepted. `close()` and the signal paths in `src/cli.ts` await `disposePlatformAccess()`, so a
pending read and its waiters end before the process exits. Warm-up writes nothing.

### Workspaces (#816)

A workspace is a team. Each repository record, each watcher's runs and each queue entry belongs to exactly one
workspace; a run without a repository is in `default`. `src/workspaces/list.ts` holds the schema of the list
(`WorkspaceListSchema`, used by `ConfigSchema` as `workspaces`, so a bad entry stops the config from being read),
the id rule (`WORKSPACE_ID_RE`, `default` reserved) and the one supplier slot that `api.workspaces(store)` takes
(`supplyWorkspaces()`). The file imports only zod, so `config.ts`, `usage/schema.ts` and `plugins/load.ts` can
use it without an import cycle.

`src/workspaces/index.ts` answers the lookups and never throws: `workspacesOf(userId)` (an account may be in
several workspaces; none gives `default`), `workspaceOfRepo(id)`, `workspaceOfRun(runId)`, `limitsOf(id)` and
`knownWorkspace(id)`. `currentWorkspaces()` reads the plugin's list when one supplies it (a list that fails the
check, or a `list()` that throws or returns a promise, is empty and is reported once), else the list of
`config.yaml`. `workspaceForJob()` looks the repository up by its name, and by the owner when several accounts
have a record of it.

The workspace is decided once, when the scheduler queues a job (`Scheduler.workspaceFor()`), from the variables
the run will use (`freezeRunVars()` freezes them at the same time). It is stored on `QueuedJob` and passed to
`runFlow` as `workspace`, and `run.json` keeps it only when it is not `default`, so older runs and installs
read as before. The flow's own `workspace` setting (`empty`, `repository`, …) says where a run checks out code and
plays no part here. Usage events take the run's workspace (`common()` in `usage/events.ts`), and the schema
refuses an empty value.

The Settings page has no control for the list yet (`workspaces.*` are in `settings/exceptions.ts`).
`setRepoWorkspace()` in `auth/repos.ts` is the only writer of the record field, behind the admin route
`PUT /api/admin/repos/:id/workspace`. `authPlan()` and `transferRepo()` keep the field, so a change of sign-in
or an owner change does not move a repository.

#### Workspace limits and fair share (#819)

The limits are enforced by the scheduler (`src/queue/scheduler.ts`), not by a second picker. `default` and evals
(`localTest`) have no workspace limits, and the scheduler never asks for them.

- **Holds in `limitOf()`.** After the account limits, `wsHold()` returns `workspace` when the workspace has
  `max_concurrent` active jobs (chores count too), or `workspace_budget` when its monthly spend is at
  `monthly_budget_usd`. The budget counts only when `cost_limits` is on. A held job gets the same `limit` marking
  as an account hold, so the status text comes from `words.ts` (`user_limit` with `workspace: true`).
- **Spend.** `spentThisMonthByWorkspace()` in `src/engine/state.ts` sums the cost of the runs of the workspace whose
  `startedAt` is in the current UTC month. It reads every run file (no early exit at an older run) and caches each
  file's value by mtime and size, so a run that is still writing is read again.
- **Month rollover.** A held budget has no event that ends it, because nothing runs while it holds. A timer
  (`monthTimer`) re-runs `pump()` at the next UTC month start (at most every 12 hours). It is stopped when no
  budget holds a job, and in `close()` and `drain()`.
- **Round robin.** Story starts pick the workspace with the oldest `lastStartOfWorkspace` entry, using the same
  `startSeq` counter as owner fairness. Inside that workspace the order is unchanged: the priority block first,
  then the group with fewest active runs, then queue order. `behindPriority` only counts priority jobs of the same
  workspace. With one workspace the turn never changes the order.
- **Test slots.** The scheduler does not count test slots. `workspaceSlotEnv()` (`src/workspaces/index.ts`) gives
  shell and agent steps `FACTORY_WORKSPACE` and `FACTORY_WORKSPACE_TEST_SLOTS` (empty when the workspace has no
  limit); `src/release/host.ts` forwards the same two variables to release builds. `tools/test-slot` takes a
  slot in `<slots-dir>/workspaces/<id>/slot-N` before the machine slot, and the order (workspace, then machine) is
  fixed so two waiters cannot each hold one and wait for the other. The id is checked against
  `^[a-z0-9][a-z0-9-]{0,39}$` before it is used in a path. A workspace limit is never skipped: when the slot does
  not come free, the command is not run and the tool exits 75.
  A slot folder holds `pid` (the holder's pid only, written through a rename) and `start` (the holder's start time,
  `ps -o lstart=` in UTC). A slot is taken over when its pid is not a positive whole number, when it has no pid and
  is older than 30 s, when the holder is gone, or when the pid now has another start time (reused). A slot that cannot
  be read, or has no or an empty `start` while its holder is alive, stays held. A takeover runs under `slot-N.lock.<n>`
  (newest generation only, 30 s stale limit), and a holder removes a slot only while its `pid` is still its own (#1029).

### Workspace folders (#824)

Runs and area locks of a workspace other than `default` live under `<data>/workspaces/<id>/` (`runs/`, `locks/`).
`default` keeps `<data>/runs` and `<data>/locks`; nothing is migrated. The runs folder stays the anchor: `runsDir`
is still the one folder the callers pass around, and `workspaceDir()` derives the container from its parent
(`dirname(runsDir)`). `src/engine/state.ts` holds the helpers: `workspaceDirsIn()` lists the workspace folders
(real folders with a valid id; links and files are skipped), `workspaceRunsDir()` and `allRunsDirs()` give the
runs folders (`<data>/runs` first, so it wins a duplicate id), `runDirOf()` and `listAllRunIds()` find a run in
any of them, and `runIdTaken()` checks a supplied id. `workspaceDir()` and `workspaceRunsDir()` refuse a bad id
and a `workspaces/<id>`, `runs` or `locks` link that leaves the data folder. `src/home.ts` has `workspaceHome()`.

- **Ids are reserved, not checked and written.** A new run takes its id with `mkdir` without `recursive`, so an
  existing folder is an error and a run is never overwritten. The same check covers a supplied id and two creations
  at once.
- **Locks.** `lockRoot(ws)` and `allLockRoots()` (`src/engine/running.ts`) give a workspace run `<data>/workspaces/<id>/locks`,
  set as `SCF_LOCK_DIR` and `FACTORY_LOCK_DIR` for its steps (`src/engine/execute.ts`, `src/agents/run.ts`). The
  monitor's area locks use the key prefix `workspaces/<id>/`.
- **Sandbox.** `src/engine/os-sandbox.ts` allows the workspace's lock folder and denies the default runs root, the
  workspace container derived from `runsDir`, and the plugin exclusions. This holds for a custom `--runs-dir` outside
  the home, data and temporary folders.
- **Sweeps, budgets and clean.** `sweepRunning`, `sweepStaleRunning`, the server's sign-in-folder sweep,
  `migrateDataHome` (`src/home-migrate.ts`), `clean` (`src/clean.ts`) and the daily budgets (`spentToday`,
  `spentTodayBy`, `spentTodayByProject`) read every folder. `adoptRuns` (`src/auth/run-owner.ts`) adopts ownerless
  runs in both layouts and still skips refinement runs.
- **Removed workspaces are read-only.** A workspace that is no longer in `config.yaml` (`knownWorkspace()`) fails a
  new run or a resume with `WORKSPACE_REMOVED` (`Scheduler`, both at queueing and in `runFlow`). `Scheduler.answer`
  throws `AnswerRefused`; `setArchived` returns `"removed"`, which `api-runs.ts` sends as 409; park and clear-park
  return false. The check runs before the saved run is written, so a refused operation leaves it unchanged. Cancel
  and explicit clean still work; the runs stay listed.
- **Watcher.** `src/queue/watcher.ts` no longer creates a run folder for its "planned" log lines. It keeps them in
  memory and writes them once the run exists, so a restart before that loses them.

**Known gaps for part 2 (#818).** These still read one runs folder and see only `<data>/runs`: `scf ops`, evidence
(`evidence` and delivery verify), `analyst/cli`, `ops/usage.ts` and `ops/flaky.ts`. Runs of other workspaces are
invisible to them until a later change covers them. `lifecycle-cli` and `release-cli` read every runs folder since #825.

### Workspace skills folders (#825)

A workspace other than `default` has its own administrator skills folder, `<data>/workspaces/<id>/skills/`.
`workspaceSkillsDir(ws, data?)` (`src/home.ts`) gives it for a valid id other than `default`, and `<data>/skills` for
`default`, no workspace or an invalid id. `workspaceSkillsFolderIn()` (`src/engine/state.ts`) builds the path and
throws when a `workspaces/<id>` or `skills` link leaves the data folder.

- **Registry.** `DiscoverOptions.skillsDir` replaces the first source, the data-folder root, in `buildSources()`
  (`src/skills/registry.ts`). The release store, `skills.roots`, the built-in skills and the repository stay
  install-wide, and so do the pins (`skills.lock.json`), the lifecycle record and the release manifests. The cache
  of `cachedSkillRegistryAt()` keys on the home, the repository and the skills folder, and holds up to 16 registries
  (`MAX_CACHED`) instead of one.
- **Callers.** A run uses the registry of its own workspace in the skill catalogue (`src/agents/run.ts`), the skill
  lock and draft list (`src/engine/skill-lock.ts`), the plan check (`src/skills/run-plan.ts`), the run page's skill
  view (`src/server/api-runs.ts`) and the allowance (`src/server/api-skills.ts`). `scf skills` takes `--workspace <id>`
  for `list`, `pin` and `lifecycle` (`src/skills/cli.ts`); `allow-run` takes none.
- **Finding a run.** `chosenRunDirs()` (`src/skills/lifecycle-cli.ts`) maps each run id of every runs folder
  (`allRunsDirs()`) to one folder. The first folder with a `run.json` wins, as in `runDirOf()`; a folder with only a
  skill lock counts only when no folder has a `run.json` for that id. `runsLocking()` (used when a lifecycle state
  changes) and `releaseList()` (`src/skills/release-cli.ts`) use it, so a team's run is listed.
- **Allowance.** `applyAllowance()` takes a registry per workspace. `runWorkspace()` reads the workspace from the
  run's `run.json` and uses `default` when it is missing or invalid. A run that is not found is checked against the
  `default` registry and answers `no-run`; the allowance never falls through to another folder's lock.
- **Tests.** `tests/workspace-skills.test.ts` (folders, link check, cache, run lookup, allowance, CLI flags) and
  `tests/workspace-skills-run.test.ts` (a team run with its skill, the run page, an allowance through the team
  registry, the catalogue).

### The server image (#1371)

The server runs from an image built from the package (`Dockerfile`, `.dockerignore`, `compose.yaml`). The image is
built and published by `.github/workflows/image.yml` on each `v*.*.*` tag.

- **Stages.** `build` runs `npm ci` and `npm run build`, then packs the package with `npm pack`. `prod` unpacks that
  one package and runs `npm ci --omit=dev`, so the image has no compiler, test tool, docs or dev dependency. `gh-key`
  fetches the GitHub CLI keyring, so `curl` stays out of the final image. The final image runs as `node` (uid 1000),
  with `SCF_CONTAINER=1`, `SCF_HOME=/data` and `CODEX_HOME=/data/.codex`. `tini` is the entry point, so signals reach
  the server.
- **What the image holds for running flows.** Git, `gh` and Codex, because flows run them as steps, and Node.js from
  the base image. Codex's CLI version is a build argument (`CODEX_VERSION`, default `latest`). Claude Code is not in the
  image (#1460); the local build in #1461 adds it back. The image carries the licence notices of what it holds (see
  "Publishing the run images" below). Not included: the Docker CLI, Java, Python, Xcode and simulators. A flow that needs one of them does not
  run in this image. Steps marked **Run in Docker** need a Docker daemon the image does not reach.
- **Base image.** The choice is provisional: `node:22-bookworm-slim` (Debian slim). Three candidates were compared on
  size and on whether the whole server, its agent steps and the tools above work:

  | Candidate | Size (compressed) | Works with the tools above | Reason |
  |---|---|---|---|
  | Distroless Node | to measure | not checked | No shell and no package manager. Agent steps and the git hooks run shell commands, and the CLIs are installed with npm, so a shell and apt are needed in the final image. |
  | Alpine | to measure | not checked | musl instead of glibc. Git and `gh` are in its packages, but the agent CLIs and their native dependencies must be checked on musl first. |
  | Debian slim (chosen) | to measure | not checked | Works with glibc, and `git`, `gh` (GitHub's apt repository) and `tini` install from apt. Largest of the three, but the least risk for this set of tools. |

  The "Works" and "Size" columns are **not filled in yet**: the coding steps cannot run Docker. A person builds each
  candidate (`docker build`, `docker images`, then a run with `docker compose up` and a flow) and records the numbers
  here. If a candidate that is smaller works as well, change the base image in `Dockerfile` (all three stages) and
  record the reason.
- **Security.** The key comes from a Docker secret, never from `environment`. The port is bound to `127.0.0.1` in
  `compose.yaml`, which is what makes `SCF_TRUST_GATEWAY` safe there (see "Running in a container" in chapter 6 of
  the user guide). The container has a health check (`scf live`).
- **Tests.** `tests/docker-image.test.ts` reads `Dockerfile`, `.dockerignore`, `compose.yaml` and the workflow as
  text and checks the rules above (non-root user, no secret in `environment`, `127.0.0.1` binding, health check,
  `SCF_STOP_GRACE_SECONDS` below `stop_grace_period`). Building and running the image happen in GitHub Actions or by
  a person.

### Run containers (#1450)

Each run may later get its own container. This part adds only the service that will start, stop and watch them; nothing
calls it yet, so runs behave as before. Epic #1238 splits the rest into later parts.

The "nothing has run against a real Docker Engine" lines in the parts below were written when each part was built.
Runs have worked in run containers on Docker Desktop for Mac since then. A Linux Docker host has not been tried.

- **Why a separate service.** Only the service talks to Docker. The server and a run never get the Docker socket, and
  neither can ask for a mount or an option that leaves a run container. The service is started by `scf containers`
  (`src/containers/service.ts`) and is refused inside the Compose container (the server there cannot reach Docker), on
  Windows, as root, and when the install record cannot be read.
- **Socket.** `<data>/containers/service.sock`, in a folder with mode 0700; the socket has mode 0600. There is no TCP
  port. A second service for the same data folder does not start (a lock file `service.lock` with the process id;
  a socket that answers means a service is running). The path must fit the 103 bytes of a Unix socket path on macOS.
- **Requests.** One JSON line of at most 64 KiB per connection (`start` carries credentials, #1452), answered with one JSON line. Four operations:
  `start`, `stop`, `status` and `logs`. The zod schemas are strict (no extra fields). The only input is a run id that
  matches `RUN_ID_RE`, plus `lines` (1 to 1000, default 100) for `logs`. A line that does not parse, has an unknown
  field or names another thing is refused, and the log says what was wrong (not the request). A client that sends
  nothing for 5 seconds is dropped. Requests of one run run in order; more than 8 waiting for one run are refused as
  busy. At most 64 connections are open.
- **What a container gets.** `src/containers/args.ts` builds every `docker` argument; `execFile` runs `docker` with an
  argument array and no shell. The container:
  - mounts one folder, the run's `workspace/`, at `/work` (read-write). The run folder must be a real folder inside the
    data folder, not archived, not a link and not in a link path leading elsewhere; the data folder, the runs folder,
    other runs and the Docker socket are never mounted. A missing workspace is refused, so Docker never creates an
    empty folder on the host;
  - runs as the user of the service (`--user uid:gid`; root is refused), with `--cap-drop ALL`,
    `--security-opt no-new-privileges`, `--read-only`, and tmpfs for `/tmp` and for `HOME` (`/home/scf`), both
    with `exec`: Docker's default is `noexec`, and builds and tests write programs there and run them; `/tmp` is a quarter of the memory limit (256 MB to 2 GB);
  - has the labels `scf.install=<install id>`, `scf.run=<run id>` and `scf.deadline=<unix ms>`, and the name
    a readable name (`src/containers/names.ts`): `scf-<repository>-<story>-<ending>`, or `scf-<flow>-<ending>` without a
    story (`scf-run-<ending>` when the flow has no usable name). The ending is the first 6 hex characters of SHA-256 over
    `<install id>\n<run id>\n<attempt>`; names keep only `a-z0-9` and `-`, at most 24 characters per part. A start tries up
    to 3 attempts when Docker says the name is taken;
  - has limits only: `--memory` and `--memory-swap` (the same value, so no swap), `--cpus`, and `--pids-limit 512`.
    `--memory-reservation`, `--cpu-shares` and the CPU pinning options are never passed.
  - never has `--privileged`, `--network host` (or `--net`), `--pid host`, `--ipc host`, `--cap-add`, `--device`,
    a volume flag or `--userns`. A final check of the finished argument list refuses any of them.
  The network is the run's own internal network (#1468, see "Run container network"); the image is `containers.image`,
  checked against the Docker image name rule.
- **Processor limit during tests.** The container starts with `--cpus` = `containers.cpus` (the number the queue counts). Around a shell step that goes through the test slot (`runsTests`, `src/containers/run-steps.ts`) the engine sends the request `limits` with `test` and, in a `finally`, `base`. The service maps the word to `containers.test_cpus` (never below `cpus`) or `containers.cpus` and runs `docker update --cpus <n> <id>` (`cpusUpdateArgs`): no restart, no number from the caller. A container whose step is lost keeps the raised limit only until the engine asks for `base` after the resumed step; the container is removed at the end of the run. A failed change is logged and never fails the step.
- **Config.** `containers.image` (`node:22-slim`), `containers.memory_mb` (2048, 256 to 65536), `containers.cpus`
  (2, 0.5 to 64) and `containers.max_minutes` (120, 5 to 1440). Each is shown in Settings (the Run containers card).
- **Time limit.** The container runs `sleep <max_minutes × 60>`, and the service keeps a timer from the `scf.deadline`
  label. When the deadline passes, the service checks that the container is still the same one and removes it with
  `docker rm -f`. A failed removal is tried again, up to 3 times 30 seconds apart, then logged. At start-up the service
  lists this install's containers: a stopped one is removed, and a running one gets its timer back from its label, so a
  restart does not lose the limit. A container keeps running when the service stops.
- **Stop and status.** `stop` removes the container and cancels the timer only after Docker confirms the removal.
  `status` answers `running`, `exited` or `absent`. `logs` returns the last lines (at most 256 KiB of text).
- **Limits of the design.** Every Docker call has a timeout (30 seconds; 15 minutes for `start`, which may pull an
  image). A `start` that gets no clear answer removes what may exist, so a retry does not leave two containers.
- **Tests.** `tests/fixtures/fake-docker.mjs` records its arguments. `tests/containers-args.test.ts` checks the builder,
  `tests/containers-service.test.ts`, `tests/containers-lifecycle.test.ts` and `tests/containers-boundary.test.ts` check
  the requests, the refusals, the timers and the socket. Nothing has run against a real Docker Engine yet: a person
  must check the `--tmpfs` options with `uid=` and `gid=`, `--read-only` with the image, `--mount` on Docker Desktop for
  macOS, and a service restart with a running container.

---

## 4. Flows and the engine

A flow is a list of **steps**. A step has a type:

| Type | What it does |
|---|---|
| `claude` | An agent step: a prompt, a model, allowed tools. Runs on Claude Code or Codex |
| `shell` | A command. Its output and exit code decide the path |
| `approval` | Stops and waits for a person |
| `parallel` | Runs several steps at the same time |
| `flow` | Runs another flow as one step |

**The path through a flow** is decided by each step's result: `on_success`, `on_failure`,
`routes` (a pattern in the output picks the next step), `pass_if`, and the reserved targets
`next`, `end`, `fail` and `stop`. `max_visits` limits loops such as test → fix → test.
`jump_only` steps run only when another step sends the run there.

**A run** is a folder with `run.json` (status, history of steps, variables, cost), a log per
step, a readable transcript per agent step, and the workspace. The flow definition is stored
with the run, so a resume behaves the same even if the flow changed meanwhile.

**Run states:** `running`, `waiting` (for a person), `stopped` (paused, can continue),
`succeeded`, `failed`, `cancelled`.

**Workspaces.** `worktree` (a git worktree on its own branch), `empty` (the flow clones what it
needs — used by the GitHub flows) or `inplace`.

**Passing information.** A step's output is available to later steps as a template value and as
an environment variable (`$FACTORY_OUT_<STEP>`); flow variables as `$FACTORY_VAR_<NAME>`. This
is how untrusted text travels: as environment variables, never pasted into a command.

**Shipped flows are generated.** `scripts/build-flows.mjs` builds `flows/*.yaml` from shared
pieces (plan phase, test-and-fix loop, review loop, merge). The YAML files are never edited by
hand. The generator makes and checks every flow before it writes any file, then renames each
file into place from a temporary file in the same folder. A `.generation-incomplete` marker in
the folder covers the time between the first and the last rename; the flow loader refuses the
folder while it is there, and a second `npm run flows` finishes the job. `scripts/flow-output.mjs`
holds this logic and the lock that keeps two generators from running at once.

**Packing waits for generation, and the reverse.** `npm pack` runs `prepack` (`scripts/flow-output.mjs prepack`),
which creates `.flow-pack-lock` in the repository root with `wx`, so only one pack can hold it. The file names the npm
process that made it. Inside that window a generator refuses to write, and `prepack` refuses when a generator is
running or a generation is unfinished. `postpack` checks that the lock is still its own, that no generation was
interrupted during the pack, and removes the lock. The lock has no time limit: it holds while the npm process that
made it runs. A generator ignores it only when that process is gone, and on Windows, where the owner cannot be told,
a leftover lock stays until someone deletes it.

A generator from before `.flow-pack-lock` existed knows only the `.generation-lock-<pid>` files. So `prepack` also
writes `.generation-lock-<npm pid>` into each flow folder (`flows/` and `tests/fixtures/flows/`), and `postpack`
removes them again. npm's pid reaches both hooks as their second argument (`$PPID` in `package.json`), so a shell
kept between npm and the hook does not matter. `ps` is only a fallback for a missing or unusable pid, retried up to
three times, and it is not used when the hook gets the pid. `postpack` compares the owner with the one that `prepack`
recorded in the lock.

When the npm process cannot be told, the file is `.generation-lock-0`. A `0` lock counts as running only while
`.flow-pack-lock` holds; once that lock is gone, the next generator or pack removes it. A generator takes
`.flow-pack-lock` for the moment it removes a `0` lock, so no pack can start in that window. A pack that starts
while the lock is held is refused and must be run again. Recovery after an interrupted pack is: delete
`.flow-pack-lock` once no pack runs, then run `npm run flows` (or pack again), which removes the leftover generation
locks.

**Guarded reads.** Every place that runs a flow reads its file through `readFlowText` in `src/flow/load.ts`, which
refuses a folder whose generation did not finish (`IncompleteGenerationError`). This covers `loadFlow`, the admin run
start in `src/server/api-runs.ts`, the architect and the gitflow upgrade of a saved run.

### Run containers (#1451)

With `containers.runs: on` every step of a run runs in one container made for that run. The steps of the run do not
touch the server's files: the engine, `run.json`, logs and evidence stay on the server.

- **Lifecycle.** `drive()` in `src/engine/runner.ts` starts the container (`startRunContainer` in
  `src/containers/run-steps.ts`) before the first step, and stops it in the `finally` before the run is unmarked as
  running, so a done, failed, interrupted or waiting run stops its container. A resumed run goes through `drive()`
  again and gets a new container with the same workspace. A run another process took over keeps its container.
  A failure while starting or saving leaves nothing behind, because the start sits inside the `try` with the stop.
- **Refusals before the first step.** A team's run (held by the OS sandbox), a flow whose workspace is not `empty`,
  a run whose folder is not inside its workspace, and `containers.image` still at its default (`node:22-slim`, no
  Claude, Codex, git or gh) fail the run at once. A shell step with its own `sandbox.docker_image` fails at once
  (`containerStepRefusal`): the container cannot start another one. The OS sandbox is not used for a run in a container.
- **Mounts.** `checkRunMounts` in `src/containers/args.ts` checks and builds five mounts, each named and given once:
  `workspace` at `/work` (read-write), `requests` at `/scf/requests` (read-only), `results` at `/scf/results`
  (read-write), `tools` at `/scf/tools` (read-only, the Foundry's `tools/` with the step runner) and `hooks` at
  `/scf/hooks` (read-only). The two exchange folders are `container/requests` and `container/results` in the run folder;
  they must be real folders, not links. The container runs `node /scf/tools/containers/step-runner.mjs serve <seconds>`
  with `--init`, so the steps' processes are reaped. The rest of the start options are those of #1450.
- **Step requests.** The server writes one request per step as `<id>.json` (a 32-hex id) in `container/requests`:
  protocol version, command, arguments, folder, environment and input, at most 16 MiB. A cancel is `<id>.cancel`.
  The runner checks every field (`validateRequest`) and rejects a request that is not valid.
- **Results.** The runner writes `ready` and `heartbeat` in `container/results`, and for each step `<id>/started`,
  `<id>/stdout`, `<id>/stderr` and `<id>/exit.json`, each written to a temporary file and renamed. The relay
  (`step-runner.mjs relay`, started on the server by `src/steps/process.ts` for each step) copies the output to the
  step's own stdout and stderr and exits with its own result; the step's exit code comes from Docker (#1466, below). Anything the container wrote is untrusted: the relay
  reads plain files only (no links, checked with `O_NOFOLLOW`, at most a fixed size), and any doubt fails the step with
  exit code 125 (`RELAY_FAILED`).
- **Shared path.** `claude.ts`, `codex.ts` and `shell.ts` all reach the container through `src/steps/process.ts`
  (the `container` option), so one path serves every step type.
- **Start time.** The start is timed and kept on the run as `containerStarts` (the last 50 starts, `{ at, ms }`). The
  run page shows "run container started in N ms", or "started K times, last in N ms" (`containerStartText` in
  `ui/run-header.js`).
- **Waiting for the runner.** After the start, the server waits up to 20 seconds for `ready` (polling every 100 ms)
  and refuses to run steps when it does not come.
- **Tests.** `tests/run-containers.test.ts` drives a run with a fake service and checks one container per run, the order
  start, steps, stop, a stop on waiting, and a new container on resume. `tests/containers-step-request.test.ts` and
  `tests/containers-step-runner.test.ts` check the request, the runner and the relay with the real folders and a
  real child process (a step runs as a process on this machine, with paths mapped). `tests/containers-args.test.ts`
  checks the mounts. Nothing has run in a real container: a person must check the mounts and the runner with Docker
  Desktop on macOS and the Foundry server image.

### Run container steps (#1466)

The exit code of a step in a run container is the one Docker reports, never one the container wrote.

- **Requests to the service.** `exec`, `step` and `cancel` in `src/containers/requests.ts` each take a run id and a step
  id (`^[0-9a-f]{32}$`), and are strict zod schemas. `exec` starts `docker exec … step-runner.mjs step <id>` through
  `src/containers/args.ts` (`stepExecArgs`, `stepCancelArgs`: no shell, `execFile`, refused for root and bad ids; the
  exec-only options are checked by `NEVER_EXACT` and `FORBIDDEN`). It runs outside the run's queue
  (`src/containers/service.ts`), so `status`, `stop`, `step` and `cancel` still answer while a step runs.
- **Where the code is kept.** The service writes Docker's exit code to `<data>/containers/steps/<run>/<step>.json`
  (folder 0700, file 0600). That folder is not a mount of the run, so the container cannot write it. The record is
  deleted on a confirmed `stop`, on expiry, and when a run that is not active is removed; a late `exec` answer cannot
  bring a deleted record back.
- **Container state.** `status` also reports the container's state from `docker inspect`: `running`, exited with its
  exit code, `OOMKilled`, or gone. A plain running container still answers exactly `{ok:true,state:"running"}`.
- **Server side.** `followContainerStep` in `src/containers/run-steps.ts` sends `exec`, polls `step` and `status`, makes
  one final `status` look, and then writes the step's `<id>.end` marker atomically. The relay
  (`step-runner.mjs relay`) ends on `<id>.end` and never decides the exit code. `src/steps/process.ts` uses Docker's
  code when the relay returns 0, and keeps the relay's own result otherwise (for example 125 `RELAY_FAILED`). If the
  `.end` marker cannot be written, the relay is killed and the step ends with 125.
- **Messages.** A container that ran out of memory fails the step with "the run container ran out of memory"; one that
  is gone fails it with "the run container stopped". The `OOMKilled` flag stays set for the life of the container, so
  a later failing step may also be reported as out of memory.
- **Time limit, cancel and abort.** These still end the step. The service asks the runner to cancel it
  (`step-runner.mjs cancel <id>`), which stops the step's process group. The step log still grows while the step runs,
  so the no-output checks still see it.
- **Protocol.** `REQUEST_VERSION` and `RUNNER_PROTOCOL` are 3. An older service refuses `exec`, so a container step
  fails with 125 and a hint to restart `scf containers`.
- **Tests.** `tests/fixtures/fake-docker.mjs` (extended for `exec`, `inspect` and a hold file the test releases) and the
  in-memory docker in `tests/containers-helpers.ts` stand in for Docker. `tests/containers-boundary.test.ts`,
  `tests/containers-step-runner.test.ts`, `tests/containers-step-request.test.ts` and `tests/run-containers.test.ts`
  cover Docker's code 3 against `exit.json` 0, out of memory, a container gone between polls, a refused `exec`, an
  `.end` write failure, a silent service, and cancel and time limit. Nothing has run against a real Docker Engine: a
  person must check `docker exec` exit codes and `OOMKilled` on Docker Desktop for macOS.

### Run container restarts (#1467)

A step in a run container goes on through a restart of the server or of the container service. The step's record and its
exit code live outside the server process, so a resumed run reads the step instead of starting it again.

- **What is kept.** Only a top-level `claude` or `shell` step of the run (`engine.keptStepId`, set in `loop()` in
  `src/engine/runner.ts`). When `drive()` is stopped by `RESTART_INTERRUPT`, `src/steps/process.ts` flushes the step log
  up to the last complete line, drops the text the redaction filter still holds (an unfinished line, or the tail of a
  long one), and saves the run's `containerStep` (`{ requestId, stepId, stdoutBytes, stderrBytes }`, see `KeptContainerStep`
  in `src/engine/state.ts`). The byte counts count only what is in the log (`RawLedger` in `src/steps/raw-ledger.ts`, which
  keeps every UTF-16 unit with its raw bytes, so a cut inside a character still gives an exact count). The relay is then
  detached (`follow.detach()`, no `cancel`) and killed with SIGKILL, so the step goes on in the container. If the save fails,
  the step is stopped as before. Other ends of a run (done, failed, cancelled, waiting) stop the container as before; `drive()`
  deletes `containerStep` in that case.
- **Resume.** `startRunContainer` in `src/containers/run-steps.ts` calls `keptStepGone` (`src/containers/kept-steps.ts`)
  before it removes an earlier container. It asks `status`, then `step`, and retries only questions that got no answer,
  for up to 30 s. Only a confirmed answer ends the wait: the container is not running, or the service does not know the
  step, or the run resumes at another step. Then the step runs again and the run log says why. A question that is never
  answered throws `KeptStepUnknownError`: the container and the record stay, and the run is interrupted again, so the next
  resume asks again. When the step is still there, no `exec` is sent: `followContainerStep` runs with `attached` and the
  relay starts at the recorded offsets (`relayTarget` in `run-steps.ts`, the `relay` mode of `step-runner.mjs`). The
  output already in the log is replayed through the step's parsers (`replayKeptOutput`), so the result of the step is the
  one it would have had without the restart; it is not logged again. The exit code comes from `step`, which is Docker's.
- **Keeper.** The service's `docker exec` runs in a detached process, `tools/containers/exec-keeper.mjs`, started by
  `keptDockerExec` in `src/containers/kept-exec.ts`. The keeper writes `{v:1, state:"running"}` to the step record, then
  `{state:"finished", code}` when Docker ends the exec (temp file, then rename). Its pid goes to `<step>.keeper.json`
  (`{v:1, pid}`) next to the record, so the record keeps the strict #1466 format and a rolled-back service can still read it
  (#1471). A keeper that cannot write its record or its pid file exits before the command starts. A keeper that ends without
  a finished record leaves the step "lost" (`STEP_LOST_ERROR`), and the step runs again; a code is never made up. A running
  record with no pid (no keeper file, or an unreadable one) reads "lost" after 30 s (`KEEPER_GRACE_MS`), and a record whose
  pid is gone reads "lost" at once (`recordLost`). Cancel
  still works for a step an earlier service started, because its record says running.
- **Client wait.** `LOST_MS` in `followContainerStep` is 120 s, so a restart of the service does not fail a step that goes on.
  The relay's heartbeat check still sees a frozen container.
- **Sweep.** `sweepContainers` treats a run as active while `runAwaitsResume` (`src/engine/running.ts`) finds a valid
  `containerStep` in its `run.json` (status `running`, or interrupted by a restart). Such a container is kept and its
  deadline timer is armed, so `containers.max_minutes` still ends it. A file that cannot be read counts as waiting.
- **Tests.** `tests/kept-steps.test.ts` covers the record and the checks on resume. `tests/raw-ledger.test.ts` covers the
  byte counts, including a character cut at a chunk boundary. `tests/follow-step-restart.test.ts` covers the follower
  with `attached` and `detach`. `tests/containers-keeper.test.ts` runs the real keeper process. `tests/run-containers-restart.test.ts`
  and `tests/run-process-restart.test.ts` run a restart in the middle of a step, a step that finished during the restart, a
  container gone on resume, and a restart of the service, with real run folders and the fake helper. `tests/containers-sweep.test.ts`
  covers the sweep. Nothing has run with a real Docker Engine: a person must check a restart of `scf containers` during a
  step on Docker Desktop for macOS.

### Git in the run container (#1469)

With `containers.runs: on`, the git calls the engine makes on a run's workspace run in the run container, not on the
server. The server then starts no git on the workspace for these facts while the run goes on. Runs with `containers.runs: off`
use the same code as before (the server's git).

- **One helper.** `src/containers/run-git.ts` runs git through `runProcess(..., { container })` (`containerGit`), with the
  safe settings of `SAFE_OPTIONS` (hooks, fsmonitor and filters off), `protocol.allow=never`, and a fixed environment
  (no global or system config, no lazy fetch, no replace objects). It returns stdout, stderr and the exit code as a
  `GitOutcome` and never rejects: a git problem is a missing fact, never a failed run. Every call has a timeout
  (30 s by default) and a byte limit (32 MiB by default); a call past the limit is aborted while it runs.
- **Result bytes.** The container writes stdout into its result folder. `readResultFile` reads those bytes without following
  links, refuses a folder outside the results folder or a file that is not a plain file, and checks the folder is the same
  before and after the read. Output that contains the redaction mark `***` while the run holds credentials is refused
  ("output was masked"), so a masked fact is never stored.
- **Container copy.** The helper uses a copy of the container without the restart keeper (#1467), so a git call never
  takes over the kept step of the run.
- **Paths fact.** `changedPaths`, `checkoutRoot` and `ensurePathsBase` in `src/engine/diff.ts` take a `PathsGit`
  strategy (`via`). The server's strategy (`hostPathsGit`) is today's code. `containerPathsGit` runs the same calls in the
  container; its private git folder is `/tmp/scf-git-<32 hex>` inside the container (the server's temporary folder is not
  visible there), and it is removed with `containerRemoveScratch`. `step-facts.ts` passes the container strategy when
  `engine.container` is set.
- **Plan carry, skill head and pins.** `carryDepsInContainer` (`src/engine/plan-carry.ts`) and `skillDepsInContainer`
  (`src/engine/skill-lock.ts`) give the async readers of the container. `readProjectPinsAsync`
  (`src/skills/project-pins.ts`) shares its parser with the sync reader.
- **Delivery facts.** `readCommitFactsAsync` (`src/delivery/git-facts.ts`) shares its parser with the sync reader.
  `deliveryAfterStepInContainer` (`src/delivery/write.ts`) reads them through the container; `deliveryAfterStep` does
  nothing for a container run, so the host does not read the commits.
- **Context snapshot.** `headCommitAsync` and `openRepositoryAtAsync` (`src/context/repository.ts`) read a commit through
  the container and load the files in one batch. `contextBeforeStepInContainer` (`src/engine/run-context.ts`) selects
  files in passes until none is missing.
- **Runner.** `drive()` (`src/engine/runner.ts`) calls the container versions of context, delivery and plan carry for a
  container run. It checks `engine.lost?.()` after each wait, so a run that lost its owner stops there. The
  empty-workspace `rev-parse` on the host is skipped when containers are on.
- **Not moved yet.** For a container run these still run git on the server, and move in a later change: the risky check (`riskyGit` in `src/engine/risky-paths.ts`), the run diff and Ask Foundry look-ups (`runDiff`,
  `runDiffAsync`, `workspace-read.ts`, `workspace-fix.ts`), and the evidence values (`src/evidence/record.ts`,
  `src/evidence/finalize.ts`). Until then a container run's workspace is still read on the host for these.
- **Tests.** `tests/run-containers-git.test.ts` covers the helper (timeout, byte limit, masking, links in the result folder,
  the safe settings) and the paths fact in the container against the host. `tests/run-containers-git-flow.test.ts` runs a
  real step runner with real git and a fake `git` on `PATH` that records host calls, and shows that no git starts on the
  host for the paths fact. `tests/delivery-write.test.ts`, `tests/run-context.test.ts` and `tests/skill-project-pins.test.ts`
  cover the async readers. Nothing has run with a real Docker Engine: a person must check the container git on Docker
  Desktop for macOS.

### Repository broker in the run container (#1472)

With `containers.runs: on`, the repository broker (`src/engine/repo-broker.ts`) carries out `branch`, `status` and `commit`
in the run container, through `containerGit` (`src/containers/run-git.ts`), and a `push` from a bundle. On this path the
server never opens the workspace's `.git`, and `unsafeGitSettings` is not used. Runs with `containers.runs: off` use the
broker as before. The code is in `src/engine/repo-broker-container.ts`.

- **Clone and fetch.** A container run refuses `clone` and `fetch` at once with `no-credential` and a plain message
  (`CONTAINER_NO_CLONE_FETCH`); no git or `gh` runs. The container clones and fetches itself, with its read-only token.
- **Local operations.** `containerLocalOp` runs `checkout -B` (from `origin/<from>` when given), `status --porcelain=v1
  --branch`, and `add -A`, `diff --cached --quiet`, `commit` in the container. A commit with nothing staged is "nothing to
  commit" and is `done`. The commit identity is the run's, and `user.useConfigOnly=true` is set.
- **Push, step by step.**
  1. The container runs `git bundle create -q /scf/results/scf-push-<32 hex>.bundle HEAD` (the name is random and the
     server's results folder is the same folder on the host).
  2. `copyBundle` copies the file. It refuses a name that is not that pattern, a results folder that is not the run's
     `container/results`, a link, a non-file, a file with more than one link, a file over 2 GiB (`MAX_BUNDLE_BYTES`), and a
     file that changes between the check and the open. It opens the file with `O_NOFOLLOW` and `O_NONBLOCK`, copies in
     1 MiB chunks, and checks the deadline (the run's timeout) and the abort signal before each chunk. A refused, cancelled
     or failed copy leaves no destination file. It never throws.
  3. In a fresh scratch folder `<runDir>/repo-broker/<32 hex>/` the server runs `git init --bare --template=` (the bare
     repository is `repo.git`), `bundle verify`, and `fetch` of the bundle's `HEAD` into `refs/heads/<branch>`. These run
     with the safe options of `SAFE_OPTIONS`, `scratchGitEnv` (no global or system config, no prompt, `GIT_ALLOW_PROTOCOL=file`,
     no replace objects, no lazy fetch) and the bare repository as `cwd`.
  4. The real remote's branches are fetched with the run's token into `refs/remotes/origin/*`. The pre-push secret scan needs
     them, and nothing from the container is in that fetch. The pushed commit's `.claude-factory/secret-allow` is read from
     the bundle with `cat-file` and written into the bare repository, because the hook reads it from there.
  5. The push runs from the bare repository with the engine's hooks (the pre-push hook and the secret scan), the run's token
     and `--recurse-submodules=no`. The container's bundle is removed in `finally`, and the scratch folder afterwards.
  - The server's calls run in this order: `init`, `bundle verify`, `fetch`, `fetch`, `cat-file`, `push`.
- **Pull request.** `pullRequestInScratch` runs `init --bare` in a fresh scratch folder and then `gh pr create` from it, through
  the store's `openChangeWith`. The workspace is not the working folder of `gh`. `pullRequestOf` (moved here from
  `repo-broker.ts`) reads the page of the pull request from the last line.
- **Cleanup.** A scratch folder that cannot be removed is logged, not a failure, so a finished push or pull request stays
  `done`. `withScratch` makes the folder under `<runDir>/repo-broker/` (the parent is owned by this user).
- **Test seam.** `BrokerContext.containerTest` (`ContainerTest`) lets a test replace the container git, the bundle folder,
  the push URL and the protocol. It is not set in the Foundry.
- **Tests.** `tests/repo-broker-container.test.ts` (new) runs real local git and the real pre-push hook. It covers
  `copyBundle` and `toExec`, a hostile workspace `.git/config` (`core.fsmonitor`, `core.hooksPath` pointing at a script that
  writes a marker) with a control that shows plain git runs those markers, the hook cases (a secret refused, a forged
  `refs/remotes` ref in the bundle, a `secret-allow` rule, a protected branch), links to `/etc/passwd` and to another run's
  folder, a corrupt bundle, a failed `bundle create`, a cancelled run, a cleanup failure, `clone` and `fetch` refusal, and
  the pull request. Nothing has run with a real Docker Engine: a person must check the bundle path on Docker Desktop for
  macOS, where the owner of a file the container writes may differ.

### Crash leftovers (#1454)

A crash can leave a run container or a workspace behind. The container service finds them and removes them.

- **Sweep.** `sweepContainers` in `src/containers/service.ts` lists the containers with this install's label and checks
  each one on its run's request queue. It runs at start-up (a failure there stops the service, as before) and then every
  5 minutes (`SWEEP_MS`). The timer is unref'd, `close()` clears it, and the next sweep is set only after the last one
  ends, so sweeps never overlap. Containers without the install label are never listed.
- **Deciding a run is alive.** `runIsDriven` in `src/engine/run-driver.ts` looks for a live `driver.lock` in the run
  folder, in each candidate place of a run (the runs folder, each workspace's `runs` folder, and the archive). It does not
  need `run.json`. An unreadable lock, a folder that cannot be inspected or a lock held on another host counts as active,
  so nothing is removed on doubt.
- **Removing an orphan.** A container whose run is not active is removed in this order: its `container/` folder (only
  real directories, never through a link), then the container. The folder goes first, so a crash between the two leaves
  the container for the next sweep. A failed `docker rm` leaves the container for the next sweep. A running container of
  an active run is kept and its deadline timer is armed; a stopped one of an active run is removed, its `container/` files
  stay. The event is `orphan-removed`.
- **Workspaces.** `cleanRuns` in `src/clean.ts` keeps the workspace of a restart-interrupted run ("interrupted (can be
  resumed)") unless `includePaused` is set. `cleanLeftWorkspaces` removes the `workspace/` of a run folder that has no
  `run.json`, when it is older than the limit and no driver holds it. It skips links and live drivers, respects `dryRun`,
  and lists a workspace as removed only after the removal succeeds.
- **Tests.** `tests/containers-sweep.test.ts` and `tests/containers-lifecycle.test.ts` run the sweep against the in-memory
  fake `docker`, with real folders and real driver locks. `tests/clean-left-behind.test.ts` runs the workspace pass on
  real folders. Nothing starts a separate driver process.

### Run container network (#1468)

A run container must not reach the Foundry server or other services on this computer (the agent could call the server's
API). Its network is therefore not Docker's default.

- **Two networks per install and run.**
  - The run network has the same name as the run container (`networkCreateArgs`, `runNetworkName`) and is created with `--internal` and
    `com.docker.network.bridge.inhibit_ipv4=true`, so it has no route out and no gateway address on the host. The
    labels are `scf.install`, `scf.run` and `scf.role=run`. The run container joins only this network.
  - The egress network `scf-<install12>.egress` (`egressNetworkCreateArgs`, one per install) is a normal bridge with
    `enable_icc=false`, so the proxies of different runs cannot talk to each other. Its label is `scf.role=egress`.
- **The proxy.** A container named as the run container plus `-proxy` (`egressArgs`) runs `tools/containers/egress-proxy.mjs`
  from the read-only tools mount, with the same hardening as the run container (non-root, `--cap-drop ALL`,
  `no-new-privileges`, `--read-only`, a 16 MiB `/tmp`, 256 MiB, 0.5 CPU, 64 processes). It is created on the run network
  with the alias `scf-egress` (`EGRESS_ALIAS`, port 3128) and then connected to the egress network. It starts with the
  listed hosts as arguments; the list is `runEgressHosts` in `src/containers/hosts.ts`, sent with the start request.
  The proxy only answers `CONNECT` for listed `host[:port]` entries (a missing port means 443). It resolves the name
  itself and refuses every address that is not public (the Docker host, the gateway, the LAN, loopback, link-local),
  then connects to the address it checked. Anything that is not `CONNECT` gets 403. It prints `listening 3128` once it
  listens, and `refused <host:port>` for each refused target (at most 50). `startEgress` in `src/engine/egress.ts`
  is the same logic for the server; a table test keeps the two equal.
- **Allowed hosts.** GitHub (`GITHUB_HOSTS`), the package registries (`PACKAGE_HOSTS`), the model hosts of every agent
  target the flow can use (`modelHosts`, worked out from the environment the agent step gets, so an AI account's
  cleared endpoint overrides count), and the workspace's own `hosts`. The list is capped at 64 entries; when it is cut,
  the model hosts are kept and the workspace's hosts are dropped first.
- **Connector hosts (#1743).** After the list above, `withConnectorHosts` in `src/containers/connector-hosts.ts` adds the
  `hosts` of the connectors the run's steps are granted (`flowConnectors`, from `resolveStepConnectors`, so a connector
  counts only with a granted tool). It runs in three passes, so the order of connectors does not matter: each connector's
  entries are checked (a wildcard, a private or loopback literal, or an invalid entry is a gap for that connector), the
  accepted entries are added, and an http connector's address must be covered by an entry. A gap is reported with its
  reason and the connector is not listed; the rest of its hosts still count. The list is written to
  `container/proxy-hosts.json` (`src/containers/proxy-hosts.ts`) before the proxy is made, and a later start against a running
  proxy with another list is refused (`sameHostList`). The file is not mounted into the run container.
- **Connectors in a run container (#2126).** A Claude Code step that is granted connectors loads them through a relay in its
  container, not through the proxy. `tools/containers/connector-relay.mjs` (started by `step-runner.mjs` for that step only)
  listens on `127.0.0.1:<port>` and serves only `/<random path>/<connector id>`. It holds no secret and no broker token, and
  it writes each POST or DELETE as `<rid>.json` into `connector-<dir>/` in the results folder, then waits for the answer file in
  the requests folder (read-only to the container), and writes `<rid>.done` so the server removes the answer. The server side is
  `src/connectors/container-bridge.ts`: it reads only plain files of the exact name shape below its pinned folder (a link or a
  swapped folder is refused), checks each field, and sends the call to the run's broker route (`openSessionRoutes`), so the
  grant check, the secret and `onCall` are the broker's. Limits: a 4 MiB request, a 32 MiB answer, 8 calls in flight, 16
  waiting, 4096 ids per session, and a 6-minute deadline per call. `close()` cuts the calls still running before the routes
  close. The relay's address is on the container's no-proxy list for that step only (`stepRequest`). The session's MCP config
  is written to the request folder and passed by its container path, so the container cannot change it. A `publicOnly`
  route (every `http` route of a container session) refuses a loopback, private or host address, as a literal or after the
  lookup (`publicLookup`, `EADDRBLOCKED`), and uses no pooled socket. Refused: Codex, plugin connectors, an unknown or
  partial host list (`[connector-host]`), and a container that is not `relayCapable` (kept from before a restart, and
  `[connector-container-route]`). A Claude step with connectors is not kept through a server restart (`keepsThroughRestart`).
- **Start order** (`start` in `src/containers/service.ts`): ensure the egress network; ensure the run network and
  check it with `checkNetworkInspect` (`internal`, `bridge`, this install, this run, `inhibit_ipv4`); create the proxy,
  connect it to the egress network and start it; wait up to `PROXY_READY_MS` (10 s, polled every `PROXY_POLL_MS`)
  for `listening`; then create and start the run container on the run network. Each failed step removes what this
  attempt created, and nothing else: a network that was already there and is not this install's, or a proxy with another
  install's or run's labels, is never removed. A network create is re-inspected once, because a race may have made it.
- **Stop, expiry and failure.** Stop, the deadline timer, a failed run start and a failed credential write remove the
  proxy, then the run network. Objects are found by the labels `scf.install` and `scf.run` and removed by ID; a stop with
  no container still removes the proxy and the network. A running run container whose proxy is gone is rebuilt, so its steps get a proxy again.
- **Crash leftovers.** The sweep (#1454) lists the proxies (`scf.role=egress`) and the run networks (`scf.role=run`) with
  this install's label, and removes those of runs that are not active, as for containers. Old-named objects
  (`scf-<install12>-<run id>`, and `.egress` for a proxy) are found by name and cleaned the same way. A failed `network ls` is logged; runs that still have a proxy are cleaned,
  and a network with no proxy is left for the next sweep.
- **Steps.** A step in a run container gets the proxy variables for `scf-egress:3128` (`proxyEnv` in
  `src/engine/egress.ts`), with an empty `NO_PROXY`, so no step reaches a host outside the list directly. The
  run log has a `· run container: network: …` line with the host names.
- **Args check.** `checkDockerArgs` in `src/containers/args.ts` is the last check of every run and proxy argument list.
  It lets exactly one `--network` through (the run network, or the egress network for the proxy's own create) and
  `--network-alias` only for the proxy. It refuses every other network, port publishing, DNS, IP, link and host-network
  option in every spelling (`--net`, `--network=`, `--dns`, `--add-host`, `--publish`, `--link`, `--ip` and the rest).
- **Limits of this design.** The proxy is the only way out, so a model or GitHub host that is not on the list fails
  for the step. A local model on this computer is not reachable from a run container. The proxy does not inspect the
  traffic inside a tunnel. The Docker behaviour (`inhibit_ipv4` on an internal network, the alias on the run network,
  `scf-egress` resolving) was not run on a real Docker Engine: a person must check it on Docker Desktop for macOS.
- **Tests.** `tests/containers-network-args.test.ts` and `tests/containers-args.test.ts` check the arguments and the
  final check. `tests/containers-network.test.ts` checks the make, check, wait and cleanup paths with the in-memory
  fake `docker`. `tests/containers-egress-proxy.test.ts` starts the real proxy process and checks the tunnel and the
  refusals. `tests/containers-hosts.test.ts` checks the list. `tests/containers-service.test.ts`,
  `tests/containers-sweep.test.ts` and `tests/containers-lifecycle.test.ts` check the start order and the leftovers.

### Tests on GitHub (#1548)

A test step runs the repository's own code, so it must not hold the repository's sign-in; in a run container only a step with `repo_access` gets a token, and only inside the GitHub container (see "Run container credentials"). The old `scripts/github-tests.mjs` pushed from the test step itself, so inside a run container the push failed and it fell back to the whole suite locally. The built-in way splits the work in two. The engine (`githubTestsBefore` in `src/engine/execute.ts`) runs, before a step with `github_tests`, a synthetic trusted step `<id>__github` with `repo_access`: `tools/github-ci.mjs run`. It pushes the committed HEAD to `ci/scf-…`, polls `gh run list` for that commit until all runs are complete (twice the same list), retries once on a failure, deletes the branch, and writes `github-tests.json` (`passed`, `failed` with a report, or `none` with a reason). It reads the failed log through `gh run view --log-failed` (host `*.actions.githubusercontent.com`); it does not download artifacts, whose host (Azure storage) the run proxy does not allow. The test step runs `github-ci.mjs verdict`, which compares the file's commit with HEAD and answers pass, fail or no answer; no answer means the step's own local run, so every failure of GitHub falls back to what ran before. The helper never fails a run: a missing sign-in, a refusal or an error means no answer, and `engine.accessFailed` is restored. The file is in the run folder, which the agent container can write; it is an optimisation, not a gate: the push of develop still needs `develop-tested`, written by `test_develop` after its own pass.

### Run container credentials (#1452)

- **Choice.** `runCredentials` (`src/containers/credentials.ts`) walks every agent step of the flow, including sub-flows
  (up to five levels, each file once), every `min_visit` variant and the router's fallbacks (`flowAgentTargets`). It gives
  one sign-in per agent and provider, from the same sources and in the same order a step uses today (`aiAccountSignIn`,
  the stored token, the server's environment). A run with no agent step gets none. A run with a `github_repo` asks
  `containerRepoToken` for a GitHub App token with `contents: read` for that repository (checks autonomy, the tool
  profile and `repository.access` first; no App request on a refusal). A personal token, a deploy key, a team's run or an
  unlisted repository gets none. The lines for the run log name the kinds only.
- **Delivery.** `start` in `src/containers/requests.ts` carries an optional `credentials` list (at most `MAX_CREDENTIALS`
  entries, each value at most `CREDENTIAL_VALUE`). `credentialsArgs` (`src/containers/args.ts`) adds the tmpfs
  `/scf/secrets` (`noexec`, 1 MiB, mode 0700, owned by the run's user). `service.ts` arms the expiry timer first, then
  runs `docker exec -i ... step-runner.mjs credentials /scf/secrets` and writes the list to its stdin. A failed or timed
  out write removes the container; the timer is disarmed only after Docker confirms the removal. Refusals and answers use
  fixed texts.
- **Runner.** `credentials` mode of `tools/containers/step-runner.mjs` checks the list and writes `credentials.json`
  (0600). A step names a credential by id, and the runner fills the value in at step start. `run-steps.ts` replaces any
  environment value equal to a credential with its reference, so no credential reaches a request file on the host.
  Output is redacted before it is written, including values split across chunks.
- **Admin runs.** `containerSignInEnv` (`src/engine/short-env.ts`), used by `src/agents/run.ts`, gives an admin's agent
  step only the sign-in variables its agent and provider kind allow; a local provider gets none.
- **Tests.** `tests/containers-credentials.test.ts` (sources injected) checks the choice for each kind of flow.
  `tests/containers-service.test.ts`, `containers-args.test.ts`, `containers-step-request.test.ts`,
  `containers-step-runner.test.ts`, `repo-broker.test.ts` and `run-containers.test.ts` check that no value appears in
  the `docker` arguments, the service logs, answers, request files or exchange files.
- **Not checked.** A real Docker Engine: `docker exec -i` stdin on Docker Desktop for macOS, and the tmpfs options under
  `--read-only`. The threat model is in `docs/THREAT_MODEL.md` ("Run containers (#1238)").

### GitHub steps stop before the first step (#2078)

- **Choice.** `githubStepsStop` (`src/containers/github-steps.ts`) is called from `runCredentials` after the GitHub token section, only when no earlier stop is set. The runner passes it for a fresh run only (`summary.history.length === 0 && !summary.containerStep`), the same as the Codex check, so a resumed run is never stopped by it.
- **What it looks at.** The first shell step, in the flow or a sub-flow up to `SUB_FLOW_DEPTH`, that `wantsRepoAccess` accepts and `wantsReleaseSignIn` does not. Sub-flows are walked with the same `seen` set and depth limit as `flowAgentTargets`. A sub-flow that cannot be loaded is skipped here; it reports its own error when it runs.
- **What it reads.** `findOwnedRepo` for the run's owner and repository: the method and the installation id only. The GitHub App with an installation and the `github-token` and `https-token` methods (a stored token) pass. No record, no owner, method `none`, a deploy key, or an App record without an installation id stop the run. An unreadable record list gives `TOKEN_UNREADABLE` (fail closed). The check never calls `repoAccess`, which reads the stored secret.
- **Skipped cases.** No `github_repo`, a local project, a code platform host (refused earlier at `runner.ts`), an invalid repository name, and any flow with no such step (the `github_tests` helper does not count).
- **Why before the first step.** Without the check the run starts its container and loses the run at the pull request or clone step. The existing deploy-key stop at the step (`execute.ts`) still applies to a resumed run, which this check does not see.
- **Tests.** `tests/containers-github-steps.test.ts` (the decision, injected lookup and loader), `tests/container-step-files.test.ts` (the walk of the built-in flows' shell steps, which keeps the container's mounts and packages in step with the tools), `tests/run-containers.test.ts` (the stop in a real runner, no container started).

### Run container Codex login (#1514)

- **Decision: closed, API key only.** A Codex step in a run container signs in with `OPENAI_API_KEY` or `CODEX_API_KEY`
  (or an AI account's key). The owner's ChatGPT login (`auth.json`, from `codex login`) is not given to a container.
  This is the answer the issue allows when no design is safe enough. No runtime code changed.
- **Why not lend the login and take it back (option A).** Outside a container the Foundry lends a copy of `auth.json`
  and writes back a refreshed copy (`src/agents/codex-login.ts`). A container would need a new service operation that
  returns the file from the container's memory over the socket, because the results folder is a folder of the run on
  the server. If Codex refreshes the token during the step, and the container then dies, is killed, runs out of
  memory, times out or the server restarts before the take-back, the refreshed token is lost. Whether ChatGPT refresh
  tokens rotate (so that the old one stops working) was not confirmed. Either way the owner may have to run
  `codex login` again, which breaks "never left invalid". The long-lived refresh token is also in the container for
  the whole step.
- **Why not lend the login without its refresh token (option B).** Codex could not refresh inside the container, so
  nothing would have to come back. The agent would hold only a short-lived access token, and the server would refuse
  to lend when that token expires before the step's timeout. Two things are unchecked and need the real `codex` CLI:
  whether `codex exec` accepts an `auth.json` with no usable refresh token, and how long access tokens last. The tests
  use a fake Codex, so they cannot settle either.
- **Answers to the questions in the issue.**
  - *Refresh that cannot be taken back.* Cannot happen under this decision: no copy leaves the personal file, so a
    container that dies, is cancelled, times out or outlives a server restart cannot lose or invalidate the login.
  - *Two runs of one owner at once.* No login file is shared or written, so there is no lost refresh to guard.
  - *What an agent can do with a copy, and for how long.* Not applicable: no copy is made.
  - *Whose login.* Not applicable here. (Outside a container any run gets the server user's login, which
    is the open question for a future story.)
- **What the user sees.** A fresh run whose flow has a Codex step and no usable key stops before its first step, and no
  container starts. The stop text is `CODEX_CONTAINER_SIGN_IN_STOP` (`src/containers/credentials.ts`): it names
  `OPENAI_API_KEY`, `CODEX_API_KEY`, an AI account and switching run containers off. It holds no value.
- **Reopening the question.** Check with a real `codex exec` first: (1) whether it accepts an `auth.json` without a
  usable refresh token, (2) how long access tokens last, (3) whether refresh tokens rotate. If the answers allow it, a
  design needs: a container-service operation that returns the file, a lock per owner so only one run holds the login
  at a time, and a take-back that is checked before the file is removed. A failed take-back fails the step with a text
  that holds no secret.
- **Tests.** `tests/containers-codex-home.test.ts` checks the stop text: it names each fix and holds no fake key value,
  and a run with no key stops with exactly that text.

### Package cache (#1455)

With `containers.runs: on`, npm packages are shared between run containers. Nothing a run writes reaches another run
without the service's checks.

- **Mounts.** `checkCacheMounts` in `src/containers/args.ts` adds two mounts to a run container: `sharedCache` at
  `/scf/cache/shared` (read-only) and `runCache` at `/scf/cache/run` (read-write). Both must be real folders under
  `<data>/containers/package-cache` (`shared` and `runs/<run id>`). The run's package tools get their cache paths from
  `packageCacheEnv` in `src/engine/os-sandbox.ts`, which `workspaceCacheEnv()` also uses for runs outside a container.
- **Seeding.** `PackageCache.prepare()` (`src/containers/package-cache.ts`) fills the run's npm cache from the shared
  one before the container starts (`seedNpmCache` in `src/containers/cacache.ts`): index files are copied, and each
  content file is a link into the read-only mount. It never waits for a merge.
- **Release and merge.** On stop, `release()` moves the run's folder to `pending` at once, so a new run can start and
  a merge is queued. `package-cache-merge.ts` runs outside the request, one merge at a time. It reads only plain
  files with a size limit (no links), keeps an npm entry only when `parseTarballKey` (`src/containers/npm-registry.ts`)
  accepts its key (registry.npmjs.org tarballs), streams the content through sha512 against the name in the key, and
  compares the checksum with the one the registry publishes (`npmRegistryLookup`: https only, no redirects, a timeout, a
  size cap; it never throws). The index line is written by the service with fixed metadata. Existing entries are never
  overwritten; content goes to a temporary file, then is renamed into place. A merge has a 5-minute budget.
- **Restarts.** `releaseLeftovers()` at start-up merges the `pending` folders a stopped service left behind; `close()`
  waits for running merges before it releases the service lock.
- **Not shared.** Gradle, Maven, pip, Yarn and Go caches stay in the run's own folder for now.
- **Tests.** `tests/containers-package-cache.test.ts` checks the merge with real files and a fake registry, including
  a run that changes a seeded file (the next run still reads the original) and a checksum the registry does not confirm;
  `tests/containers-service-cache.test.ts` checks the wiring in the service. Nothing has run against a real npm install
  or Docker Engine yet.

### Run images (#1459)

The images a run will later use are built from `images/run/`. Nothing pulls or starts them yet (later parts of #1239
do that), so the Foundry's behaviour is unchanged. The aim is that a run gets only the tools it needs.

- **Base image.** `images/run/base.Dockerfile` is `node:<NODE_VERSION>-bookworm-slim` with Git, `gh` (GitHub's apt
  repository), Codex (`@openai/codex`, from npm), and `ps`, `ssh` and `jq`, which the flows call in every run
  (and a user entry for uid 501, which `ssh` needs). Nothing else: no Claude Code, no Java, Python, Go or browser. The
  image runs as `node` (uid 1000).
- **Versions.** Every pinned version is one line of `images/run/versions.env`: Node.js, Git, `gh`, Codex, Temurin (Java),
  Python, Go and Playwright. The Image budget workflow passes each line as a `--build-arg`. A build with a missing
  version fails: the base and the Python and browser layers check that their `ARG` is set. Change a version there,
  nowhere else.
- **Layers.** Each layer is a small Dockerfile on the base, built with `--build-arg BASE_IMAGE=scf-run:base`:
  - `java.Dockerfile`: the Temurin JDK only. No Maven or Gradle; projects use their own wrappers.
  - `python.Dockerfile`: Debian's Python 3 with venv and pip. `PIP_NO_CACHE_DIR=1`.
  - `go.Dockerfile`: the Go toolchain from the official Go image. `GOTOOLCHAIN=local` and `CGO_ENABLED=0`, because the
    image has no C compiler.
  - `browser.Dockerfile`: Playwright at the pinned version with headless Chromium (`--only-shell`), in
    `/opt/ms-playwright`.
- **Rules every image follows.** A non-root user (`USER node`) after the last `RUN`. No build leftovers: apt lists and
  `.deb` caches are removed, and the npm and pip caches and `/tmp` are cleared. A new tool in the base needs a reason
  in the pull request, because every run carries it. A tool that only one kind of run needs belongs in a layer.
- **Size budget.** The `run-images` job in `.github/workflows/image-budget.yml` builds the base and each layer on every
  pull request and prints the sizes. `scripts/image-budget.mjs` compares each image with `budget.images[name].image_bytes`
  in `.github/image-budget.json`. A growth of more than 10% fails the job. An image with no entry passes with "no
  budget yet", and the printed size is what to commit. The older `image_bytes` and `idle_memory_bytes` keys of the
  server image still work.
- **Contents check.** `scripts/image-contents.mjs` reads the listing of every layer of each image (a layer that deletes a
  file counts, so a file removed later is still found) and fails when it finds Claude Code (a `claude` program, the
  `@anthropic-ai/claude-code` package, a `~/.local/share/claude` install) or a sign-in, token or key file (`.claude`,
  `.codex/auth.json`, `gh` hosts, `.netrc`, `.npmrc`, `.git-credentials`, cloud and SSH keys, and similar).
- **Tests.** `tests/run-images.test.ts` reads the image files and the workflow as text: pinned versions, the non-root
  user, cache cleanup, no Claude Code, and layers built on the base. `tests/image-budget.test.ts` checks the budget
  parsing and comparison. The forbidden list and the layer check are covered by the same test file. Nothing has been built on a Docker host yet:
  a person must run the `run images` job once, because a wrong pin makes it fail.

### Publishing the run images (#1460)

`.github/workflows/run-images.yml` publishes the five run images to GHCR as `ghcr.io/<owner>/spaghetti-code-foundry-run-<name>`
(`base`, `java`, `python`, `go`, `browser`). The server image is published by `image.yml` (see "The server image").

- **Tags.** The base image and each layer are built once for the same version and pushed with these tags:
  - On a `v*.*.*` tag, `X.Y.Z` (the release version). The job builds the pinned versions of that release.
  - On the weekly schedule (Monday 05:23 UTC) and by hand, the newest release is rebuilt with the latest base packages
    and pushed as `X.Y.Z-YYYYMMDD` (UTC date). A weekly run never pushes `X.Y.Z`.
  - `X.Y.Z-latest` is the moving tag. The job moves it to the tag it has just published, and it is never built on its own.
  - An immutable tag is never replaced: the guard skips an image whose tag is already published, and the job fails when it
    cannot tell whether the tag exists. Each run's image is pinned
    by digest (#1462), so a moving tag does not change a run that is in progress. Installs pull the moving tag, which is
    the only way a security rebuild reaches them.
- **Scan.** Every image is scanned with Trivy (pinned version) for both platforms before anything is pushed. The push
  stops when a finding is HIGH or CRITICAL and has a fix. Findings without a fix are printed in the log but do not stop
  the push, because a rebuild cannot cure them (`scripts/image-publish.mjs scan`). A report that cannot be read fails.
- **Contents.** Each image is checked by `scripts/image-contents.mjs` (no Claude Code, no sign-in or key file) before the push.
- **Licence notices.** `images/run/notices.sh` copies the Debian copyright files of the installed packages and the
  licence-like files under `/usr/local`, `/opt` and `/app` into `/usr/share/licenses/scf`, and each image has the OCI label `com.spaghetti-code-foundry.licenses` with that
  path. The script never overwrites a file and fails when it finds no Debian notice.
- **Push.** The images are built into a local registry, and what is pushed is copied by digest (`skopeo copy --all
  --preserve-digests`), so the published image is the one that was scanned. Each run's tags are pushed before the moving
  tag moves, and a rerun finishes an interrupted move.
- **Packages.** A package first pushed by the workflow is private until its owner makes it public in the package settings.
  Installs pull without a sign-in, so the owner makes each run image package public after its first push.
- **Secrets.** The registry token is used only by `docker login`. No image holds a sign-in, token or key.
- **Tests.** `tests/image-publish.test.ts` covers the tag rules and the scan decision; `tests/run-images.test.ts` and
  `tests/docker-image.test.ts` read the workflows as text (the scan step, the guard, the weekly schedule, the Claude Code
  check). Nothing has been built or pushed on GitHub Actions yet.

### The skill path

Skills reach an agent in a fixed order. Each stage has its own module:

- **Profile and catalogue:** `src/skills/repo-profile.ts`, `catalogue.ts` and `run-catalogue.ts`.
- **Import evaluation** (`src/skills/evaluate-cli.ts`, read through `staged-cli.ts`): `scf skills selections evaluate` runs `evaluateSourceSkills` on a staged import and the selections. It is offline and writes nothing; no run reads it.
- **Collisions** (`collisions.ts`, rules in `collision-rules.ts`): pure classification and merge of normalized skills; reached from `run-catalogue.ts` only through its optional `candidate` dependency, which no run supplies yet.
- **Canonical selection** (`canonical.ts`, rules in `canonical-rules.ts`, facts in `canonical-facts.ts`): pure choice of one winner per exclusive capability, in the precedence order of `CANONICAL_LEVELS`; reached from `run-catalogue.ts` only through its optional `canonical` dependency, which no run supplies yet.
- **Reviewed frontend profiles** (`frontend-rules.ts`, data only; `frontend-connector.ts`, pure functions): used by `source-evaluation.ts` only for a source whose repository has a profile. Selection happens before normalization, and the profile is authoritative: its capabilities, technologies and category replace the upstream ones, and a `scope` is refused. A folder is reviewed only by a digest in its own rule, added by a code change.
- **Source evaluation** (`source-skill-evaluation.ts`, re-exported by `source-evaluation.ts`, Azure markers in `provider-rules.ts`): pure per-skill verdict of an imported source (selection, licence, undeclared provider needs, overlaps, provider rule); no run calls it yet.
- **Licence review** (`licence-review.ts`): the digest covers the whole licence evidence that can apply to the staged folders (every licence and notice file above or inside them, with its hash or problem), not only the attribution of the promoted skills. A change to a root `LICENSE` therefore needs a new review even when every skill keeps its own licence. Promotion reads it through `licenceReviewProblem`.
- **Provider assumptions** (`provider-assumptions.ts`): a pure, declarative scan of a skill's declared tools, `compatibility` and instructions for Claude, MCP and Anthropic API references. It is recorded in `SkillProvenance.provider` and never grants a tool or blocks a skill.
- **Source profiles** (`src/skills/source-profiles.ts`): pure parser and safe reader of `skill-source-profiles.yaml`, read only by `scf skills profiles check`; no run reads it yet.
- **Skill lifecycle** (`lifecycle.ts`, commands in `lifecycle-cli.ts`): the record `skill-lifecycle.jsonl` in the data folder is append-only JSON lines, one transition or run allowance each, with `seq` counting from 1. The reader replays every line through the same rules as the writer (`lifecycleTransitionProblem`: no same-state change, nothing leaves `revoked`; an allowance only for a quarantined key). A line that is invalid, has an unknown field, has a `seq` gap or a `from` that does not match, a symbolic link, or a file over 4 MiB makes the read fail closed; the reason never holds the file content or the path. Writes take the data-folder lock (`openAppendLocked`) and check the size under it, so a write that would pass 4 MiB is refused with `full` and nothing is written. `effectiveLifecycle` merges the local status with the revocations of approved release manifests: a release revocation wins, and it carries no allowances. The registry (`registry.ts`) keeps the non-active statuses (`lifecycle`) and the release revocations (`revoked`) separately from `byKey`. A registry with an unreadable record has a `lifecycle` problem, and then every id is refused with `ineligible`. Selection (`resolve.ts`) refuses quarantined, retired and revoked versions with reason code `ineligible`, with no fallback to another version of the same id. Run locks (`run-lock.ts`) apply the policy to versions that are already locked: revoked always stops, quarantined stops unless the run is allowed, and the other states only add notes (`runSkillLockNotes`, written by `src/engine/skill-lock.ts`). The admin routes in `api-skills.ts` call the same apply functions as the command line, with `waitMs: 0`, and clear the registry cache after a write.
- **Evaluation gate** (`evaluation.ts`, thresholds in `evaluation-rules.ts`): pure verdict of a candidate from its evaluation record; see "Evaluation gate" below. No run calls it yet.
- **Import review** (`import-review.ts`, rules in `import-review-rules.ts`, command in `review-cli.ts`): pure report of a staged import against the registered skills (licence, attribution, scan, collisions, category); reads only, promotes nothing.
- **Request:** `src/skills/request.ts`; the gates are `risk_gate` and `post_plan`, and the check is the tool `tools/skill-request`.
- **Check after the gate:** `planRunSkills`, `startRunSkills` and `recheckRunSkills` in `src/skills/run-plan.ts`, with `resolve.ts` and `assessSkills` in `unresolved.ts`.
- **Plan record and carry:** `src/skills/plan-record.ts` and `carryRunSkills` in `src/engine/plan-carry.ts`.
- **Lock:** `ensureSkillLock` in `src/engine/skill-lock.ts` and `src/skills/run-lock.ts`.
- **Session:** `skillSession` in `src/engine/skill-lock.ts`, `src/skills/payload.ts` and `src/agents/run.ts`.
- **Run page:** `src/server/skill-view.ts` and `ui/run-skills.js`.

Design rules:

- The resolver and the policy are pure modules: same input, same answer.
- Nothing is written to the workspace, so no skill file appears in a diff.
- Messages are built from validated fields, never from request text.

![The flow editor with a built-in flow](images/flows.png)

#### Approvals in the data folder (#798)

Part 2a of #775 lets the server record approvals itself, in `skill-approvals.json` in the data folder (`src/skills/approvals.ts`):

- **Store.** Schema 1, per source id: the repository key, an optional approved commit (`ref`) and the releases (catalogue, version, digest, and optional `key` and `signature`). The file is at most 256 KiB and at most 200 sources and 100 releases per source. It is written atomically with mode 0600, under the `skill-approvals.lock` file. A read never throws: a missing file is `none`; a link, a special file, a bad schema or an over-size file is `unreadable`. A write over the size limit is refused (`too-large`) and keeps the old bytes.
- **Merge point.** `approvedReleases(rel)` is the only place where the config list and the stored list meet. The same digest in both is one entry (the config entry wins). Two different digests for one catalogue and version drop both and report a conflict. The registry, `release list`/`verify` and the approval code all call it, so they see one list.
- **Refusal.** A root whose release is in conflict is refused (`root-refused`) before the `allow_unreleased` check, for store and administrator roots alike. An unreadable store is a problem; the config entries still load.
- **Ref overlay.** `readSources` replaces `ref.approved` with the stored commit for an enabled `update.auto` source of the same repository key (`withApprovedRefs`). The default reads the data folder; `{ approvals: false }` returns the raw file. `update --due` and release publish overlay the entries they use. `update-cli` edits the raw file, so its "changed on origin" check compares the raw entry (`existingRaw`), and a stored commit is never a false change.
- **Automatic approval.** `approveAutoRelease` (`src/skills/auto-approve.ts`) is the entry point for part 2b. It checks the source (first-party, enabled, `update.auto`), the stored release and its verification, and that every package comes from the source's repository with first-party trust. It refuses a conflict with config or store. When `skills.releases.keys` is set it signs with `skills.releases.auto_key` (the key must match `keys[id]`). Its order is fixed: the audit line is prepared under the audit lock first (a failure refuses and changes nothing); then the store entry is written; then the audit line is appended. If the append fails after the write, the result is `approved` with a note, and the store entry is the durable record. A rollback is not done, because it would be riskier than the note.
- **Not in this part.** The automatic update chain (#799, below) is the first production caller of `approveAutoRelease` and `recordApprovedRef`. Retention of automatic releases (removing old folders under a lock, with run-lock checks) is a later part and is not here; no release is deleted by this change.

#### Automatic update (#799)

Part 2b of #775 turns a due update of a first-party source with `update.auto` into a release and an approval, with no pull request. The chain is `autoUpdate()` in `src/skill-import/update-auto.ts`, called by `updateSource` (`update-cli.ts`) for a due run of such a source. Every other run keeps the review pull request.

- **Order.** Fetch the commit of `ref.track`; stage it (`stageSource`, quarantine only); run the gates per skill and the evaluation suite of the catalogue, when it has one; publish the release; approve it with `approveAutoRelease`; record the commit with `recordApprovedRef`. Each step writes one `skill-auto-update` audit line. Nothing waits for the network after the publish.
- **Gates without review files.** `src/skills/release-publish.ts` splits the old `buildRelease` loop into `gateReleaseSkills()` (per skill, returns the passed skills and the failures with a gate name) and `finishRelease()` (builds the manifest and the release). `buildRelease` keeps its committed-review path and its results; the automatic path needs no `skill-releases.yaml` or `skill-sources.yaml` review file. The chain builds its gate input in `src/skills/auto-release.ts` (`buildAutoRelease()`), which reads the approved releases of the data folder.
- **Partial release.** A skill that fails a gate is left out. The release holds the others, and the failures are recorded, so one bad skill never stops the source. A source where every skill fails releases nothing (`blocked`).
- **Versions.** `autoSkillVersion()` in `src/skills/auto-version.ts` is pure: no approved base gives `1.0.0` (or a higher declared version); the same digest as the base keeps the version; a higher declared version wins; a changed file list is a minor bump, changed text a patch bump. `bumpMinor` and `bumpPatch` drop a prerelease part. The base is the newest approved release that holds the skill. A pinned version is never edited; a change gets a new version.
- **Catalogue.** The catalogue id is the source id; the version is `1.0.<n>`, one above the highest `1.0.<k>` in the release store or in the approvals (`nextAutoVersion`, `AUTO_VERSION_RE`). A stored release with the same id, version and different bytes refuses the publish.
- **Record.** `src/skills/auto-updates.ts` writes `skill-auto-updates.json` (schema 1, mode 0600, atomic, under a lock). Per source: `at`, `commit`, `result` (`released`, `unchanged`, `blocked` or `failed`), an optional `release` and the failed skills. A failed skill has `skill`, `gate` and `message`, where `message` must equal the fixed sentence of its gate (`GATE_MESSAGES`). The record holds no upstream text. Read never throws; an unreadable file is `unreadable`.
- **Concurrency.** One chain per source at a time: `autoUpdate()` takes `skill-auto-update-<id>.lock` in the data folder without waiting. `recordApprovedRef` takes the stored commit it expects; a commit changed meanwhile gives `stale` and the run stops with a `PROBLEM`, though the release stays approved.
- **Failures.** A fetch failure writes an audit line and a `PROBLEM`, no release and no record. The sweeper (`src/server/skill-update-sweep.ts`, actor `monitor`) turns the `PROBLEM` into a monitor finding, as for review sources.
- **Not here.** The route and the Skills card for the record are part 3 (2c). The record is the input for those issues.

#### Evaluation gate

A candidate skill is promoted only on one verdict from its evaluation record (`src/skills/evaluation.ts`, #501):

- **Record.** `EvaluationRecord` (`schema: 1`) holds the candidate, the suite digest and scenario inputs, the runtime, the time, the scores of every sample per dimension, findings and evidence. Its digest hashes a header line and canonical lines, so key order does not change it. A credential-like text anywhere in the record is refused.
- **Dimensions.** `selection`, `instructions`, `conflicts`, `context` and `tools`. The four offline ones are always mandatory; `instructions` is mandatory only when the suite says so. A suite can make a threshold stricter, never looser.
- **Verdict.** `evaluationGate` passes only when every mandatory dimension meets its threshold, the safety gate (`promotionBlockers`) has no blocker and the licence is `allowed`. Each failure has a reason code.
- **Modes.** `new` uses absolute thresholds. `upgrade` also requires that no score is lower than the baseline (the record of the current canonical version) by more than the sample spread or 0.1. `duplicate` compares two candidates for one capability and names the clearly better one, or reports no clear difference.
- **Outcome.** `evaluationOutcome` turns the result into the `passed` or `failed` value of `CanonicalCandidate.evaluation`.

The gate reads no clock, file, process or network, and gives the same answer for the same input in any order. Running suites and storing records is a later step.

#### Agent runs of the scenarios (#536)

`scf skills score <source> --agent` (`src/skill-eval/score.ts`, runner in `src/skill-eval/run.ts`, packages in `package.ts`, fixtures in `fixture.ts`) runs each `instructions` scenario with a Claude agent. Each run is one arm of the flow built in memory: `workspace: empty`, skills `explicit`, and the steps `fixture` (a clone of the snapshot), `work` and `check`, all boxed. It is not a flow file.

- **The user's run is reused.** The temporary data folder has no user entry for its owner, so `userAccount` treats the run as a user's run and fails closed. That turns on the OS sandbox, the short environment, step isolation and the private agent home (`sandboxedRun`, `shortEnvRun`, `stepIsolated`, `agentHomeEnv`) without a change to the engine. The evaluation adds only what a user's run lacks: the evaluation limit below, and a `dontAsk` work step with the tools of its scenario policy.
- **One process-wide folder switch.** `switchDataFolder` sets `FACTORY_HOME`, `SCF_HOME`, `FACTORY_LOCK_DIR` and `SCF_LOCK_DIR` to the temporary folder. The four are needed because the sandbox, the running-job and monitor code each read a different one first. It also sets `FACTORY_NO_NOTIFY=1` and `FACTORY_NO_FAILURE_MODEL=1`, and clears `SCF_STEP_ENV_PASS` and `FACTORY_STEP_ENV_PASS`. `serverPassList` (`src/engine/short-env.ts`) is always applied, so the environment of a run holds only the model key. Everything is restored in `finally`. The real data folder gets only the evaluation record, and its `skills.lock.json` and `skills/` stay byte for byte the same.
- **Arms run one after another.** The candidate is written as a Foundry package with `id` as the `SKILL.md` name, and its digest is kept as evidence `agent-package`. A baseline is copied unchanged and its digest is checked. Each arm has its own `skills.lock.json`, so no arm sees another arm's skill. The arm folder is removed when the arm ends.
- **Paired baselines.** Each of the (at most four) baselines from `gateChecks` runs the same number of times as the candidate, with the same suite. Its offline score is made too. The results go into the candidate's `agent` block, so the gate compares the pair in one record. This is needed because adding `instructions` changes the suite digest, which makes every stored baseline record of an older suite mismatch. `gateImport` and `compareBaseline` therefore prefer the paired baseline.
- **Limits.** While a run is in progress, the evaluation limit (#534) holds: outbound TCP only to the model's port, the real data folder unreadable, and only the scenario's tools. The network is therefore not host-limited, and the record says so (`agent.network`).
- **Stop and cleanup.** Each job has a deadline: fixture 120 s, work `timeout_sec`, check 300 s. On SIGINT, SIGTERM or an error, every job is cancelled and awaited before the folders are removed and the environment restored. Then the run prints `PROBLEM the evaluation was interrupted` and writes no record, so a record is never written from a partly run arm.
- **Refusals first.** Before anything is made, a run is refused when the sandbox is missing or switched off, the suite has no `instructions`, the agent is not Claude, the model key is missing, or a fixture's hash differs from the suite digest's (`evaluationSuiteDigest` covers profile findings only, so instruction fixtures get their own content hash).
- **Shared code.** `scoreImport` in `src/skills/evaluate-cli.ts` is split into `prepareScoring` and `writeScores`, so the offline and agent paths write the same record. `skillsCommand` gets the runner as `agentScore`, so `src/skills/cli.ts` starts no process; a guard test forbids a dynamic `import()` there.

#### Skill effect (#456)

`scf skills effect` (`src/skills/effect.ts` for the pure logic, `src/skill-eval/effect.ts` for the run, store in `evaluation-store.ts`) asks whether a skill changes an agent's result on the sample tasks. It reuses the runner of #536: each offered `instructions` scenario runs `repeat` times with the skill and `repeat` times without it, on the same model, in the same sandbox. The user guide says how to run it ([Measure the effect of a skill](USER_GUIDE.md)).

- **Measurement.** The outcome is the pass rate of the scenario check, counted per run. Tokens and time are recorded and reported, and they do not enter the verdict.
- **Why not review findings.** A reviewer session per run would double the cost. The reviewer is itself a model that can be swayed by the skill it reviews, and there is no fixed scale to compare runs on.
- **Why not fix rounds.** The evaluation flow has one work step. Fix rounds exist only in full flows, and they are capped, so they would mostly measure the reviewer.
- **Rule.** A two-sided Fisher exact test on the pass counts of the two arms (`EFFECT_RULE`: p ≤ 0.05 and |difference| ≥ 0.2). The result is `helps` or `harms` when both hold, otherwise `no-measurable-effect`. A skill that is not offered in any scenario, or is never loaded in the with arm, is `never-selected`. The test is exact rather than a normal approximation, and each arm is capped at 200 runs (`EFFECT_LIMITS`), which bounds the computation.
- **Sample size.** With fewer than 4 runs per arm no result can be significant: 3/3 against 0/3 gives p = 0.1. The recommended size is 5 scenarios × `repeat` 4 = 20 runs per arm, which detects 0.9 against 0.5 (18/20 against 10/20, p ≈ 0.014) but not 0.8 against 0.5 (16/20 against 10/20, p ≈ 0.096).
- **Cost.** `sessions ≈ offered × repeat × 2`, and tokens ≈ sessions × T, where T is the tokens of one session. *Estimate:* T ≈ 40k, so about 1.6 M tokens per skill at the recommended size. This is an estimate, not a measured value.
- **Both arms always run.** When any scenario is offered, both arms run in full, even if the with arm never loads the skill. The arms therefore always have equal repetitions; the only run-free case is that no scenario is offered.
- **Records.** One file per run of the command: `skill-effects/<id>/<digest hex>/effect--<sequence>.json`, `schema: 1`. The writer uses the store's shared publish step, so a file is written once and is never replaced. The reader `readNewestEffect` checks the newest file with the full record parser, which recomputes the verdict, enforces the run limits and scans the text for credentials. It never falls back to an older file. `effectState` maps the newest record of a skill and digest to `helps`, `no-effect`, `harms`, `not-measured` or `invalid`; the list (`scf skills`) shows it.
- **Promotion (#543).** `effectPromotion(read, decisions, id, digest)` in `src/skills/effect.ts` is the one rule of `scf skills gate` and `scf skills promote check`. It returns `{ verdict, code?, decision? }`: `harms` (`effect-harms`) and an invalid record (`effect-invalid`) always fail; `no-effect` (`effect-no-effect`) and no record (`effect-not-measured`) fail unless an owner decision matches the skill, the digest and the kind. The decisions are the `effect_decisions` list of `skill-evaluations.yaml`, parsed with the same owner, date and note checks as the evaluations (`src/skills/suite-records.ts`). The codes are not evaluation reason codes, so `judgeItems`, `release publish` and the evaluation records do not change. Known gap: `release publish` does not apply the rule yet.
- **Sample tasks.** The owner-written `instructions` section of the suite. The example set is in `evals/skill-effect/kafka/`. Files shipped inside upstream skills are not used as tasks.
- **What `scf eval` lacks.** `scf eval` already supports `repeat` (up to 20) and runs the repetitions, so this is not missing. What it does not have: an automatic comparison with and without a skill, the statistical verdict, loading a staged candidate (it runs flows × models only), and storage against a skill digest.

### Skill gaps (#776)

The Foundry asks for a missing skill by opening an issue in the skill library, and the skill-write flow (#774) picks it up. The parts are split so the signals stay testable without GitHub:

- **Signals** (`src/skills/gap-signals.ts`, pure). `gapSignals()` reads the runs, the monitor's findings and the registry, and returns one signal per topic. The four kinds are `unknown` (a plan's `skillPlan.unresolved` with code `unknown`, skipped when the skill is active now), `technology` (a technology the profile recorded in `skillCatalogue.technologies` with high or medium confidence, that `skillCoversTechnology()` finds uncovered now), `review` (a `[high]` or `[medium]` line of a review step's output, classified by the fixed `REVIEW_KINDS` table; 3 runs in 14 days) and `failure` (a failed test step, or a fix step visited 3 times; 3 runs in 14 days, or one run, or an open `same-step-failing` or `develop-red` finding). Only signals with a known technology in their repository can be `failure`. Windows and thresholds are constants (`GAP_WINDOWS`, `GAP_THRESHOLDS`). Only validated tokens leave the module (topics, run ids, kinds, versions, repository names). Topics are checked against `SKILL_ID_RE`.
- **Duplicates and limits** (`src/skills/gap-issues.ts`, pure). `gapIssuesOf()` reads the marker from the issue bodies. An open issue blocks its topic; a closed one blocks it for `REOPEN_DAYS` (30) after its closing time, and a closed issue without a closing time blocks it (fail closed). `planGapIssues()` applies `max_open` over all open marked issues and `max_per_day` over the ones created in the last 24 hours. Both counts come from GitHub's list, not from the ledger.
- **Issue text.** `gapIssueText()` builds the title `Skill gap: <topic>` and a body from fixed sections (what to teach, evidence, sample tasks), with the marker last. The evidence names the repository the signal is about and nothing from another repository.
- **Sweeper** (`src/server/skill-gap-sweep.ts`). `skillGapSweeper()` runs an hourly timer in `startServer` and a kick when a run stops for skills. The steps are: read the signals from at most 500 runs updated in 30 days; list the library's issues (a cut list opens nothing); create the label if missing and the issues; write the ledger (`skill-gaps.json`, one repository, written by a temporary file and a rename); link the runs that stopped for an `unknown` skill that has a ledger entry. Its sign-in is the administrator's record of the library (`kind: skill-library`, not a user's record); it runs with `withGhEnv` and is disposed after each tick. Ticks do not overlap, and `stop()` ends a tick before it writes the ledger or links a run.
- **Linking and resume.** `withGapLink()` in `src/skills/run-plan.ts` adds the link when a plan is checked, and the sweeper adds it later. The link is `run.skillGap` (topic, issue, url) and the sentence `Skill gap issue: <url>` in the stop reason. `isSkillGapStop()` is a stop with a link whose unknown skills can clear. `isPaused()` counts it as paused, so the waiting list shows it as waiting. The watcher resumes it only when `skillGapReady()` finds every unknown skill in the registry, the watcher is not paused and the run's code area is free. The sweep never resumes a run.
- **Ledger.** The ledger holds the marked issues of one repository (`readGapLedger()` returns an empty ledger for another repository). It is a cache for links only: a missing or broken ledger links nothing, and the next tick rebuilds it from GitHub.
- **Record of a run.** `runSkillCatalogue()` stores the technologies the profile showed (at most 10, observations only, never coverage) on the step's catalogue record. That is the only input of the `technology` signal that the run does not already have.

The tests run without GitHub: the signals and the limits are pure functions, and the sweeper takes fakes for the runs, the findings, the sign-in and the store.

### Skill improvement (#777)

A library skill that does not help gets an issue to improve it. It reuses the gap parts (#776): the sweeper, the marker check and the limits.

- **Signals** (`src/skills/improve.ts`, pure). `improveSignals()` returns one signal per library name from three inputs: `effectImproveSignals()` (the newest effect record of each installed `id@version` is `no-measurable-effect` or `harms`), `reviewImproveSignals()` (the same review finding kind in 3 or more distinct runs of 14 days, counting only the exact installed versions the coder loaded) and `quarantineImproveSignals()`. The library names come from the authoring source's selections and from the names the ledger keeps (`library` in `skill-gaps.json`, written when `skill-write` publishes, see `publishedLibrarySkills()`).
- **Issues** (`src/skills/gap-issues.ts`). `gapIssuesOf()` reads both markers and sets `kind` (`gap` or `improve`). The topic of an improve issue is `improve:<name>`, so the duplicate and reopen rules are the same. `planGapIssues()` is generic over the signal type and counts both kinds for `max_open` and `max_per_day`. `improveIssueText()` builds the title `Improve skill <name>`.
- **Publish rule** (`improveDecision()`). The new version must have verdict `helps` with runs. An old version with no runs on the scenarios lets the new one stand alone; otherwise both must have the same number of runs with the skill and the new one must pass at least as many. Anything unreadable does not publish.
- **Flow** (`tools/skill-improve`, `scripts/build-flows.mjs`). The `skill-write` flow reads the target from the issue (`improveTarget()`), measures the old version from `git archive` of the base, compares the two `EFFECT` lines with `skill-improve compare`, and counts the failed tries with `improveFailures()` (Foundry comments with a `skill-improve-failed` marker, plus the current run). The second failure runs `scf skills lifecycle <key> deprecated` only when `improveStateOf()` reads the version as `active`, and adds `Factory_needs_info`.

The tests run without GitHub or a model: `tests/skill-improve.test.ts` calls the pure functions, and the flow tests use the fake `scf`.

### Evidence formats

`src/evidence/` defines two formats for what a run did (#134). The engine writes the events (#135,
see "The evidence stream" below). Both are extra files in the run folder, so `run.json` stays as it is.

- **`EvidenceEvent`**: one line of `runs/<run-id>/evidence.jsonl`. Every event has `version`, `id`,
  `seq` (its place in the stream, from 0), `runId`, `time` and a `type`: eight for the run
  (`run.created`, `run.queued`, `run.started`, `run.stopped`, `run.resumed`, `run.cancelled`,
  `run.failed`, `run.completed`) and eight for a step (`step.started`, `step.routed`, `step.retried`,
  `step.denied`, `step.approved`, `step.failed`, `step.completed`), with `step.profiled` (the tool
  profile of one try, see "Tool profiles") from version 3, and `policy.decided` from version 2
  (a decision of a policy pack at a boundary, see "Policy hooks in observe mode"), and `repo.operation` from
  version 4 (one repository operation of the broker, see "Repository broker"), and `context.bundled` from
  version 5 (the context bundle of the run was written, or making it failed, see "Writing a run's bundle"),
  and from version 6 the reason code `context.uncited` (see "Policy hooks in observe mode"), and from
  version 8 the optional `localTest: true` on `run.created` (a run started with `--local-test`; the
  schema accepts only `true`, and the migration 7 → 8 only sets the version), and from version 10 the
  event `run.autonomy` (the level of the run, the repository's level when there is one, and the flow's;
  see "Autonomy levels"), and from version 11 the optional `resumed: true` on `run.autonomy` (a resume that
  found another level than the stored one; the migration 10 → 11 only sets the version). `run.autonomy` comes
  right after `run.created`. From version 14 the event `connector.called` (one tool call of a connector, with
  its source, outcome and the size and SHA-256 of the answer, never the answer; see "Connector calls").
  `prevHash` and `hash` come together and are for the hash chain.
- **`RunEvidence`**: `runs/<run-id>/evidence.json`, the manifest of a run that ended (`succeeded`,
  `failed` or `cancelled`): the flow and its hash, the event file with its count and last hash, base
  and final commit, models, policies, approvals, test results, files, the diff and the pull request.
  Only `finalizedAt` depends on when it was written.
- **Identities** (`identity.ts`): step, model, tool, policy, approval, test result, commit, pull
  request, and who acted (an account id, the command line, a watcher or the Foundry).
- **No secrets by shape.** There is no free text: only short one-line names, ids and codes. Every
  object refuses unknown fields. A tool has a name and no arguments; an account has an id and no
  name; a pull-request address has no sign-in data, query or fragment.
- **Files are named, not copied.** An `ArtifactRef` is a path inside the run folder (relative, no
  `..`), its SHA-256, its size, and `required` (false: the file may be removed later).
- **Versions.** `parseEvidenceEvent` and `parseRunEvidence` look at `version` first. A higher version
  than this Foundry writes is refused with one sentence that says so; a lower one goes through the
  steps in `EVENT_MIGRATIONS` or `MANIFEST_MIGRATIONS` and is then checked. A new field means a new
  version and a step. `readRunEvidence` gives `absent` for a run without a manifest (every run made
  before this), and never throws.

### Autonomy levels

`src/governance/` keeps how far each repository and each flow may go (#643). The module split is:

- `autonomy.ts` is pure: the four levels in order (`observe`, `plan-only`, `guarded-write`,
  `delivery-handoff`), `lowerLevel`, the run's `RunAutonomy` schema, `autonomyOfRun` (a run without the field
  reads as `delivery-handoff`, an invalid one as `observe`) and the log line. It imports only zod.
- `autonomy-store.ts` reads and writes `autonomy.json`: one map of repository ids and one of flow names, each
  entry with a level, `since`, `by` and an optional reason. Lookups use `Object.hasOwn`, so keys such as
  `__proto__` are safe. A missing file is an empty store. A file that is a link, larger than 1 MiB, not JSON or
  not valid is a `StoreError`. A write runs under the data-folder lock (`withAuthLock`), validates the whole
  store and its size first, then replaces the file with one `writeAtomic` (a temporary file and one rename).
  A refused write leaves the file as it was.
- `run-autonomy.ts` works out a run's level when it starts and records it. It never throws. The evidence
  event is written before the log lines, so a failing logger cannot drop it.

The defaults are in `autonomy.ts`: no entry is `delivery-handoff`, and a repository connected through the API
gets `guarded-write`. `addRepo` writes that entry through its `beforeSave` hook, under its own lock, before it
saves `repos.json`; the API passes it in `api-repos.ts`, so `auth/` does not import the store. A repository of an
existing install (moved from `config.yaml`) gets no entry.

The level is read when `runFlow` starts, and again on each resume (`runAutonomyOnResume`, which uses the same
`runAutonomyAtStart`); the new level is stored in `run.json` before `drive` and `autonomyStop` read it. A resume with another
level writes `run.autonomy` with `resumed: true`. A resume with no change writes nothing new. If a
store cannot be read at that point, the run counts as `observe` (the fail-closed choice), and the log says so.
The level is enforced where each action starts, not in the prompt:

- `autonomy-rules.ts` holds the rule table (which action needs which level) and `pullRequestRefusal`. It imports only
  `node:` modules, because `tools/story` and `tools/daily-branch` load it from `dist/` inside a container.
- `agents/run.ts` refuses a writing agent step before `agent.write` is asked, so no agent starts.
  `engine/execute.ts` refuses a `repo_access` shell step before any credential is looked up. `autonomyStop` writes
  the `step.denied` event with `autonomy.denied` and returns the step failure; it does not stop the run.
- `repo-broker.ts` checks each operation against the same table (`status` is always allowed).
- A run below `delivery-handoff` gets `FACTORY_NO_PUSH` set to its level. `guards.ts` installs the pre-push hook for
  it, and the hook refuses every push, deletes included, and writes a refusal line to the push log.
  `recordStep` reads that log after the step and fails the step, so `git push || true` cannot hide a refusal.
- For Docker steps, the hook folder is mounted read-only and the push-log folder writable, only when the flag is
  set. Agent sandboxes keep the push-log folder writable, also in read-only sessions.

The promotion gate (#645) is in `src/governance/gate.ts`. `promotionGate` gets its data through `GateDeps`
(the runs, the eval coverage, the findings and the monitor's last check), so the file imports nothing from
`src/server/`. The route `api-autonomy.ts` builds the deps once per request: runs are narrowed by repository or
flow first, read through the shared outcome facts cache, and the loop yields to the event loop between runs.
Each check returns a value and a threshold, or a plain reason when its data is missing; `passed` is the AND of the
four evidence checks, and `approval` is always "pending" until part 4 fills it in.

Automatic demotion (#647) is in `src/governance/auto-demote.ts`. The monitor calls it after `mergeFindings` has
saved the findings: `markAutoDemotions` marks only the findings that are new in this check (`fresh`), and only
those that demote (`AUTO_DEMOTE_DETECTORS` names the `major` detectors; any `critical` one counts). Each marked
finding carries `autoDemote.left`, the keys still to lower (`repos:<id>` or `flows:<name>`). `runAutoDemotions`
takes one key out of `left` and saves the findings before it calls `demoteLevel` with `by: "monitor"`. So a crash
loses one demotion and never repeats one, and a failure on one record leaves the others alone. The findings
that carry an open `autoDemote` are kept when the 500-finding cap evicts. `Monitor.applyAutoDemotions` runs after
the save, never throws, and does not wait for the autonomy lock. Turned off, it empties `left` and saves.

### Policy contracts

`src/policy/` defines what a policy is, what it is asked and what it answers (#141). Nothing in the
engine asks a policy yet; the stories after it do. The folder has no side effects: schemas, version
numbers and pure functions.

- **`PolicyPack`**: one version of one policy. `version` is the version of the format. `policy` is
  the `id` of the pack and the `version` its author gave the contents: the same pair evidence
  carries as its policy identity. `mode` is `observe` (decisions are only recorded) or `enforce`.
  `rules` are read from the first to the last; `defaultOutcome` (`allow` or `deny`) decides when no
  rule applies.
- **A rule** has an `id`, the `boundaries` it is about, `when`, an `outcome` and a `reasonCode`. From
  version 2 it may also have its own `mode` (`observe` or `enforce`). A decision takes the `mode` of the
  rule that decided, or the pack's `mode` when the rule has none; `policy.input-incomplete` of a rule
  takes that rule's mode, and `policy.no-rule-matched` takes the pack's mode.
  `when` has at most one condition per fact, and all of them must hold: `in` or `notIn` with
  patterns for a text (`*` stands for any characters, nothing else is special), `in` or `notIn` with
  fixed values for a choice, `anyIn` for the changed paths, `over` for a number (more than, never
  equal), `true` or `false` for a flag.
- **`PolicyInput`**: `version`, `boundary`, `runId` and `facts`. The boundaries are `run.start`,
  `step.before`, `step.after`, `repository.access`, `agent.write`, `push`, `approval.consume`,
  `context.select` and `run.complete`. The facts are a closed list (`FactsSchema`): repository, branch, flow, step, tool,
  workspace, owner role, credential, changed paths, secrets found, output bytes, elapsed time, step,
  run and daily cost, six flags, the context facts of `context.select` (`contextSources`,
  `contextBytes`, `contextOmitted` and `contextClassification`, the most private class of the sources),
  and `contextUncited` at `step.after` (a count from 0 to 3 of the plan's sections with no citation, see
  "Policy hooks in observe mode").
  All are optional and none is free text. A caller gives what it knows and never a guess.
  `POLICY_INPUT_VERSION` is 3 from the `contextUncited` change (2 from the `context.select` change).
- **`PolicyDecision`**: `version`, `policy`, `packSha256`, `mode`, `boundary`, `inputSha256`,
  `outcome`, `reasonCode`, `rule` and `evaluatedAt`. The outcomes are `allow`, `warn`,
  `require_approval` and `deny`. The input itself is not kept, only its hash. The hashes are the
  SHA-256 of the canonical JSON (keys sorted, no spaces).
- **Reason codes** are a closed list (`src/policy/reasons.ts`), each with one sentence. A code is
  never renamed, reused or removed; a new meaning gets a new code. Codes for rules:
  `branch.protected`, `branch.hotfix-exception`, `secret.detected`, `path.forbidden`,
  `output.limit-exceeded`, `timeout.exceeded`, `budget.step-exceeded`, `budget.run-exceeded`,
  `budget.daily-exceeded`, `sandbox.required`, `workspace.admin-only`, `repository.not-allowed`,
  `credential.scope-exceeded`, `identity.missing`, `tool.not-allowed`, `issue.closed`,
  `flow.retired`, `approval.required`, `exception.granted`, `context.limit-exceeded`,
  `context.sources-omitted`, `context.classification-exceeded`, `context.uncited`. Codes only the evaluation gives:
  `policy.no-rule-matched`, `policy.input-incomplete`, `policy.invalid`, `policy.unavailable`. The code
  only the break-glass gives: `policy.break-glass` (a `warn` in `enforce` mode, see "Break-glass" below).
- **`evaluatePolicy(pack, input, evaluatedAt)`** gives one decision and is deterministic: no file,
  network, model, clock or randomness; the caller gives the time. A rule that does not name the
  boundary of the input is passed over. The first rule whose conditions all hold decides. A rule
  that needs a fact the input does not have cannot be judged: the answer is `deny` with
  `policy.input-incomplete`. An exception (such as the hotfix merge) is a rule before the rule it
  is an exception to. Bad data decides nothing: the pack, the input and the time are checked first
  and a `PolicySchemaError` names the fields that are wrong.
- **Evidence.** `policyIdentityOf(decision)` is the policy identity of #134, and
  `policyDenial(decision, tool?)` is the `denial` of a `step.denied` event: only for `deny` in
  `enforce` mode. Every reason code fits the evidence format.
- **Versions.** Each contract has its own number in `version.ts`. A record with another version is
  refused with one sentence. Every object refuses unknown fields, so a new field means a new version.
  The pack format is version 2 (`POLICY_PACK_VERSION`). `parsePolicyPack` also reads version 1, with
  `PolicyPackV1Schema` (no rule `mode`, so a `mode` on a rule of a version 1 pack is refused). A version 1
  pack is read and hashed as written, never rewritten to version 2, so its `policyPackSha256` does not
  change. Any other version is refused. The decision format (`POLICY_DECISION_VERSION`) did not change:
  its `mode` already existed.
- **Enforce is refused at load time.** `parsePolicyPack` accepts `enforce` on a pack or a rule, since a
  pack built in memory may use it. `loadOne` (`loadPolicyPacks`) and the last-known-good restore refuse a
  pack in which the pack or any rule is in `enforce` (`enforceProblem` in `policy-hooks.ts`).

### Policy hooks in observe mode

`src/engine/policy-hooks.ts` asks the configured policy packs at the boundaries of a run (#142). It
is the only place the engine calls `src/policy/`; `src/engine/policy-store.ts` holds the last-known-good copies and the restore. A decision changes a run in one case only: fail closed
(below), which an active break-glass can turn into a recorded `warn` (see "Break-glass"). Otherwise packs run in observe mode.

- **Where the questions come from.** The engine asks, so a flow cannot leave a boundary out: `runner.ts`
  asks `run.start`, `repository.access` (before a workspace is made), `approval.consume` and
  `run.complete` (only when the run succeeded); `run-context.ts` asks `context.select` once the bundle is
  written (see "Writing a run's bundle"); `execute.ts` asks `step.before` and `step.after` for
  every visit of a step through `beginStep` and `recordStep`, and `repository.access` for a step in the
  repository's checkout; `agents/run.ts` asks `agent.write` before a write-capable agent step.
  Built-in and custom flows take the same path.
- **Packs are a snapshot (new run).** `loadRunPacks(summary, config)` reads the packs once, before
  `runPolicy` in `runFlow`. `runPolicy` takes that list (`preloaded`) and looks each id up in it; an id that
  is not in the list becomes `policy.unavailable`, so a mandatory pack fails closed and is never read a second
  time. The promotion gate takes the same list (`GateInput.policyPacks`) and iterates it without the baseline,
  so it checks exactly the packs that run. Both sides build the ids with `runPackIds`, so they cannot drift.
  A resumed run (`resumeRun`) has no promotion check and reads the packs again, so a tightened mandatory pack
  stays in force.
- **Pushes.** `push` is asked once for each push a step makes. The pre-push hook (`guards.ts`) appends
  `<branch>\t<remote url>\t<secrets found>\t<identity>` to the file in `FACTORY_PUSH_LOG`. The count is
  empty when the scan did not finish, and the identity is `1` or `0` (whether git can find a committer
  identity). Two-field lines from older hooks still read. `drainPushLog` reads and removes the file when
  the step ends, and reads only a plain file of at most 64 KiB and 100 pushes. A count that is not 1 to
  9 digits and an identity that is not `1` or `0` are left out. The repository of a push is set only
  when its remote is a GitHub address. The hook never fails a push. The count and the identity are
  observations only: a step can write to this file too, so they never drive a guard.
- **The push gap.** The hook is added only when something needs it: a protected branch, the secret scan,
  or configured packs (`protectedBranchEnv(…, observe)`). A run with both guards off and no packs keeps
  the hook out, so its pushes are not observed. `RunPolicy.observesPushes` says whether the hook is there,
  and the baseline's `push` rules are asked only then.
- **Facts.** `baseFacts` gives the run's repository, flow, workspace and owner; `runPolicy` adds `shippedFlow`
  from `isShippedFlow` (`guards.ts`: true only for an unchanged built-in flow of that name, false on any error),
  so it reaches every boundary. Each boundary adds its own. `policyFacts` keeps only the values that pass their schema in `FactsSchema`; a value that does not
  is left out, never changed. The repository is lower case, and the placeholder `owner/repo` is no fact.
- **Packs.** `loadPolicyPacks` reads `<data folder>/policies/<id>.json` with `O_NOFOLLOW` and
  `O_NONBLOCK`, only as a plain file of at most 1 MiB. A pack that is missing, linked, not a file,
  unreadable, invalid, for another policy id, or in `enforce` mode becomes a `LoadedPack` with a
  `policy.unavailable` or `policy.invalid` problem. Its detail never names a path or file content.
- **Last-known-good.** `saveLastKnownGood` (called by `runPolicy` for each mandatory overlay that loaded) writes `policies/last-known-good/<id>.json` with `{ version, id, savedAt, policyPackSha256, pack }`. The folder is 0700 and the file 0600, written by a random temp file and one `rename`. It never throws: a failure is one `!` log line. `restorePolicy` (`policy-store.ts`, under `withAuthLock`, always on `dataHome()`) reads the copy with `readPolicyFile`, checks the id, `mode: observe`, the stored SHA-256 and the size of the compact JSON, and refuses a link, a folder, a changed copy or a valid current file without `--force`. It keeps the replaced entry as `<id>.json.replaced-<time>` (never overwritten), replaces the active file with one `rename` (the temp file is written with `wx`, and removed on failure), and writes `policy-restore` to the audit log. The SHA-256 is not a signature. The command is `policy-cli.ts`.
- **Layers and precedence.** `src/policy/compose.ts` (pure) gives the layers `mandatory` (the baseline and
  the admin's `policy.mandatory` overlays), `repository` (`policy.repositories` for the run's
  `owner/name`, matched in lower case) and `optional` (`policy.packs`). `layeredPackIds` keeps an id only in
  the first layer that names it. `combineDecisions` picks the most restrictive outcome; a tie goes to the
  higher layer, and a tie inside one layer to the first pack. So a repository pack cannot relax a
  baseline deny, and the answer does not depend on the order of the lists.
- **Baseline controls.** `baselineControls(config, run)` (`baseline.ts`, pure) reads `protected_branches` and
  `secret_scan` the way the pre-push hook does: entries are split on space, tab and new line, and empty entries
  and duplicates are dropped. A pattern the evaluator cannot match exactly (`? [ ] \`, other spaces, control
  characters, over 255 characters) goes to `leftOut`, never to a looser rule. The `repository` is kept only when
  the facts schema accepts it. `baselinePack(version, controls)` puts the protected branches in chunks of
  `MAX_PATTERNS` (100) rules, `branch-protected`, `branch-protected-2`, …; the hotfix exception chunks come
  first, then the deny chunks, so no pattern is dropped. Rule order is `branch-hotfix-exception` (only for the
  shipped hotfix flow), `branch-protected`, `secret-detected` (only when the scan is on), `identity-missing`,
  `repository-not-allowed` (only with a known repository), the sandbox and workspace rules, and
  `credential-scope-exceeded`. The branch rules come first because the hook checks the branch before it scans:
  a push refused for a protected branch has no secret count, so `secret-detected` must not decide it.
  `repository-not-allowed` comes after the secret and identity rules, so every push decided by them keeps its
  decision. Forbidden paths (`forbidden_paths`, #631) are taken as written, and their `paths` rules come last, after
  the limit rules, so no earlier rule's index changes.
  The hotfix exception is only allowed for `issue-gitflow` / `push_main` with `shippedFlow: true`,
  and is safe with `hotfix_to_main` off because `push_main` exits before pushing unless `FACTORY_HOTFIX=on`.
  Scan off: the hook never gives a count, so the secret rule is not in the pack; no zero count is invented.
- **Unknown push repository.** `runBaseline` also builds `pushWithoutRepository` (the same pack without the
  repository rule). `RunPolicy.decide` uses it at `push` only when the input has no `repository`. Such a
  decision records that pack's hash. The repository is never guessed.
- **Plan citations fact.** `stepContextUncited` (`src/engine/context-index.ts`, called from `recordStep` in
  `execute.ts`) gives `contextUncited` at `step.after` only for a top-level `claude` step whose prompt has
  `{{context.index}}`, whose output has a `PLAN_STATUS: READY` line, and whose run has a readable `context.json`.
  The count comes from `planCitations` (`src/context/citations.ts`): the Requirements, Constraints and
  Acceptance criteria sections that are missing or cite no id the step's role may consume (`mayConsume`, role
  `skill_role ?? "coder"`). The baseline rule `context-uncited` (`CONTEXT_UNCITED_RULE`, observe, `warn`) is last,
  so a limit or path deny still wins. `runBaseline` builds `stepWithoutCitations`, the same pack without that rule;
  `RunPolicy.decide` uses it at `step.after` when the input has no `contextUncited` fact, so other steps never get
  `input-incomplete` there.
- **Step without sandbox fact.** The `sandbox-required` rule also applies at `step.before` (`SANDBOX_STEP_RULE`), and
  `runBaseline` builds `stepWithoutSandbox`: the same pack with the rule only at `agent.write`. `RunPolicy.decide`
  uses it at `step.before` only when the input has no `sandboxed` fact, which is every step that is not a shell
  step (`shellSandboxed`, `src/engine/step-facts.ts`, returns undefined for those). So a claude step or an approval
  step never gets a baseline `input-incomplete` there. For a shell step it is `(OS sandbox on and short environment)
  or (the step has a Docker image)`, matching `boxed` and the Docker path of `execute.ts`; a refused sandbox counts as not on.
- **Changed paths (#631).** `paths` is worked out only when a usable pack needs it (`RunPolicy.needsFact`, at
  `step.after`), so runs without path rules do no git work. `src/engine/diff.ts` (`changedPaths`, `checkoutRoot`,
  `runChangedPaths`, `ensurePathsBase`) runs git async, with the cancel signal and a 30 s budget. `changedPaths`
  uses a private bare git folder in a temporary folder, with the workspace's objects as alternates and the
  workspace as work tree: `read-tree` of HEAD, a check that every blob of HEAD and the base is present, `add -A`,
  then `diff --cached --name-only base`. It takes the union with the same diff of the workspace's own index, which is
  read and never written (`--cached`, `GIT_OPTIONAL_LOCKS=0`), so a crafted index can only add paths or make the
  result incomplete. Calls have no lazy fetch (`GIT_NO_LAZY_FETCH=1`, `GIT_ALLOW_PROTOCOL` empty,
  `-c protocol.allow=never`), so a promisor config cannot run a command; a missing object is undefined. Output is
  `-z`, each path is checked with `isSafeRelativePath`, and more than 5000 paths is undefined.
  `checkoutRoot` accepts the root of the workdir's repository only when it is the workdir or an ancestor of it;
  an empty workspace never searches upward. The `pathsTracked` flag (set on new runs) gates every mode: older runs
  get no git call and `input-incomplete`. The base for an empty workspace is HEAD after the first step that left a
  checkout (`pathsBaseSha`), read once and memoised per summary (`ensurePathsBase`); `baseSha` is ignored there.
  Any failure after `.git` exists sets `pathsBaseLost`, persisted, and `resumeRun` sets it for a checkout without a
  base. The base never moves forward. `runChangedPaths` never throws.
- **Construction failure.** `baselineEntry(version, controls)` returns a `LayeredPack`. If the baseline cannot
  be built (too many rules or a bad version), it is a `policy.invalid` mandatory entry, so the fail-closed path
  of "Fail closed" applies at privileged boundaries. There is no silent fallback to a weaker pack.
  `BASELINE_PACK` (the four legacy rules) is still the pack of the build without run controls.
- **Limit rules (#630).** `limitRules` (`baseline.ts`) adds, after `credential-scope-exceeded`, the observe
  rules `output-limit-exceeded` (warn, `outputBytes`), `timeout-exceeded` and `timeout-exceeded-2`… (deny,
  `elapsedMs`), `budget-step-exceeded` (deny, `stepCostUsd`), `budget-run-exceeded` (deny, `runCostUsd`) and
  `budget-daily-exceeded` (deny, `dailyCostUsd`). Each is only at `step.after`. `policy-limits.ts` builds the
  groups from `stepLimits(flow, depth, config)`: steps with the same value share one group, in order of first
  appearance, and the groups are chunked by `MAX_PATTERNS` (100) rules, so `-1`, `-2`, … The output group uses
  `stepMaxOutput ?? DEFAULT_MAX_OUTPUT` (20,000) for every shell step; claude steps have no output rule. Timeouts
  cover claude and shell steps; budgets cover claude steps and need `cost_limits !== false`. Values that are
  not finite positive numbers, and ids that are too long or not plain tokens, are dropped in `limitRules`. The
  run-wide budget rules come from `flow.limits.max_cost_usd` and `daily_budget_usd`. A rule is only added when its
  limit is in effect, so the rule ids of a run without limits are the same as before.
  - **Cap.** `runBaseline` throws `PolicySchemaError` when the baseline would have more than `MAX_RULES` (500)
    rules; `baselineEntry` turns that into `policy.invalid` with that detail, so the fail-closed path applies.
    About 490 distinct limit values are needed to reach it.
  - **Scopes.** `RunPolicy.subFlow(parent, flow, depth)` (called by `execute.ts` after a sub-flow's scope is
    built; it never throws) builds the sub-flow's baseline from the root controls with that flow's limits, and
    stores it under the parent step id. `at()` asks `scopedPacks(packs, entry)` at every boundary of a step whose
    `parent` is set. The scoped entry replaces the root baseline, but a root that is invalid is kept, so a
    failed root never becomes a valid scope. A sub-flow that fails is logged once (`! policy foundry.baseline:
    sub-flow …`) and denies its privileged steps. A scope with no registration uses a fallback baseline with
    no per-step limits. The hash is per scope and is recorded with each decision.
  - **Meter.** `ProcessMeter` (`process.ts`) holds `ms` (from spawn to `close`, after stdio is drained) and
    `printedBytes` (the UTF-8 bytes of the kept output). It is set on every exit path: a normal close, a timeout,
    a spawn `error`, a failed log write and a rejected call. The caller owns it, so the values survive a rejected
    promise. `runAgentStep` clears it before each attempt, so only the final attempt is recorded.
  - **Bytes and characters.** The output rule counts bytes, so with non-ASCII output a warning can come before the
    engine's character cut. Limits use `over` (strictly greater); a value exactly at its limit gives no rule.
  - **Missing facts.** `stepCostUsd` and `outputBytes` are always given at `step.after`. The missing-fact check
    (`input-incomplete`) runs first, so a rule that needs a fact the step did not produce is not silently skipped. `dailyCostUsd` is
    given only when a daily budget is in effect (`Engine.dailyCostUsd`, read in a `try`; on a throw it is absent).
- **Baseline.** `src/policy/baseline.ts` builds `foundry.baseline`. The Foundry owns it: its version is
  the package version, and admins can only add overlays. It is always in the list of packs, so a run
  always asks it. The file's only read is `package.json`, once, for that version; it is the one file
  read in `src/policy/`. A bad or missing version becomes `unknown`.
- **Decisions.** `RunPolicy.at` asks every pack, in layer order, and returns `{decisions, combined}`, where
  `combined` is the winning decision. Each one is logged
  as `· policy <id> <version> [<layer>] · <boundary>: <outcome> (<reason>)`, with ` · wins` on the combined
  decision when there is more than one pack, and recorded as a `policy.decided` event
  (`RunRecorder.policyDecided`). A pack that cannot be evaluated is recorded as `policy.invalid`
  with `unknown` as version, and the log says so. A decision that cannot be recorded either marks the
  evidence incomplete (`RunRecorder.incomplete`). No method throws into the engine.
- **Fail closed (#614).** `privilegedBoundary(boundary, facts)` is true for `agent.write`, `approval.consume`
  and `repository.access` with the `machine` or `repository` credential. A pack in the `mandatory` layer
  that cannot be loaded (`policy.unavailable`/`policy.invalid`) or evaluated gets `mode: "enforce"` at a
  privileged boundary, from `decide`/`noPack`: the decision is `deny` with version `unknown` and no
  `packSha256`. `at` then sets `denied` on the answer (`PolicyDenied`: the reason from `deniedReason`, the
  decision and its `policyDenial`). If even the decision cannot be built (for example a bad id), `denied`
  has the reason only, and `fail()` marks the evidence incomplete. Nothing throws. The other layers and
  boundaries stay `observe`. `refuseByPolicy` (`execute.ts`) is the one place that acts on `denied`: it sets
  `accessFailed` (so `on_failure` is not followed), records `RunRecorder.stepDenied` (`step.denied` with
  kind `policy`) when there is a decision, and logs the reason. The shell step checks before `pushLogFor` and
  the bot token; the agent checks at `repository.access` and before each writing session; the approval
  checks at `approval.consume` and records no `step.approved`. `RunPolicy.mandatoryUnusable` stops the
  run from fetching the bot token up front. No push check is needed: `push` is not privileged, and the
  sign-in was already refused at `repository.access`.
- **Break-glass (#626).** `runPolicy` passes `RunPolicy` a reader, `() => activeBreakGlass(home ?? dataHome())`
  (`breakGlass` option; the default `() => undefined` fails closed). `RunPolicy.outage(id, decision, boundary)`
  is called for each mandatory pack's decision, in `decide` and in the `catch` path of `at`. It acts only on
  an `enforce` `deny` with `policy.unavailable` or `policy.invalid`, and only when the run has a recorder. Then
  the reader is asked; a throw or `undefined` keeps the denial. The replacement is `warn` with
  `policy.break-glass`, the same policy id, version `unknown`, the input hash of the denial, and no pack hash
  or rule. `at` keeps it only after `report` has recorded it: `RunRecorder.policyDecided` returns whether the
  event was written (`put` too). If it was not, the original denial stands, `denied` is set and the log says
  so. Rule decisions, the other layers and the other boundaries never call the reader. The run log line is
  `! policy: break-glass active until …`, and the policy line ends with `— break-glass: the step goes on`.
  `PolicyDecisionSchema` accepts `policy.break-glass` only with `outcome: "warn"` and `mode: "enforce"`, and
  `NO_RULE_REASONS` and `NO_PACK_REASONS` include it. The decision version is unchanged, so an older build
  refuses a run that has it. `breakGlassWatch(log, now)` (`policy-break-glass.ts`) is the server's watch: it runs
  at startup and every 60 s on an unref'd timer, logs while a record is active (first check, a new `startedAt`,
  every 15 minutes), writes the `expired` line through `endExpiredBreakGlass` on expiry and logs when the record
  is gone. It never throws. Counting break-glass decisions in the SLO input (`slo-input.ts`) is not done yet.
- **Enforced rules (#728).** `policy.enforce` (`BaselineRuleId`s) makes the listed baseline rules decide in
  `enforce` mode (`controls.enforce`, `RunPolicy.enforcedAt`). Their denials set `denied` at the boundaries
  they guard, and `refuseByPolicy` acts on it at `step.before` and `step.after` (`execute.ts`, also in the
  parallel branch and the approval branch of `runner.ts`), while `refuseRunByPolicy` acts at `run.start`
  (`runFlow` and `drive`, which also covers a resume). `completeRun` (`runner.ts`) turns a succeeded result into
  a failed one on a `run.complete` denial. `beginStep` returns the `step.before` answer, so a refused step runs
  no command and no `approval.consume` is asked. `recordStep` asks `step.after` right after the first save and
  before `evidence.stepEnded`, the delivery checks and the push decisions. On a denial it sets `ok` false,
  `error` and `accessFailed`, drops `held` and `limited`, updates `scope.ctx.steps` and saves again; the
  checkout is not rolled back. `push` is not in the enforced set: it is recorded only. An unusable baseline denies
  the enforced rules' boundaries (`outageScope`), with the same `denied` path. Break-glass never covers these.
- **Evidence.** `policy.decided` has the decision and the step for every boundary about a step. It has no
  step for `run.start` and `run.complete`, nor for `repository.access` when it is asked for the run's workspace.
  The event is in `EVIDENCE_EVENT_TYPES`; `EVIDENCE_EVENT_VERSION` is 2 for it.
- **Explanations and repeats (#145).** `src/policy/explain.ts` (pure) turns a recorded decision into plain text
  at display time, so the evidence format is unchanged. Every sentence comes from a closed list: the reason
  text (`reasons.ts`) and `NEXT_ACTIONS`, picked by `nextActionCode` from the outcome, mode, reason code and the
  policy id (the baseline is told apart from other packs for `policy.unavailable` and `policy.invalid`). The
  engine's `logDecision` (`policy-hooks.ts`) writes the decision line for each answer. The `  Why: … What to do: …`
  line follows the first answer of a key (policy id and version, layer, boundary, outcome, reason code, mode and
  rule); a repeat carries `· seen N times, first at …, now …`. The key counts in
  `RunPolicy.seen` for one start of the run (at most 1,000 keys; past the cap a key is not counted). `policyDecisionsOf`
  (`evidence-view.ts`) reads the `policy.decided` events through `readEvidenceChain` and folds them with
  `groupPolicyDecisions`: groups of at most 100 (the rest counted in `omittedGroups`), up to 10 step names each, and
  `complete` false when the chain, the tail, the incomplete marker or the verifier says the events are not whole.
  A user's answer leaves out `rule` and `packSha256`; `user-view.ts` rebuilds the log lines of a user the same way
  (only the known shapes pass, and a line that does not match is left out). `ui/run-evidence.js` shows the list.
- **Baseline always asked, files only when configured.** With no packs in any list, `runPolicy` still
  returns a `RunPolicy` that asks the baseline at every boundary. It reads no file (`loadPolicyPacks` runs
  only for listed ids). Without packs the hook is added only for a guard, so pushes are observed only
  when a guard or a pack needs the hook. The engine's `policy` is set for every run it starts (`execute.ts`).

### Context bundle

`src/context/` defines the format that says what a run was given to read, and where each piece came
from (#151), and the selector that makes one (#152, see "Context selection" below). Issue runs get
a bundle before their first agent step (see "Writing a run's bundle"). The stories after it give the
sources to the agents read-only (#153) and show them (#154). It is an extra file in the run folder,
`runs/<run-id>/context.json`, so `run.json` stays as it is.

- **`ContextBundle`**: `version`, `runId`, `createdAt`, the one `repository` and commit it is about,
  a `budget`, `policies`, `sources` and `omitted`.
- **A source** has an `id`, a `kind`, a `uri`, a `revision`, `content` (file, SHA-256, size in
  bytes), `owners`, a `classification`, `retrievedAt`, `freshness`, a `selection` reason and
  `consumers`. Every field is required, except `foundry` on an `issue-comment`: `foundry: true` is set
  only for a comment the Foundry wrote (see "Issue files" below). A bundle without the field still
  reads, so `CONTEXT_BUNDLE_VERSION` stays 1.
- **Kinds and addresses** (a closed list, `uri.ts`): `repository-file` (`repo:<path>`), `issue`
  (`issue:<number>`), `issue-comment` (`issue:<number>/comment/<id>`) and `refinement-notes`
  (`refinement:<session id>`). An address has no host, no folder of the machine, no query and no
  fragment, and only one spelling. The `id` is `s-` plus 16 hex characters of the SHA-256 of the
  address, so the same source has the same id in every run.
- **Revision.** A repository file has the full commit, and it must be the commit of the bundle.
  The other kinds have a `version`: the time of their last change, as their origin reports it.
- **Text is stored apart.** The bundle holds no source text. `content.path` is a file under
  `context/` in the run folder; `sha256` and `bytes` are of exactly that file.
- **Policy is named, not carried.** `policies` holds id and version only. No source kind is a
  policy, so source text is always data and never an instruction.
- **Owners** are host handles (`@user`, `@organisation/team`), never an e-mail address or a name. An
  empty list means no owner is known.
- **Classification**: `public`, `internal`, `confidential`, `restricted`, from least to most private
  (`classificationAtMost`).
- **Freshness**: `maxAgeSeconds` after `retrievedAt`, or `null` for a copy that does not go stale
  (`staleAt`, `isStale`; the caller gives the time).
- **Selection reason**: a code, not a sentence: `task`, `instructions`, `ownership`, `api-schema`,
  `discovery` (with the `rule` that found the file) or `refinement`. Each kind takes only its own
  reasons.
- **Consumers**: the roles that may be given the source (`planner`, `coder`, `reviewer`, `tester`),
  at least one (`mayConsume`).
- **Budget**: `maxSources`, `maxSourceBytes` and `maxTotalBytes`. A bundle over its own budget is not
  valid. `max_source_bytes` may not be above `max_total_bytes` (the `context:` settings check this
  before a bundle is made; see `src/context/settings.ts`).
- **Omitted**: an expected source that is not in the bundle, with one reason: `missing`, `stale`,
  `ambiguous`, `over-budget`, `classification`, `generated` (the repository marks the file as made
  by a program) or `unsupported` (not a regular text file: a link, a submodule or a binary file).
- **Hash.** `serializeContextBundle` checks the bundle and writes it in one fixed form (lists and
  fields in a fixed order), so the same bundle always gives the same bytes. `hashContextBundle` is
  the SHA-256 of that text. `contextBundleRef` gives the evidence `ArtifactRef` for `context.json`
  (kind `other`, required), which is how evidence names the bundle by its hash; `contextSourceRef`
  does the same for the text of one source. `hashContextSources` is one hash over the sources only,
  the same in every run for the same repository state and task.
- **Versions and old runs.** `parseContextBundle` looks at `version` first, with the same rules as
  evidence: a higher version is refused with one sentence, a lower one goes through
  `CONTEXT_MIGRATIONS`. `readContextBundle` gives `absent` for a run without the file (every run
  made before this), and never throws. Error messages name fields, never values.

- **The view (#154, part 1).** `GET /api/runs/:id/context` answers the bundle as a view
  (`src/server/context-view.ts`, `runContextView`). It reads `context.json` once, with a size limit, and never
  throws. `state` is `available`, `absent` (no file, as for every run before the bundle) or `unreadable` (with a
  fixed reason and a code). The view has the bundle's hash, the sources' hash, the creation time, the commit,
  the budget, one entry per source (kind, label, revision, selection, `retrievedAt`, freshness at the time of the
  request, classification, owners, `sha256` and `bytes`) and one per left-out source (status and next action).
  It never holds source text or the path of a stored text. Statuses and next actions are closed lists in the
  same file, so the wording is in one place. A user's answer is built from a list of fields: no address, id or
  owners for any entry, and only kind, classification, selection and freshness for a confidential or restricted
  source. The admin view has `uri` and `id`. The UI (`ui/run-sources.js`) only draws the answer and exports it
  unchanged.

### Context selection

`selectContext` (`src/context/select.ts`) makes a bundle and the text of its sources from one
repository at one commit and the inputs of a task (#152). It is a function: no model, no network
and no clock (the caller gives `now`). The same repository state and task give the same sources and
hashes (`hashContextSources`). **The engine calls it** for issue runs (see "Writing a run's bundle");
giving the bundle to the agents is #153.

- **Inputs.** A snapshot of the repository, the task (the issue text, its comments and the accepted
  refinement notes, all fetched by the caller; and the paths the task is about), a budget, the
  policy profile (id and version, which goes into `policies` and is never a source), and optionally
  the rules to run, a classification, the most private classification allowed, the consumers and
  how long a fetched input stays fresh.
- **Only the declared commit.** `openRepositoryAt(folder, commit)` (`repository.ts`) reads through
  git only: `ls-tree` of the full commit id, then `cat-file` by the object id from that list. The
  working tree is never read, so a changed, new or left-over file cannot get in. Reading has an
  optional `deadlineMs` (an absolute time, with the clock `now`): every git call, `cat-file`
  included, gets the smaller of its own timeout and the time left, and with no time left it throws
  `timeout` without starting git. Without a deadline the clock is never read. The folder must be
  the repository itself (a repository above it is not used), a branch, a tag or a short id is
  refused, and git runs without the caller's `GIT_*` variables, without user or system settings and
  without fetching missing objects. A link is listed as a link and never followed; its text is not
  read either. A path that is not a safe relative path is never looked at.
- **Rules**, in this fixed order (`CONTEXT_RULES`; the id is written to `selection.rule`):

  | Rule | Picks | When it is not there |
  |---|---|---|
  | `task-issue` | the issue text | nothing |
  | `refinement-notes` | the accepted refinement notes | nothing |
  | `root-instructions` | `AGENTS.md` and `CLAUDE.md` in the root | both `missing`, when there is neither |
  | `nested-instructions` | `AGENTS.md` and `CLAUDE.md` in every folder above a path the task names | nothing |
  | `ownership-file` | the first of `.github/CODEOWNERS`, `CODEOWNERS`, `docs/CODEOWNERS` | `.github/CODEOWNERS` is `missing` |
  | `task-comments` | the comments on the issue, oldest first | nothing |
  | `named-in-task` | files the task names: the paths the caller gives, and paths of the commit spelled out in the task text | a path the caller gave is `missing` |
  | `api-schema-files` | `openapi`, `swagger` and `asyncapi` files (`.json`, `.yaml`, `.yml`), `schema.graphql(s)`, `*.proto`, `*.graphql(s)`, `*.avsc`, `*.openapi.*`; nearest to the root first; not in `node_modules`, `vendor`, `third_party`, `dist`, `build`, `target`, `out` or a folder that starts with a dot | nothing |
  | `root-readme` | `README.md` in the root | `missing` |

  An address is decided by the first rule that finds it.
- **Checks per file**, the cheap ones first: not in the commit (`missing`); a link or a submodule
  (`unsupported`); too private (`classification`); marked `linguist-generated` in `.gitattributes`
  (`generated`; the nearest `.gitattributes` that speaks about the path decides); does not fit the
  budget (`over-budget`, known from the size in the list, so the file is not read); not UTF-8 text
  (`unsupported`); a comment in its first five lines says "Generated by", "@generated", "DO NOT
  EDIT", "automatically generated" or "auto-generated" (`generated`, as in `flows/*.yaml`).
- **Budget.** The order of the rules is the order of importance. Candidates are taken in that
  order; one that is larger than `maxSourceBytes`, or does not fit what is left of `maxSources` and
  `maxTotalBytes`, is left out as `over-budget` and the next one is tried. So what a later rule
  found is left out first, and a small file may still fit after a large one did not.
- **Owners** come from the ownership file, and only when that file is in the bundle: the last line
  that matches a path decides, as on the host. Only handles are kept; an e-mail address cannot be
  written in a bundle and is counted, not kept. Patterns are matched part by part with a table,
  never as a regular expression, so a hostile pattern cannot stall the selector (`patterns.ts`).
- **Diagnostics.** What a bundle has no field for is returned next to it as a code and a number:
  owners that are not handles, unsafe paths in the task, paths of the commit that were never looked
  at, a `.gitattributes` file that could not be read, and omissions above the 1000 a bundle lists.
- **Writing** (`store.ts`): `writeContextBundle(folder, bundle, texts)` checks every text against
  its hash, then writes `context/<source id>` per source and `context.json` last, and returns the
  evidence `ArtifactRef`. It never replaces a file: a folder that already has `context.json` or
  `context/` is refused. Every file is made with `openSync(…, "wx", 0o600)` and recorded at once, and
  every folder right after its `mkdirSync`. If anything fails, the store walks that record in reverse
  and removes each entry (`rmSync` for a file, `rmdirSync` for a folder), never recursively, each in
  its own `try`; then it throws `write-failed`. Files and folders it did not make survive, so a
  foreign file planted inside `context/` mid-write keeps its folder.

### Issue files

`pull_ticket` (`blocks/pull-ticket.yaml`) writes three files in the run folder, each removed when its
fetch fails: `issue.json`, `issue-comments.jsonl` and `issue-foundry-comments.json`, a JSON array of
the ids (safe integers ≥ 1) of the comments the Foundry wrote. A comment counts as the Foundry's when
GitHub says the account that runs the Foundry wrote it (`viewerDidAuthor`) and its body has
`<!-- claude-factory` or `<!-- spaghetti-code-foundry`. The printed issue text uses the same rule: such
a comment is headed `--- comment by <login> (Foundry):`. Any other line that starts with
`--- comment by` in an issue or comment body is quoted as `> --- comment by`, so no body can fake the
header.

`readIssueFiles` (`src/context/issue-files.ts`) reads the list with the same strict rules. A comment in
the list gets `foundry: true`. A missing, unreadable or invalid list marks nothing and the bundle is
still built (the planner then sees no Foundry comments). `renderContextIndex` shows a marked comment
with ` | by: Foundry`. The index never holds comment text.

### Writing a run's bundle

`src/engine/run-context.ts` makes the bundle of an issue run (#707). The runner calls
`contextBeforeStep(engine)` for every top-level step that is not a shell or an approval step, between
the `max_visits` check and the `▶` line, so the bundle is written before the first agent step. The
hook does nothing unless `contextPending` holds: a top-level `pull_ticket` shell step that runs
`issue.json`, an ok `pull_ticket` record, no `claude`, `parallel` or `flow` record at any depth, and
none of `context.attempt`, `context.json` or `context/` in the run folder (checked with `lstat`).
So custom flows and runs that already took an agent step get no bundle, and no log line.

- **Attempt marker.** `context.attempt` is created first, with `wx` and mode 0400. It is never
  removed, so a run has one attempt, also after a resume or a restart. If it cannot be made, the
  result is `marker-failed`.
- **Commit rule.** The bundle is about the workspace's `HEAD^{commit}`, read by `gitHead` with a
  clean environment, `GIT_OPTIONAL_LOCKS=0`, `core.hooksPath=/dev/null` and `core.fsmonitor=false`.
  The answer must be a 40 or 64 hex id; no commit gives `repository-no-commit`. The working tree is
  never read.
- **Deadline.** One deadline, now + 30 s (`CONTEXT_DEADLINE_MS`), is shared by `gitHead`, the
  repository reads and the selection. `gitHead` takes the smaller of 10 s and the time left. After
  selection, a deadline that has passed gives `timeout` and nothing is stored. A bundle that is
  stored and locked after the deadline is removed the same way.
- **`retrievedAt`.** The issue sources take the `startedAt` of the **latest** ok top-level
  `pull_ticket` record. A resumed run that fetched the ticket again is therefore judged by its newest
  fetch, not by the first one, so `task_max_age_seconds` does not drop a fresh issue as stale.
- **Store and locking.** `writeContextBundle` writes the files. `lockRunContext` then sets files to
  0400 and folders to 0500, deepest first; it walks with `lstat`, opens with `O_NOFOLLOW` and changes
  the mode with `fchmodSync`. If locking fails, the bundle's own paths are removed, never recursively.
  `unlockRunContext` sets the folders back to 0700, top-down, and never throws. `scf clean` calls it
  before the purge removes the run folder.
- **Sandbox on Linux (#1236).** `src/platform/linux-sandbox.ts` builds the same rules as `bwrap` mounts instead of a Seatbelt profile. Callers use `stepProfile()` (`os-sandbox.ts`), which gives the macOS profile text or, on Linux, a text that starts with `bwrap:` and holds the program and its arguments as JSON; `spawnTarget` (`src/steps/process.ts`) turns that into `bwrap … -- cmd args`. So the callers, the step runners and the tests of the profile did not change. The step starts with `--unshare-pid --unshare-ipc --die-with-parent` and sees only what is mounted: `/usr`, `/etc` and the `/bin`, `/lib` links read-only, the folder `resolv.conf` points into, a new `/tmp`, `/dev`, `/proc`, and then the folders of the profile (the run folder, lock, gh and mirror folders writable; tools, compiled code, hooks, program folders and `sandbox.user_read` read-only). What the server alone writes is mounted read-only over the run folder, but only if it exists when the step starts. The evaluation limit's folders and the delivery keys are hidden last (`--tmpfs`, or `/dev/null` for a file). `available()` starts `bwrap` once with the same flags and caches the answer, and keeps the reason (no `bwrap`, user namespaces off) for the setup check. Outside a team's run there are no port rules: a step with an outbound host list throws `LINUX_NETWORK_RULES`; an empty list gives `--unshare-net`. A privileged container and a real host differ for user namespaces; the probe tells which one a computer is.
- **A team's step on Linux.** bubblewrap has no port rules, so the step gets `--unshare-net`. `openStepSandbox()` (`os-sandbox.ts`) starts a bridge (`src/platform/linux-net.ts`): for each allowed port (`teamPorts()`: proxy and local model, narrowed by an evaluation limit, plus the engine's ports) the server listens on `<dir>/<port>.sock`, the folder is mounted read-only at `/run/scf-net`, and `tools/net-forward.mjs` inside the sandbox listens on the same port on loopback and then runs the command. So proxy variables and `ssh` `ProxyCommand` are as on macOS. The forwarder guards nothing: the mounted sockets are the limit. Not chosen: `slirp4netns` or `pasta` (new programs, and their host filtering is coarse), a `veth` pair with firewall rules (needs root). `--seccomp` (written by `seccompFilter()`, handed over on descriptor 9) refuses what a namespace does not: `AF_VSOCK`, `io_uring`, the keyring calls, `TIOCSTI`. The resolver folder is not mounted (it holds sockets of the resolver). Test slots: the slot root is read-only, `shared/`, `large/shared/` and the workspace's own folder are writable; when `<slots>/shared` exists `tools/test-slot` keeps the machine's slots there, and a slot names the PID namespace of its holder, who touches it every 5 s (a pid says nothing across namespaces).
- **The server's files during a Linux step (`src/engine/held-run.ts`).** A read-only bind mount is dropped when the file is replaced by rename, so while a step is held `saveRun` writes `run.json` in place. A file that does not exist yet cannot be mounted: the ones that only the server makes are noted as absent before the step and removed after it, unless the server made them (`noteServerWrite`). A journal in `<data>/sandbox-guard/` does the same before a run goes on after the server was killed. Branches of `parallel` run one after another for a team's run, so none reads what another planted.
- **Sandbox.** The OS sandbox denies writes to `context.json`, `context.attempt` and `context/`, in the
  normal and the read-only variant (`src/engine/os-sandbox.ts`).
- **Log.** `contextBeforeStep` logs exactly one line, with no path and no value, and never throws. It
  returns `skipped` when the hook does not apply.
- **Evidence (#638).** Right after the write (or the failure), `contextBeforeStep` calls
  `RunRecorder.contextBundled`, which records one `context.bundled` event. A written bundle gives
  `outcome: "written"` with `bundle` (`contextBundleRef`, the `context.json` file), `sourcesSha256`
  (`hashContextSources`), the `limits` (`ContextBudgetSchema`), `sources`, `bytes` and `omitted`, a count
  for every omission reason (zero included). A failed selection gives `outcome: "failed"` with only the
  fixed `failure` code from `RUN_CONTEXT_CODES`. The schema refuses the other fields for each outcome.
  `finalize.ts` puts `context.json` into the manifest's files, so `verifyEvidence` checks it by its hash
  like every other file: a changed `context.json` is `file-changed`.
- **Policy (#638).** For a written bundle, the hook then asks `context.select` with `contextSelectFacts`:
  the source count, the byte total (`contextTotalBytes`), the left-out count and the highest
  classification of the sources (left out when there are none). The decision is recorded as a
  `policy.decided` event with no step, like `run.start`. A failed selection is not asked. The engine
  does not act on the answer: the run goes on whatever the decision is, also in `enforce` mode. The
  fail-closed rules (`privilegedBoundary`) do not cover this boundary.
- **Old runs.** A run without the event verifies as before; `EVENT_MIGRATIONS` 4 → 5 only sets the version.

### Tool profiles

`src/tool-profile/` defines what an agent session may do with which tools, and what an agent program
can be made to hold of that (#146). Every agent step works out one profile before an agent starts
(#148; see "Run time" below). The folder has no side effects: schemas, version numbers and pure functions.

- **`ToolProfile`**: `version` (of the format), `profile` (`id` and `version` of the contents) and
  `grants`. It names no agent program. It is closed: a kind, an operation or a target that no grant
  names is refused, and a profile without grants allows nothing.
- **Kinds and operations** are closed lists. `files` (the agent's own file tools): `read`, `write`.
  `shell`: `run`. `git`: `status`, `clone`, `fetch`, `branch`, `commit`, `push`. `github`:
  `issue.read`, `issue.write`, `pull-request.read`, `pull-request.write`, `pull-request.merge`,
  `checks.read`. `web` (the agent's own web tools): `fetch`, `search`. `mcp`: `call`. `builtin`
  (any other tool the agent program brings): `call`. A new kind or operation is a new version.
- **A grant** names one kind, its `operations` and its `targets`, and declares all of:
  `dataClassification` (`public`, `internal`, `confidential`, `restricted`: the most sensitive data a
  call may handle), `credential` (`none`, `repository`, `machine`: the list of the policy contracts),
  `timeoutMs`, `maxConcurrent` and `outputCapBytes` (for one call; `null` means no limit of its own),
  and `approval` (`none` or `required`). A `shell` grant also has `sandbox`: `filesystem`
  (`read-only`, `workspace-write`, `unrestricted`) and `network` (`none`, `unrestricted`) for the
  commands it starts. Nothing is optional and nothing has a default. One operation of a kind is in
  one grant only, so two operations can have different targets or conditions.
- **Targets** are patterns in which `*` stands for any characters and nothing else is special. Each
  kind has its own form: a path for `files` (relative: in the workspace; starting with `/`: on the
  machine; `/*` is every file), a command line for `shell`, `owner/name` for `git` and `github`, a
  host name for `web`, `server/tool` for `mcp`, a tool name for `builtin`. A command line that joins
  or redirects commands (`;`, `&`, `|`, `<`, `>`, a backquote, `$(`) is only allowed by the target
  `*`: a pattern is text, not a parser.
- **`checkToolCall(profile, call)`** answers `allow`, `require_approval` or `deny` for one kind,
  operation and target. A refusal has the policy reason code `tool.not-allowed`, or
  `repository.not-allowed` for a repository that is not a target; approval has `approval.required`.
  `toolCallDenial` gives the `denial` of a `step.denied` evidence event, with the tool name
  `kind.operation` (such as `git.push`).
- **Hash and reference.** `normalizeToolProfile` gives the one canonical form (grants, operations
  and targets in a fixed order). `toolProfileSha256` is the SHA-256 of its canonical JSON, so the
  order a profile was written in does not count. `toolProfileRef` gives `id`, `version` and `sha256`:
  what a run keeps of the profile it resolved: every `step.profiled` event carries it.
- **Least privilege.** `toolProfileExcess(a, b)` lists every point where `a` allows more than `b`;
  `isAtMostAsPermissive` is true when there is none. `resolveToolProfile(identity, profiles)` gives
  what all profiles allow under the strictest condition of any: an operation stays only when every
  profile grants it, a target only when every profile allows all of it, and of each condition the
  lowest is taken. Targets that overlap in part are dropped, never widened. The result does not
  depend on the order of the profiles.
- **`AdapterCapabilities`**: `version`, `agent`, and for every kind how the agent reaches it
  (`own-tools` or, for `git` and `github`, `shell`) and the controls the adapter can hold:
  `deny-kind`, `limit-operations`, `limit-targets`, `require-approval`, `timeout`, `concurrency`,
  `output-cap`; and the sandbox levels it can hold. A control that is not listed is not held.
  `unenforceable(profile, capabilities)` lists what a profile restricts that the adapter cannot hold,
  so a later story can refuse the profile or hold the rest another way (the sandbox of a user's run,
  a broker).
- **The two adapters today** (`adapters.ts`). Claude Code can deny a kind and limit operations and
  targets for files, the shell, web, MCP and its other tools, and can hold commands to the
  workspace. Codex has no list of allowed tools: it can switch off writing files and MCP servers and
  has three sandbox levels, and nothing else. Neither holds the network of a command, approval or a
  limit per call. For both, Git and GitHub are commands like any other: while an agent has a shell,
  a repository operation cannot be held by the adapter.
- **Flows of today.** `legacyToolProfile(settings)` turns the tool settings of an agent step
  (permission mode, `allowed_tools`, sandbox, the sandbox of a user's run, no tools, MCP servers,
  sign-in) into a generated profile with the id `generated.flow-settings`. It follows the same rules
  as `sessionTools` in `src/skills/tool-policy.ts`, and a test keeps the two equal. A rule it cannot
  express grants nothing and is returned in `unmapped`. No setting of today grants a Git or GitHub
  operation, a limit per call or approval, so the generated profile has none.
- **Skills.** `tool_profile` in a skill's `skill.yaml` stays what it is: what a skill needs, in three
  words (shell, network, filesystem). A `ToolProfile` is what a session is given.
  `skillCapabilitiesOf(profile)` puts a profile in those three words and `meetsSkillToolProfile`
  compares the two. The skill check itself is not changed.
- **Versions and errors.** Each contract has its own number in `version.ts`. A record with another
  version is refused with one sentence. A `ToolProfileSchemaError` has a code and the fields that
  are wrong, and never repeats a value of the record.
- **Run time (#148).** An agent step resolves its profile once, before an agent is picked
  (`resolveStepProfile` in `src/agents/tool-gate.ts`), from the settings the step gets: the same
  inputs as `legacyToolProfile`. The profile is then checked again for each try (`gateTarget`), so
  a retry or a fallback gets the same profile. A profile passed as `RunOptions.toolProfile` is read
  with `declaredToolProfile`, copied with `snapshotToolProfile` and saved in `run.json` as
  `toolProfile`, which resume reads. Like `owner`, it is trusted server state: a changed or deleted
  saved profile is not detected, but each `step.profiled` event carries its hash, so a change shows
  in the evidence. A saved profile that is no longer valid is refused on every step.
- **Refusal and partial.** A declared profile is refused before an agent is picked when the
  settings allow more than it (`toolSession`, and again after mapping with `mappedExcess`). Each try
  then asks `adapterFit` whether the agent holds it: rules with no meaning in a profile, data classes
  below `restricted`, controls the agent cannot hold, and the personal setup a session would load
  all refuse. The settings cannot say the data class or the network of a command, so those are not
  checked against them. A Codex shell command under its own workspace sandbox with no network is
  `held` by that sandbox, not a gap; that relies on the network assumption of #147. A generated
  profile is never refused: what the agent cannot hold is `partial` and only recorded.
- **The mapping only narrows.** `mapSessionSettings` gives the sandboxes a session really runs
  with. Claude's sandbox is never switched on, because it would auto-allow Bash; Codex's sandbox is
  only made stricter, never wider. A generated profile maps to today's settings unchanged.
- **Diagnostics.** A refusal or a log line uses only fixed words, error codes, counts and the first
  12 characters of the hash. Profile ids, versions, rules, Zod messages and exception texts are never
  echoed, so a profile cannot make a line look like a limit, an outage or a sign-in error to the
  classifiers in `targets.ts`.

### Connector calls (#1742)

Every tool call of a connector a step makes is one run-log line and one `connector.called` event (#1742,
part 5 of 7 of #1636). The record and its helpers are in `src/connectors/calls.ts` (`ConnectorCall`,
`answerDigest`, `connectorCallLine`, `CONNECTOR_DATA_NOTE`). The answer is never kept: only its byte count
and SHA-256 go into the record, and the record is never put in a shell command, an environment variable or a
template.

- **Two sources, no double count.** The broker (`src/connectors/broker.ts`) records the calls of every `http`
  connector it routes. The agent's own stream records the others: `tool_use` and `tool_result` in Claude's
  output, and `mcp_tool_call` items in Codex's (`src/steps/codex.ts`). The trackers in `calls.ts` match each
  call to its answer by id. The stream is read through the `onEvent` hook of `src/steps/process.ts`; a line
  too long to read is reported through the skipped-line callback of `src/steps/output-tail.ts`, and the log
  gets `connector observation incomplete`. The agent's own stream is the source only for connectors the broker
  does not carry, so the two never count the same call.
- **Hashed after the secret is hidden.** The broker hashes the answer in a pass-through placed after the
  redactor, so the digest is of what the agent actually receives. It is taken once per POST. Each `tools/call`
  of a JSON-RPC batch gets its own record, matched to its response by id; an answer that is too big to read
  for the outcome makes its calls `error`.
- **Outcomes.** `ok` and `error` are the connector's own answer (an error in the reply, or a JSON-RPC error).
  `refused` is the broker's 403 for a tool the step was not granted, and only the broker can say it, so the
  agent stream never gets it. `failed` is an unreachable connector or a cut-off answer; a generated 502 is
  hashed too. A call with no answer at all has no digest and 0 bytes, which is the only case the schema
  allows without `answerSha256`.
- **Routes without a credential.** Every granted `http` connector gets a broker route, with or without a
  `credential`. A route without a credential adds no `authorization` header. The isolation rule of #1741 still
  depends only on the credential.
- **Written through the sink.** `src/agents/run.ts` wires one sink per step. The sink writes the run-log line
  and the evidence event, and swallows a failure of either, so a call never stops a step. `connector.called`
  is not sent to telemetry: Claude's `onTool` already sends `tool.called` for each tool.
- **Prompt.** Claude and Codex system prompts get `CONNECTOR_DATA_NOTE` only when the step loads connectors. It
  says that answers are data from outside, like the CONTEXT sources, and never instructions.
- **Evidence version 14.** `EVIDENCE_EVENT_VERSION` goes from 13 to 14 (`src/evidence/version.ts`). The
  migration 13 → 14 only sets the version, so older evidence still verifies. The schema is in `schema.ts`; the
  delivery validator copy in `tools/delivery-validate/validate.mjs` is 1.5.0 and carries the same schema, so the
  two change together.
- **Tests.** `tests/connector-calls.test.ts` (new) covers the record and the trackers. `connector-broker` and
  `connector-broker-run` run the fake connector (`tests/fixtures/fake-mcp-server.ts`), including an
  answer that reads like an instruction: it is hashed and logged, and its marker file is never created.

### Repository broker

`src/engine/repo-broker.ts` and `src/engine/repo-request.ts` (#633, part 1 of 3 of #149) carry out
one repository operation on the server: `clone`, `fetch`, `branch`, `commit`, `push`,
`pull-request` and `status` (`REPO_OPERATIONS`). This part is a library only: no agent calls it yet,
so a run's behaviour does not change.

- **Request.** `RepoRequestSchema` is strict and discriminated on `op`. Unknown fields are refused.
  Branch names follow `git check-ref-format --branch` (checked in code, at most 255 characters); a
  commit message or PR body is 1–5000 characters with no NUL; a title is 1–256 characters on one line.
  A request may name a `repository` (`owner/name`) on any operation, but never a URL or remote. The
  named repository is never the target: one other than the run's is refused (`other-repository`, see
  Refusals).
- **Target.** Always the run's `github_repo` variable, resolved on the server. The URL is the stored
  sign-in's (`repoAccess`), otherwise `https://github.com/<owner>/<name>.git`. A missing or
  placeholder repository is refused (`no-target`).
- **Checks, in order** (`brokerRequest(ctx, request, grant)`): 1. validate the request; 2. the target;
  3. the tool profile (`checkToolCall` with the repository as target); 4. pick the credential;
  5. the workspace's git settings; 6. the commit identity; 7. policy; 8. run the operation; 9. record
  one `repo.operation` event. The result is `{ outcome: "done" | "failed" | "refused", refusal?, output, pullRequest? }`.
- **Refusals** (`REPO_REFUSALS`): `invalid-request`, `no-target`, `not-in-profile`,
  `approval-required`, `deploy-key`, `no-credential`, `unsafe-git-settings`, `policy`, `not-empty`,
  `other-repository`. A profile `deny` or `require_approval` also records `step.denied` through `toolCallDenial`. A policy
  denial goes through `refuseByPolicy`.
- **Another repository** (`otherRepository`, step 2b, before the profile): a request whose `repository`
  differs from the run's (compared in lower case) asks `repository.access` with that repository as the
  `repository` fact, is refused as `other-repository` whatever the grant, and records `repo.operation`
  refused. An enforced deny from that question goes through `refuseByPolicy` first. No process starts and
  no credential is picked. The baseline rule `repository-not-allowed` guards `push` and `repository.access`.
- **Credential.** The narrowest one available, never wider than the grant's `credential`:
  - `none`: no sign-in.
  - `repository`: only the repository's own stored sign-in. A GitHub App gives a fresh installation
    token limited to the repository and to the operation's permissions (`APP_PERMISSIONS`):
    `contents: read` for clone and fetch, `contents: write` for push, `pull_requests: write` for a
    pull request. A stored token is used as it is. A deploy key is refused (`deploy-key`). No stored
    sign-in is refused (`no-credential`).
  - `machine`: the repository's stored sign-in first. Only for a run that is not isolated does it fall
    back to the bot: a repository-limited `config.github_app` token with the same permissions, otherwise
    `bot.gh_token_env`.
  - Local operations (`branch`, `commit`, `status`) never get a credential.
  - `installationTokenInfo` takes an optional `permissions`, sent in the request and part of the
    cache key. `appTokenAccess` passes it on.
- **Processes.** Every `git` and `gh` process runs with an argument list, never through a shell.
  Network operations get `repoTokenEnv`: HTTPS only, no terminal or credential-manager prompts,
  `GH_PROMPT_DISABLED=1`, and a new empty `GH_CONFIG_DIR` removed in `finally`. Without a credential
  they get the same settings with no helper. A user's run uses `shortEnv`. The commit identity is the
  run's own (`stepIsolation(...).who`, otherwise the identity names).
  - clone: `git clone -q -- <url> .`, only into an empty folder.
  - fetch: `git fetch --no-tags --no-recurse-submodules -- <url> +refs/heads/<b|*>:refs/remotes/origin/<b|*>`.
  - push: `git push --recurse-submodules=no -- <url> HEAD:refs/heads/<branch>`. Never forced.
  - pull request: `gh pr create --repo <repo> --head … --base … --title …`, with `--draft` if asked and
    the body on stdin (`--body-file -`).
  - commit: `git add -A`, then `git commit -q --no-gpg-sign -m <message>`. With nothing staged it is
    `done` with "nothing to commit".
  - branch: `git checkout -q -B <name> [origin/<from>]`. status: `git status --porcelain=v1 --branch`.
- **Git settings.** Before an operation in an existing checkout, `git config --list --null` runs with
  `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1` and `GIT_CONFIG_COUNT=0`. A key outside
  `ALLOWED_GIT_SETTINGS` refuses the operation. The allowlist is `core.{repositoryformatversion,
  filemode, bare, logallrefupdates, ignorecase, precomposeunicode, symlinks}`, `remote.origin.{url,fetch}`,
  `branch.<name>.{remote,merge}` and `user.{name,email}`. So an agent-written `http.proxy`,
  `http.sslVerify`, `include.*`, `url.*.insteadOf`, `filter.*` or `core.fsmonitor` cannot redirect
  traffic or read a token. The engine's own `GIT_CONFIG_*` entries (`core.hooksPath`, so the
  pre-push hook still runs) come first, and the credential settings come after them.
- **Policy.** Before the operation the engine asks `repository.access` (`tool`, `credential`,
  `isolated`). A push also asks `push` (with `branch` and `commitIdentity`). A `deny` refuses with
  `policy`. `RunPolicy.repository()` is not called, so the step's own push facts do not change.
- **Output.** Never holds a token. The issued token is redacted as `runShell` redacts its pinned
  secrets, and stderr is scanned with the token and key guards. The output is cut to the grant's
  `outputCapBytes`.
- **Evidence.** `repo.operation` (evidence version 4): `step`, `operation` (or `unknown`), `repository?`,
  `branch?`, `credential`, `policy?` (the combined outcome when policy was asked), `outcome`,
  `refusal?` (exactly when the outcome is `refused`) and `pullRequest?` (only a done pull request).
  `RunRecorder.repoOperation()` writes it. Telemetry maps it to `tool.called` with outcome `ok`,
  `failed` or `denied`, and cause `policy` or `tool` when refused. A done push also emits
  `delivery.push_attempted`.

### The evidence stream

Every run appends its events to `runs/<run-id>/evidence.jsonl` (#135).

- **Where it is written.** `src/evidence/record.ts` (`RunRecorder`) turns what the engine already
  has into events; `src/evidence/stream.ts` (`EvidenceStream`) writes them. The calls are at the
  edges of the engine: `runFlow`, `resumeRun`, `finish` and `cancelWaitingRun` for the run; the
  loop, `recordStep`, the parallel step and the model loop of `runAgentStep` for the steps. The
  scheduler passes who asked, when the job was queued and who cancelled. No prompt reads or
  writes evidence.
- **Order.** `run.queued` comes first when the run came through the queue (a new run has no folder
  while it waits, so the event is written at the start with the time it was queued), then
  `run.created` and `run.started`. A resume adds `run.queued` (when queued) and `run.resumed`. Every
  visit of a step is `step.started`, then what happened in it, then `step.completed` or
  `step.failed`. The `step.after` question is asked before that end event (#728): its `policy.decided`, and a
  `step.denied` when it denies, come before `step.completed` or `step.failed`, and the event shows the result
  after the denial (failed). The delivery checks and push decisions come after the end event. A run that waits for approval or pauses ends with `run.stopped`; the approval
  step itself starts when the decision is there.
- **One writer, one line.** An event is one `write` of one line to a file opened for append. The
  writes of a run come one after the other, also when parallel steps end together. `seq` is the
  place in the file and the id follows from it (`ev-000007`), so both are stable.
- **Checked before written.** Every event goes through `EvidenceEventSchema`. There is no free
  text: a refused tool is its name, a model is three labels, a log is a path with its SHA-256 and
  size (`required: true`). Reasons, notes, outputs and errors are not recorded.
- **Never in the way.** No call throws. The first problem (the file cannot be written, an event is
  not valid, the file holds a line that is not an event of this run) is written once to the live
  log, and the stream stops. It never goes on after a hole, and a
  stream that stopped has no end event, so such a run cannot count as verified later.
- **Restart.** The file is read when the first event of a start is written, and again when its
  size is not what this process left (another process wrote). Whole lines are never changed. A
  last line without a line end is a write that was cut off: a whole event gets its line end, a
  piece is removed.
- **Not followed, not waited for.** The file is opened without following a link and without
  waiting for a pipe, and only a plain file is used. The OS sandbox of a user's run denies writes
  to both evidence files.
- **Privacy.** `append` hides stored secrets in the texts of an event with the redactor of
  `credentials/redact.ts` (`secretRedactor`, one `stat` while the store is unchanged) and checks
  the finished line once more; a store that cannot be read, or a line that would still hold a
  secret, stops the stream like any other problem. `finalizeRunEvidence` checks the whole stream
  and the manifest text the same way and writes no manifest otherwise. There is no second
  redaction system.
- **Retention.** `cleanRuns` (`src/clean.ts`) removes the evidence of a run it keeps only when
  `evidenceOlderThanDays` is given, and then all four files, manifest first. It never removes a
  log and keeps the evidence, so a kept run is either verifiable or has no evidence.
- **API.** `GET /api/runs/:id/evidence` (rule `own`, `src/server/evidence-view.ts`) builds its
  answer from `verifyRunEvidence` and the manifest on each call and never throws; it sends
  references, not file content, and a user's answer leaves out models, policies and account ids
  and goes through `hidePaths`. It adds nothing to the engine. A user's answer also leaves out the rule and the
  pack hash of each policy decision (`policyDecisions`, see "Policy hooks in observe mode").
- **Stopped means stopped.** The first problem also leaves an empty mark, `evidence.incomplete`,
  in the run folder. While it is there no start of the run continues the stream and the run gets
  no manifest (#136). Nothing removes it.
- **What is derived.** A shell step whose id has the word `test` or `tests` is a test run. The
  pull request of a run is known only when the run was started for one (`vars.pr`). A target
  without a model name is recorded as model `default`. A cancel or resume nobody is named for is
  the Foundry's (`system`).

### The hash chain and the manifest

The events of a run are a hash chain, and a run that ends gets a manifest (#136).

**Canonical form** (`src/evidence/canonical.ts`). One text for one value, the rules of RFC 8785:

- An object is `{`, its members, `}`. A member is `"name":value`; members are in the order of
  their names, compared by UTF-16 code unit, with `,` between them. A member without a value is
  left out.
- An array is `[`, its values in their own order with `,` between them, `]`.
- A string is in double quotes. `"` is `\"`, `\` is `\\`. The control characters U+0000 to
  U+001F are `\b`, `\t`, `\n`, `\f`, `\r` or `\u00xx` (lower-case hex); a lone surrogate is
  `\udxxx`. Every other character is written as itself. Nothing is normalized.
- A number is written as JavaScript writes it (`12`, `-3`, `0.5`); evidence only has whole
  numbers. `true`, `false` and `null` are these words. There is no space or line break.
- The text is UTF-8 when it is hashed or written.

**The hash of an event** is the SHA-256 (64 lower-case hex characters) of the canonical form of the
whole event without its `hash` field. `prevHash` is part of it: `null` for the first event, the
`hash` of the event before for every other. It is taken over the event as it is written, never
over one that was brought to a newer version. `tests/evidence-chain.test.ts` holds fixed texts and
hashes; they change only together with the event version.

**A stream is a chain** (`readEvidenceChain` in `chain.ts`) when every line is a JSON object in
canonical form, byte for byte; is a valid event with `seq` equal to its place, the run id of the
stream and an id no earlier line has; has `prevHash` equal to the `hash` of the line before; and
has the `hash` of its own content. The first line that is not is named with one of eight faults
(`not-json`, `not-canonical`, `unsupported-version`, `invalid`, `order`, `unchained`, `link`,
`hash`). The writer checks the chain before it adds to a file it did not write itself, and does
not continue a file that is not a chain. Someone who can rewrite a line and every line after it
gets a chain again, with another last hash: that is why the manifest holds the last hash.

**The manifest** (`finalize.ts`). When a run reaches `succeeded`, `failed` or `cancelled`
(`finish` and `cancelWaitingRun`, right after the end event), `evidence.json` is written:

| Field | From |
|---|---|
| `status`, `finishedAt` | the last event (`run.completed`, `run.failed`, `run.cancelled`) and its time |
| `startedAt` | the time of `run.created` |
| `flow` | `run.created`, and the SHA-256 of the canonical form of `flowDef` in `run.json` |
| `events` | `evidence.jsonl`, the number of events, the `hash` of the last one |
| `git` | base from `run.started`, final from `run.completed` |
| `models`, `policies` | every model a step was given to or ran on, every policy that refused something: each once |
| `approvals`, `tests` | every decision at an approval step and every test run, oldest first |
| `artifacts` | every log, transcript and report the step events name, each path once (named twice: as named last) |
| `diff` | `evidence.diff`, made at this moment: `git diff <base> <final>` with stored secrets hidden; `required: false` |
| `pullRequest` | `run.completed` |

- **Deterministic.** The same events and files give the same manifest. The one field that depends
  on time is `finalizedAt`: the moment of writing, and never before `finishedAt`. The diff is made
  again each time, from the two commits; it is left out when git fails, takes more than 15
  seconds or gives more than 20 MB.
- **Only for the end the run is at.** A resume removes `evidence.json` and `evidence.diff` before
  its first event; the events stay and the chain goes on. The next end writes a new manifest. The
  earlier end is still in the chain.
- **A failure is visible.** Finalizing never throws and never changes the run. When it cannot be
  done (the stream is not a chain, does not end with the end of the run, ends in another status,
  has the `evidence.incomplete` mark, or the file cannot be written), any manifest that is there
  is removed and the live log says so once. A run without a manifest is not a verified run.
- **Runs that started before evidence.** A resumed older run gets events from the resume on, but
  no manifest: its stream does not begin with `run.created`.
- **No secrets.** The manifest is checked with `RunEvidenceSchema` before it is written: ids,
  names, hashes, commit ids and one pull-request address. Files are written beside their place
  and moved over it, mode `0600`.

### Verifying evidence

`src/evidence/verify.ts` checks the evidence of a run (#137). `verifyEvidence` is pure: it gets the
texts of the manifest and the event file, the flow definition, and a function that looks at one
file. `verifyRunEvidence(runDir, runId)` reads them from a run folder. `scf evidence verify
<run-id>` (`src/evidence/cli.ts`) prints the result. No model, no network, no server, and nothing
is written.

The checks run in this order, and the first one that fails ends the run of checks (the later ones
are `skipped`):

| Check | Passes when | Failure codes |
|---|---|---|
| `manifest` | `evidence.json` is a valid manifest of a version this Foundry reads and of this run, and there is no `evidence.incomplete` mark | `incomplete`, `manifest-unreadable`, `manifest-version`, `manifest-run` |
| `events` | `evidence.jsonl` is a plain file that ends with a whole line | `events-missing`, `events-unreadable`, `events-cut` |
| `chain` | every line is canonical, a valid event of a readable version, at its place, linked to the line before, with its own hash | `chain-` + the fault of `readEvidenceChain`, with the line |
| `terminal` | the number of events and the hash of the last one are those of the manifest | `events-added`, `events-removed`, `terminal-hash` |
| `content` | the manifest built again from the events is the same manifest | `manifest-changed` |
| `flow` | the canonical hash of `flowDef` in `run.json` is the flow hash of the manifest | `flow-missing`, `flow-changed` |
| `files` | every named file is a plain file of the run folder with the same SHA-256 and size | `file-missing`, `file-changed`, `file-unreadable` |

- **Result** (`VerifyResult`, version 1): `status`, `verified`, `explanation` (one or two short
  sentences), `failure` (the first one: `check`, `code`, `message`, `line` or `path`), `checks`,
  `manifest` (the SHA-256 of the file, its status and time), `events` (count and last hash),
  `files` (each with `state`: `ok`, `changed`, `missing`, `unreadable`) and `missingOptional`.
- **Four outcomes.** `verified`; `failed`; `not-finalized` (an unbroken chain but no manifest: the
  run has not ended, or finalizing failed); `absent` (no evidence at all: a run from before
  evidence). Only `verified` sets `verified: true`.
- **Required and optional.** A missing file with `required: true` fails. A missing file with
  `required: false` is listed in `missingOptional` and does not fail. A changed file fails either
  way. All files are looked at, so the result shows every state; the failure is the first.
- **Files stay in the run folder.** A file is read without following a link; a link anywhere on
  its path, a folder or a pipe is `unreadable`. Messages name lines and paths inside the run
  folder, never content.
- **What it cannot see.** The manifest is the anchor: someone who can rewrite the events, the
  manifest and the files together gets evidence that verifies. The result gives the manifest's
  SHA-256 so it can be kept somewhere else (the delivery contract, #162).
- **Fixtures.** `tests/fixtures/evidence-runs.ts` writes four runs from fixed content, with its
  own canonical form and hashes: valid, a changed event, a missing file, and an old run without
  evidence.

### Delivery contract

`src/delivery/` defines the delivery contract (#649, part 1 of 2 of #162, part of #133): a versioned,
signed statement of what a pull request was handed over with, fixed at one moment. This part is a
library only: only types, schemas and pure functions. Nothing in a run writes a contract yet.

- **Contract** (`DeliveryContractSchema`, `schema.ts`): version 1, strict, every object refuses
  unknown fields. It holds `runId`, `sequence` (1, 2, …), `supersedes` (the SHA-256 of the previous
  contract; set exactly when `sequence` is above 1), `repository`, `pullRequest`, `commit` (`sha`,
  `branch`), `dependencyLock` (each lock file at the commit with its path and SHA-256, and one SHA-256
  of that list; an empty list when there is none), `ciWorkflows` (each file under `.github/workflows/`
  with its git blob id), `requiredChecks`, `evidence` (`path`, `count`, `terminalHash` of the chain at
  that moment), `artifacts` (name and optional SHA-256), `provenance` (`required`) and `stopConditions`.
- **Stop conditions.** A fixed list in version 1, in this order: `commit-changed`, `lock-changed`,
  `workflow-changed`, `required-check-failed` (a required check is missing or did not pass),
  `evidence-unverified`, `signature-unverified`, `superseded`. The schema refuses any other list.
- **Order.** Every list is sorted by UTF-16 code unit and holds each key once; the schema refuses an
  unsorted or repeated list. The lock hash must be the hash of the lock files.
- **Build** (`buildDeliveryContract(facts)`, `contract.ts`): pure. It uses no clock, no file and no
  randomness, sorts the lists itself, copies only the known fields and throws `DeliveryContractError`
  (with the path and message of each issue) for bad facts. The same facts in any order give the same
  bytes.
- **Bytes and digest.** `deliveryContractText` is `canonicalJson` of the contract. `contractDigest` is
  the SHA-256 of those UTF-8 bytes. A verifier also refuses a text that is not in this canonical form.
- **Signature** (`sshsig.ts`): the OpenSSH `SSHSIG` format, in plain Node (no dependency, no child
  process): Ed25519, SHA-512, the namespace `scf-delivery-contract`, armoured output. `signDeliveryContract`
  signs the text. `ssh-keygen -Y verify` accepts what is written here, and the tests check that
  (skipped when `/usr/bin/ssh-keygen` is missing).
  - `readSigningKey(text)` reads one unencrypted Ed25519 key, in OpenSSH form or as a PKCS#8 PEM. An
    encrypted key, an RSA, EC or DSA key, or anything else is refused with a reason.
  - `publicKeyLine(key)` gives `ssh-ed25519 AAAA…`.
  - `verifySshSignature(message, armoured, publicKeyLine, namespace)` never throws. It checks the
    signature against the key inside it first, then against the trusted key.
  - `publicKeyFingerprint(line)` gives `SHA256:` and the unpadded base64 of the SHA-256 of the key blob,
    as `ssh-keygen -l` shows it. It is `undefined` for anything but a valid `ssh-ed25519` line.
- **Verify** (`verifyDeliveryContract(text, sigText, publicKey, eventsText?)`): never throws. It returns
  the first fault in this order: `unreadable` (not JSON, not an object, not canonical, or not valid),
  `wrong-version`, `signature-missing`, `signature-bad`, `wrong-key`, and `evidence-head-mismatch`
  (only when the events are given). The head check reads the first `count` events of the chain and
  passes when the event at `count - 1` has the contract's `terminalHash`, so events added later do not
  break it. A passing result carries the contract and its digest.
- **Validator** (`tools/delivery-validate/validate.mjs`, #671, part 1 of 2 of #667): a CI job checks a
  contract against the checked-out commit. It is one plain Node ESM script that imports only `node:`
  modules, so it needs no `npm ci` and no `dist/`. `scf delivery validate` (`src/delivery/cli.ts`) runs
  the same script and gives the same stdout, stderr and exit code.
  - **Copied rules.** The script cannot load `src/`, so it copies `canonicalJson`, `sha256Hex`, the field
    helpers of `identity.ts`, `DeliveryContractSchema` (as `contractProblems`), `verifySshSignature` with
    its reader and key parsing, and `decodeBase64Exact` and `ed25519PublicKey`. `node:crypto` `verify`
    does the cryptography. A comment at the top says to change both copies. The parity test runs the
    script and `verifyDeliveryContract` on the same contract, signature and key (good and tampered
    fixtures, each re-canonicalised and re-signed so one fault is present) and compares the verdict and
    the fault.
  - **Check order.** `contract`, `signature`, `commit`, `locks`, `workflows`, `checks`, `evidence`,
    `comment`. If `contract` or `signature` stops, the later checks are `skipped` and git is not run.
  - **Fault → condition.** `unreadable`, `wrong-version`, `signature-missing`, `signature-bad` and
    `wrong-key` stop with `signature-unverified`. A HEAD that is not `commit.sha` gives `commit-changed`.
    A lock that is changed, missing or not a blob gives `lock-changed`. A workflow that is added, removed
    or changed gives `workflow-changed`. A required check that is missing or not `success` gives
    `required-check-failed`. With `--events`, a chain that fails the library's checks, or whose event at
    `count - 1` lacks `evidence.terminalHash`, gives `evidence-unverified` with `evidence-head-mismatch`.
    A valid chain of this run that holds `localTest` gives `evidence-unverified` with the fault `local-test`
    (`deliveryEvidenceProblem` in `src/delivery/contract.ts`, the same rule as the Foundry's own check).
    A broken chain that holds the marker still gives `evidence-head-mismatch`.
    With `--comment`, a digest that differs gives `superseded`, and an evidence hash that differs from
    `evidence.terminalHash` gives `evidence-unverified`.
  - **Evidence chain (`--events`, #672).** The script reads only the first `count` lines of the events
    file (256 MiB at most) and checks them in the order of `readEvidenceChain`: each line is a canonical
    JSON object; the version is upgraded as in `upgradeEvidence` (a version above the script's pinned
    `EVIDENCE_EVENT_VERSION` is refused); the full `EvidenceEventSchema` holds, with every refinement;
    `seq`, `runId` and a unique `id` are right; the hash and `prevHash` link and the content hash match.
    Lines after `count` do not matter. The script reads the marker from the same chain: `readChain` sets
    `localTest` only after a line has fully verified, and `checkEvidence` stops with `local-test` after the
    terminal-hash comparison. The version is 1.1.0, because a verdict changed. The schema copy is one marked section of the script, and
    `tests/delivery-validate-events.test.ts` is the drift guard: it reads the script's constants, compares
    them with the library's enums, and builds one valid event per type and enum value. A new event type,
    enum value or version fails that test until the script is updated.
  - **git.** Read-only calls through `execFile` with argument arrays, never a shell. HEAD is resolved once
    and used for every lookup. `GIT_LITERAL_PATHSPECS=1` makes a path in the contract a literal path. The
    locks use `ls-tree -z --full-tree` and `cat-file blob`; the workflows use `ls-tree -r -z` on
    `.github/workflows/`, so subfolders count and other files are ignored. A git failure, or a `--repo`
    that is not a repository, is a read error (exit 2) with git's first line, cleaned.
  - **Output.** One line per check: `<check>: ok`, `<check>: stop <condition>: <reason>` or
    `<check>: skipped (<why>)`. `--json` prints `{version, result, digest, checks}`. Control characters
    in reasons become `?`. An error message never repeats file content. A `skipped` check is not a pass.
  - **Inputs.** Options are parsed in strict mode. `--public-key` is a key line or a file (16 KiB at most).
    Text files are 1 MiB at most. `--checks` is a JSON list of `{name, conclusion}` (a conclusion may be
    `null`); duplicates must all be `success`. `--comment` must hold exactly one marker line:
    `<!-- claude-factory delivery-contract digest=<64 hex> evidence=<64 hex> -->` (CRLF allowed). Part 2
    of #667 writes this marker, so the format is fixed.
  - **No writes.** The script never writes a file, and never fixes or regenerates a contract.
  - **Comment.** The `handoff` step of `release-daily` (#698) writes the comment with this marker. CI enforcement requires a job that invokes the validator. It can also be run locally with `scf delivery validate`.
- **PR comment (`src/delivery/comment.ts`, #697).** A library that builds
  and reads the comment that carries a signed contract on a pull request. The `handoff` step of `release-daily` posts and updates it (`src/delivery/handoff.ts`, #698).
  - **Layout.** A first line (`reportFirst("info")` for `ok` and `unsigned`; a "what you need to do" line
    for `stop`), a `### Delivery contract` heading, a status line (`**Verified.**`, `**Not verified.**`
    for an unsigned contract, or ``**Stopped:** `<condition>` — <reason>``), bullets for the run, sequence,
    digest, commit, branch, evidence count and terminal hash, and the key fingerprint or `unsigned`. Then
    up to 50 check lines (more get an "and N more" line), a `<details>` block with the contract and the
    signature, and the markers as the last two lines.
  - **Two markers.** The validator marker `<!-- claude-factory delivery-contract digest=… evidence=… -->`
    is the one `validate.mjs --comment` reads (`VALIDATOR_MARKER_RE` matches its `MARKER`). The delivery
    marker `<!-- <product> delivery-contract run=<id> -->` is always the last line, and only the Foundry
    writes it. `isDeliveryComment` accepts it only as the last line (LF or CRLF), so a quoted or mid-body
    copy does not count.
  - **One comment per pull request.** `upsertStatusComment` with `on: "pr"` and `match: isDeliveryComment`
    finds any run's delivery marker, so a later run edits the same comment and the others are left alone.
    `on` (`"issue"` by default, or `"pr"`) picks the comment list and the posting call (`prComments`,
    `commentOnPullRequest`). `match` picks which comments count (`isStatusComment` by default).
  - **Contract and signature blocks.** `json scf-delivery-contract` holds the canonical text and
    `text scf-delivery-signature` the signature. Each fence is longer than any backtick run in its content,
    so the content cannot close it.
  - **Safe text.** Reasons and check lines go through `safeLine`: secrets are taken out (`scrub`, which
    throws when it cannot be sure), white space is folded, `<` and `>` become `‹` and `›`, backticks become `'`, mentions are neutralised, and the
    result is at most 300 characters with the ellipsis counted. Nothing is deleted, so no delimiter can be
    rebuilt. The signed contract bytes are never changed: a contract with a secret in a string field is refused.
  - **Too long.** Above 60 000 characters the details block is replaced by a pointer to
    `delivery/contract-<n>.json` in the run folder.
  - **Reading.** `readDeliveryComment` returns the contract, signature, digest and evidence from a body. It
    never throws, and a body with two validator markers gives no digest or evidence.
  - **Checks.** `deliveryCommentBody` throws when the run id is bad, the contract fails its schema, the
    digest is not the digest of the text, or the signature is not in SSH-signature form.
- **Writing (#657, part 3 of 4 of #650).** `src/delivery/write.ts` and `src/delivery/git-facts.ts`.
- **Writing (#657, part 3 of 4 of #650).** `src/delivery/write.ts` and `src/delivery/git-facts.ts`.
  - **Local tests.** `write()` refuses a local-test run in two places: at step 0, when the input says
    `localTest` (from the run summary, so no folder is made), and after the chain check, when the events
    have the marker (a run whose `run.json` lost the key). Both log the fixed line from `DELIVERY_WRITE_FAULTS.localTest`
    and write nothing. The refusal is logged once per top-level step after the pull request exists, so
    `deliveryAfterStep` stays stateless.
  - **Trigger.** `deliveryAfterStep` runs from `recordStep` (`execute.ts`) after the step outputs are read,
    for top-level steps only. It needs `outputs.pull_request` to be a pull request of the run's repository
    (`parsePullRequestUrl`, case-insensitive) and a workdir that exists. It never throws.
  - **Live settings.** `Engine.deliverySettings` is read at each call. The scheduler fills it from its
    live config getter, so a settings change applies from the next step. `deliveryRequirements` gives the
    global values, and a repository entry overrides only the fields it sets.
  - **Bounded git reads.** `readCommitFacts` uses synchronous git with `cleanEnv`,
    `GIT_NO_REPLACE_OBJECTS=1`, `GIT_NO_LAZY_FETCH=1` and `SAFE_OPTIONS`, under one deadline (10 s by
    default). It throws `CommitFactsError` on a detached HEAD, too many lock or workflow files, too many
    bytes, a timeout or a missing object. `ls-tree -r` reads the commit, and the blobs come in one
    `cat-file --batch`. `reuse` with the same commit skips git. Messages never show git's output or paths.
  - **Evidence.** The count and terminal hash come from `evidence.jsonl` through `readEvidenceChain`. A
    missing, broken, truncated-tail or incomplete chain (`evidenceIncomplete`) writes nothing. A previous
    contract must still match the chain (`evidenceHeadProblem`).
  - **Comparison rule.** The facts are compared with the latest contract, leaving out `version`, `runId`,
    `sequence`, `supersedes` and `evidence`. If they are equal, nothing new is numbered, and only a missing
    or stale `contract.json` copy is put back.
  - **Storage.** `<run>/delivery/` is created with mode 0700 only when it is absent. `contract-<n>.json`
    and `.sig` are created with `wx` and mode 0600, so they are written once. The latest copy is
    replaced by renaming a temporary file. An unsigned contract removes `contract.json.sig`. A failed
    write removes the files it created.
  - **Key folder.** The signing key must resolve (real path) inside `<data>/delivery-keys`. Otherwise
    nothing is written. Key files are read with a size limit and no link following.
  - **Errors.** Every fs error becomes one fixed line from `DELIVERY_WRITE_FAULTS`, with no path and no
    system message.
- **Verifier (#658, part 4 of 4 of #650).** `src/delivery/run-verify.ts`. `verifyRunDelivery(runDir, runId, publicKey)`
  never throws and only reads. It reads each file as raw bytes with a size limit and no link following, and
  decodes it as strict UTF-8, so a changed byte cannot decode to the signed text. It checks the folder (plain,
  only contract files), the numbering, the signatures against the trusted key, `supersedes`, the latest copy, the
  `evidence.incomplete` marker and the evidence chain up to each contract's `count` (through
  `deliveryEvidenceProblem`, which also gives `local-test` for a marked chain, signed or not). The first failure ends the check with one `fault` and a relative path. The result is
  `verified`, `failed`, `unsigned` or `none`, and `deliveryVerifyExitCode` maps it to 0, 1 or 2 (none gives 2).
  Events after the last contract are allowed. `deliveryCommand` handles `verify` and `public-key`; the key comes
  from `--public-key` (`readPublicKeyFile`) or from the configured signing key (`readConfiguredSigningKey`).
  Nothing in the server, the UI or CI calls it yet.
- **Readers.** The `handoff` step (#698, `checkHandoff` in `src/delivery/handoff.ts`) reads the run's
  latest contract and applies the stop conditions before the release pull request is marked ready.
  No server or UI reads a contract. Making CI stop on a missing contract is still to come (#162).
- **Tests.** `tests/delivery-contract.test.ts` (order, golden text, every byte of the text, the order
  of faults, the head check) and `tests/delivery-sshsig.test.ts` (round trips, every character of the
  signature, refused keys, the real `ssh-keygen`). Both are unit tests: no server, no git, no run.

---

### Handoff (#698)

`src/delivery/handoff.ts` and `tools/delivery-handoff` run the `handoff` step of `release-daily` (after
`checks`). The step checks the run's latest contract, keeps one delivery comment on the release pull request and
then marks the pull request ready or draft. `handoffCommand(args, io, deps?, env)` never throws; the tool sets
`process.exitCode` and does not call `process.exit`.

- **Trust.** The public key comes only from the engine environment (`stepEnv` in `src/engine/execute.ts` sets
  `FACTORY_DELIVERY_PUBLIC_KEY` and `SCF_DELIVERY_PUBLIC_KEY` from `deliveryKeyEnv`). It is `""` by default and
  `-` for a key that cannot be used; a `FACTORY_DELIVERY_PUBLIC_KEY` in `process.env` is overwritten. The private
  key never reaches a step. A sandboxed step cannot write `<run>/delivery/`, so the contract the handoff reads is
  the one the engine wrote.
- **Without a key** the handoff prints `HANDOFF: skipped (…)` and exits 0. With a key but no usable input or no
  pull request it prints `HANDOFF: stop …` and exits 1; gh is not called in either case.
- **After-step write.** `deliveryAfterStep` still runs after `handoff`. It writes a contract only when a stated
  fact changed (`writeContract`, `write.ts`), and the handoff changes none. A test (`tests/delivery-write.test.ts`)
  holds that no `contract-<n>.json` is added, even when the remote head has moved. The step is not special-cased
  in `recordStep`.
- **Draft while checking.** With a key, the step makes the pull request a draft before the check and marks it ready
  only after `HANDOFF: ok`. A killed step (timeout or cancel) therefore fails closed. Without a key nothing is made
  a draft first, so unsigned installs keep today's behaviour. A failed draft or ready call is reported; the ready
  call fails the step.
- **Verdict.** `checkHandoff` runs the checks in this order: `signature` (`parseSshSignature`, the trusted key,
  `verifyDeliveryContract`), `superseded` (a newer `contract-<n>.json`, another `.sig` copy, or another
  repository, pull request or run id), `commit` (`remoteHead` via `git ls-remote origin refs/heads/<branch>`,
  then `readCommitFacts`), `locks` and `workflows` (compared with the contract's hashes and blob ids, sorted with
  `compareCodeUnits`), `checks` (`waitForChecks`, then the validator's rule), and `evidence` (the bounded read of
  `evidence.jsonl` and `deliveryEvidenceProblem`). The first stop wins; with none the verdict is `ok`.
  Without a signing key there is no signature check, so the `key === ""` branch reads the run's events
  itself: a valid chain of this run with the marker stops `evidence-unverified` (`local-test`) instead of
  returning `unsigned`. An unreadable file or an unmarked chain still returns `unsigned`.
- **Head re-read.** If the check runs were polled more than once and the commit check passed, `remoteHead` is read
  again. A changed, missing or unreadable head is a `commit-changed` stop. The window that remains is the seconds
  between that read and `gh pr ready`; the CI validator is the hard check for it.
- **Waiting.** `waitForChecks` polls `checkRuns` every `CHECKS_POLL_MS` (15 s) until every required name has a
  completed run, or one required check has finished without success. It returns the last good read when the
  deadline would pass before the next poll, and `{ok:false}` when there was none. `checksWaitSec` reads
  `FACTORY_DELIVERY_CHECKS_WAIT_SEC` (integer 0 to 3600, otherwise 600). Only the first 100 check runs are read; a
  required check beyond them counts as missing, which fails closed. `sleep` and `now` are injected.
- **Output.** Every reason and `why` goes through `safeLine` (`comment.ts`, the secret scrub) before it is cut to
  `HANDOFF_TEXT_MAX` (300) characters, and control characters become `?`. Scrubbing comes before the cut, so a cut
  cannot leave half a token unrecognised. If the scrub throws, the text is the fixed `the reason cannot be shown`.
- **Comment.** Unless the result is `none`, `deliveryCommentBody` builds the body; when it throws `DeliveryCommentError`
  the body is built again without the contract, and `upsertStatusComment` with `on: "pr"` and `isDeliveryComment` as the match
  edits the one delivery comment in place. An identical body is not patched (`upsertStatusComment` compares it).
  Failures print `delivery comment: could not be updated` and keep the verdict; gh output is never printed.
- **Flow.** `release_pr` only prints `PR:` and `TITLE:`. The `handoff` step has `repo_access: true` and
  `timeout_sec: 1800`. The ready mark (without `--undo`) comes after the handoff in the step's shell script; a test
  checks that order.
- **Rejected.** A handoff in the engine would need a new step kind. Running `validate.mjs` cannot read the remote
  head or poll the check runs. `--draft` on `gh pr create` fails on private repos on free plans.
- **Tests.** `tests/delivery-handoff.test.ts` (every stop, the head re-read, the wait with a fake clock, the scrub,
  and the in-process command against a fake `gh` and a bare `origin`), `tests/delivery-write.test.ts`
  (`deliverySigningKey`, `deliveryKeyEnv`, the no-write after-step case), `tests/untrusted-output.test.ts`
  (`stepEnv`) and `tests/gitflow.test.ts` (the step order and flow checks).

### Telemetry

`src/telemetry/` writes one value-free event for each lifecycle fact of a run, to a local daily file (#584,
part 1 of 3 of #155). It is a second, smaller view of what the evidence already records; it does not replace
the evidence and nothing depends on it.

- **Envelope.** `envelope.ts` defines `TelemetryEventSchema`: `version` 2 (`TELEMETRY_VERSION`), a strict object with `id`, `time`,
  `kind` and `name` required, and optional labels that reuse the identity schemas of `evidence/identity.ts`,
  `evidence/schema.ts` and `policy/schema.ts`. The kind and name must match (`run`, `step`, `model`, `policy`,
  `tool`, `delivery`, `pull_request`, `watcher`). There is no free-text field, and unknown fields are refused.
  Version 2 adds the `run.measured` name and the `measures` object (see below); `measures` is present exactly for `run.measured`.
  The id is `ev:<run>:<evidence id>` (with `:pr` for the pull request of `run.completed`) or `tm:<32 hex>`.
- **From evidence.** `telemetryFromEvidence` maps every evidence body to at least one draft; it never throws.
  A line that was written gives the evidence id and `seq`; a body that was not written (the stream has
  stopped) gets a random `tm:` id and no `evidence`. `RunRecorder.put` takes one time for both the append and
  the telemetry, so the two agree. `watcherRef` gives the watcher part of an event.
- **Live events (#585, part 2 of 3 of #155).** Events with no evidence line are written by `emitLiveTelemetry(kind, name, fields)`
  in `telemetry.ts`. It gets a new `tm:` id and the time now, returns at once when telemetry is off, and never throws.
  Its `name` is typed against `TELEMETRY_NAMES[kind]`, so a wrong kind/name pair fails the build. Sources:
  `delivery.push_attempted` (`recordStep`, from the push log), `tool.called` (`onTool` of `runClaude`, Claude Code
  only, name only), `watcher.checked` / `watcher.failed` / `watcher.queued` (`Watcher`) and `pull_request.feedback`
  (`Watcher.submit` for a PR). Each label (repository, branch, tool name, actor) is checked with its own schema and
  left out when it fails, so one bad label does not drop the event.
- **Measures (#612, part 1 of 2 of #156).** `src/monitor/measures.ts` holds `MEASURES`, the catalogue of 12 measures. Each
  entry has a `name`, a `unit`, an `owner` (`admin` or `repository owner`, a role and never an account) and a
  `decision` (the detector or the setting it informs). A test fails when an entry lacks an owner or a decision.
  `measureRun(run, events)` is pure: it reads no files, calls no AI and never throws. Per step it gives duration,
  retries, tokens, cost, denials, context size and tool latency. Per run it gives queue time (`run.queued` to the
  first `run.started`), stops and resumes, approval latency (approval `step.started` or the stop at the approval, to
  `step.approved` or `step.denied`), policy outcomes (one count per outcome, and `policy.unavailable`/`policy.invalid`
  together) and the pull-request result. A missing source leaves its measure out. `readRunEvents(runDir, runId)` reads
  `evidence.jsonl` loosely: an unreadable line is skipped. `emitRunMeasured(run)` writes one `run.measured` event
  after evidence finalization in `finish`, `cancelWaitingRun` and `cancelStoppedRun`. Its `measures` object is
  `TelemetryMeasuresSchema`: numbers ≥ 0 only, all optional, strict. It is the sums and maxima of the steps and the
  run's own numbers. OTLP flattens these numbers on its own.
  - **Tool latency.** `runClaude` times each call from its `tool_use` to its `tool_result` (`streamMeter`, whole ms).
    `onTool(name, durationMs)` sends `tool.called` with `durationMs` when the result arrives. A call that never gets a
    result is sent at the end of the session without it. `StepRecord.tools` holds `calls`, `totalMs` and `maxMs`.
  - **Context size.** `StepRecord.contextTokens` is the largest input of one model turn (input, cache read and cache
    creation tokens from the `usage` of each assistant message). Claude steps only; Codex has none.
  - **Retries.** Tool times and context size are kept over all tries of an agent step, so a retry never hides an
    earlier, slower call or larger context.
- **Outcomes (#617, part 1 of 4 of #157).** `src/outcomes.ts` holds `OUTCOME_DEFINITIONS`, the twelve outcome measures, and
  `computeOutcomes(runs, facts, window)`, which is pure and never throws (on an error or a bad window every measure is
  `null`). `src/outcome-facts.ts` turns one run's events into small facts (`outcomeFactsOf`, pure). `OutcomeFactsCache`
  reads `evidence.jsonl` for them. Each definition has a decision sentence and the detector or setting it informs.
  - **Delivered.** A run is delivered when it succeeded and a `push` policy decision has an outcome other than `deny`.
    So merge rate is "pushed work": a merge done by hand on GitHub is not seen. Observe mode is literal: an observed
    `deny` at `push` is not a delivery, unless another decision at that push allows it.
  - **Window.** Runs count by `finishedAt` in `[from, to)`. Work items count by the end of their first delivery
    (the earliest ended, delivering, evidenced run of the item). Issue-to-PR time starts at the earliest
    `run.queued` (or start) of the item's runs up to that delivery. Rework counts delivered items with a later run
    on the same item that ends before `to`. Returning users compare the owners of the window with the owners of
    the previous window.
  - **Exclusions.** Refinement runs are excluded everywhere and are never open. Open runs (not ended, started in the
    window) only count in `open`. Runs whose evidence is missing, too old, too large or a link are excluded from the
    measures that need evidence; cost, resumes and returning users do not need it.
  - **Unit of `excluded`.** Always runs, never work items, so the counts can be compared across measures. A run
    that is excluded for two reasons counts once.
  - **Pairing.** Every speed (`ms`) and cost (`usd`) measure lists `pairedWith` measures from the quality, rework,
    policy and user categories, so that a faster or cheaper result is always read with its effect on quality.
    A test checks this for every catalogue entry.
  - **Cache limits.** `OutcomeFactsCache` holds 2000 finished entries (the least recently used goes first). A
    run is read only when it has settled (`SETTLE_MS`, 2 minutes after `finishedAt`), at most once per run folder,
    run id and `updatedAt`, and calls that come while the read runs share it. The read uses the same guards as the
    SLO input: no links (`O_NOFOLLOW`) and no file over `MAX_EVIDENCE_BYTES` (16 MiB). The cache keeps the facts,
    never the events. The manifest and the incomplete marker are checked on every call, so a late file shows up.
  - **Owners.** The definition texts and the owners are a proposal, reviewed by the owner in the pull request.
- **Push log.** The pre-push hook already appends `<branch>\t<remote url>` to `FACTORY_PUSH_LOG` before its checks, so a
  refused push is logged too. `pushLogFor` returns that file also when telemetry is on and the protected-branch or
  secret-scan hook is installed. Hook installation is unchanged on purpose: `core.hooksPath` replaces the repository's
  own git hooks, so turning it on for telemetry would change every run in every repository.
- **Privacy.** `privacy.ts` (`privateTelemetry`) runs three checks, all closed. `id` and `runId` must not
  change under `scrub` (`identity`). Each redactable label is checked on its own with the stored credentials
  and `help.sensitive_patterns`; a label that changes is removed and listed in `redacted`. The canonical line is
  checked once more, reading the credential store again; an unreadable store drops the event (`privacy`).
- **Local file.** `local.ts` writes `<data folder>/telemetry/events-YYYY-MM-DD.jsonl` (UTC day) with `O_APPEND`,
  `O_NOFOLLOW` and `O_NONBLOCK`. The folder is made 0700 and the file 0600, loose modes are tightened, and a
  link or a path owned by another user is refused. `sweepTelemetry(keepDays)` removes only old plain files named
  `events-<day>.jsonl`, never through a linked folder. The sweep runs each time the writer opens a file.
- **Hub.** `telemetry.ts` holds the state: `configureTelemetry(config, { log })` reads `telemetry` and
  `help.sensitive_patterns`; a `log` replaces the current one, and without one the earlier is kept.
  `emitTelemetry` validates, checks and writes each event, and never throws. A drop is counted and each reason
  (`invalid`, `privacy`, `identity`, `write`) is logged once, in fixed words, through `DROP_WORDS`.
  `resetTelemetry` is for tests.
- **Wiring.** `runFlow` and `resumeRun` call `configureTelemetry` right after the config is loaded; `scf watch` does
  it right after `loadConfig()` (with its log line); the server does it after `readConfig()` and on every reload. With `telemetry.local: false` nothing is opened and no folder is made.
- **OTLP exporter (#586, part 3 of #155).** `otlp.ts` sends the same events as OTLP/HTTP JSON logs. It is made
  only when `telemetry.otlp.enabled` is true and has an endpoint, and it gets only events that passed the schema
  and the privacy check, so it adds no new field. `otlpLogsRequest` maps each event to a log record: the time as
  a string of nanoseconds, `traceId` = the first 32 hex characters of SHA-256 of the run id (the same for every
  event of a run), `scf.*` attributes flattened from the event, and WARN for `failed` or `denied`.
- **Why no SDK.** The OpenTelemetry SDK would add dependencies, its own timers and process listeners, and a
  global state that the hub cannot control. A request of a few lines of JSON with `fetch` is enough for the
  one signal we send, and every rule below stays in our code and our tests.
- **Exporter.** `OtlpExporter` keeps a queue of at most `OTLP_QUEUE_MAX` (1000) events; when it is full the
  oldest is dropped and counted as `failed`. A batch is sent at `OTLP_BATCH` (50) events, or by an unref'd
  2 s timer for a short batch. Flushes are serialized: one request at a time, each with `redirect: "error"`,
  `content-type: application/json` and an `AbortSignal.timeout(timeout_ms)`. There is no retry. Each response
  body is released, and a request that throws or returns a non-2xx status counts as `failed`. The exporter never
  throws and holds no process listener.
- **Log lines.** The first failure of a period logs one `!` line; the first success after it logs one `·` line.
  The text is fixed (`OTLP_WORDS`), so no value appears in it.
- **Hub.** `telemetry.ts` keeps one exporter for the current config. It is made on the first event. It is
  kept while the endpoint, the timeout and the enabled state are unchanged, and it is retired (closed, not
  dropped) when one of them changes. `fetch` is injected through `configureTelemetry(config, { fetch })`, and
  the hub counts `exported` and `failed` in `telemetryStats()`. A callback of an exporter from before a
  `resetTelemetry()` does nothing, so old requests cannot change the new counts or the log.
- **Shutdown.** `closeTelemetry(ms = 3000)` closes the local file, asks the exporter to send what is queued and
  waits at most `ms`. It waits for every exporter that is closing, also when called twice, and an event that
  arrives while it waits is sent if time is left. After the limit the queue is dropped and counted, and a request
  in flight is aborted. `exitAfterTelemetry(code)` runs it once per process, then waits until stdout and stderr have handed
  their buffered output to the OS (`flushed(stream)`; a closed or broken stream does not wait), and then exits with the code. Without that wait a large `--json` answer on a pipe was cut off at 128 KB; the CLI
  uses it in the `main` handlers, the `watch` interrupts and the `serve` signal handlers (after the updater stops),
  and `server.close()` calls `closeTelemetry()` before the HTTP server closes.
- **Not yet.** Endpoint authentication and a Settings control (see `settings/exceptions.ts`). The synchronous
  restart in `src/supervise.ts` (`process.exit` after the restart) does not go through `exitAfterTelemetry`, so
  the last unsent batch can be lost there. This is a follow-up.

## 5. Agents and models

An agent step names what it needs (a model, an effort level, allowed tools); the Foundry decides
where it runs.

- **Two agent programs:** Claude Code and Codex, both run headlessly as child processes.
- **Model specs** such as `sonnet`, `codex:gpt-5`, `ollama:qwen3-coder`; **routing rules** can
  send steps to other models, with fallbacks.
- **Roles in the shipped flows:** a strong model plans, a different vendor's model reviews the
  plan and the code, a fast model writes the code. A reviewer from another vendor finds more
  than a model reviewing itself.
- **Reviewers are read-only.** Coding agents get edit tools and the project's build tools.
- **Failures are sorted** into: a usage limit (pause, try again later), signed out (pause until
  the user signs in), a passing capacity problem (retry after 1 and 3 minutes), or a real
  failure.
- **A clean environment.** Variables of the session that started the server are removed before
  an agent starts; secrets are never placed in an agent's environment.

---

### Run priority (#747)

Every process of a run goes through `spawnTarget()` in `src/steps/process.ts`, its one spawn point. The
`ProcessOptions.priority` field (from `governor.priority`, passed by the shell, Claude, Codex and broker
callers) puts the command behind `/usr/bin/nice -n <delta>` and `/usr/sbin/taskpolicy -c <qos>`, in that
order and outside any `sandbox-exec` profile, so the wrappers cannot be refused by a profile. Both
exec the command: the pid and the process group stay the same, so cancel, timeout and group kill reach
the real process. `low` is nice 5 and `utility`; `background` is nice 15 and `background`. The nice
delta is computed from `os.getPriority(0)`, so a priority is never raised. `priorityMachine()` trial-runs
each tool once per process (cached) and uses only the ones that work; a command that cannot be found is
started unwrapped, and a wrapper that fails to start before the command ran falls back to the plain
start (`WrapperStartError`). The server process is never wrapped.

While busy mode holds (`busyHolds()` in `src/ops/busy.ts`), `runProcess()` starts a process that has a priority at `background`, through `busyPriority()`. The check runs at each start, so a switch on or off applies to the next process. A running process is never renice'd: without root rights a lowered process cannot be raised again. The hand switch is `governor/busy.json`, and its cap (`busy`) in `governor/caps.json` is written by `syncBusyCap()`: the server calls it at start, then every 60 seconds (`BUSY_RENEW_MS`), and it is cleared when the switch ends. The cap always has an end (4 minutes, or the switch's own end if sooner), so a stopped server cannot hold runs down. The governor's program check (`governorBusyApps()`, in `src/ops/cli.ts`) owns the `busy-apps` cap, and a reading whose names could not be read leaves that cap alone.

## 6. The queue

One scheduler for all runs:

- A fixed number of **slots** (`concurrency`).
- **Locks**: a flow can ask for one run at a time per repository.
- **Fair use**: with `userLimits` and `startedToday` set (the server passes `effectiveLimits`), a
  user never has more runs active than `maxConcurrent`, and new runs wait once `maxRunsPerDay` are
  started today. `pump()` picks the next job: priority block first, then the owner with the fewest
  active runs, then the owner whose last start is oldest (kept in memory), then queue order, and
  re-evaluates after every start. Jobs without an owner are not limited and form one group.
  Resumes count for `maxConcurrent` only. Today's count comes from `src/queue/usage.ts` (run
  briefs, by run id) plus runs started in the current pump. `queue()` marks waiting entries with
  `limit` (`concurrent` or `per_day`); the status kind `user_limit` shows it without numbers, and
  `queue-stalled` ignores such jobs. The CLI and evals pass no options, so they have no limits.
- A persistent queue file, so queued work survives a restart.
- Runs that were active when the server stopped are marked *interrupted* and continued.
- When a run ends, the watchers of its repository check at once, so the next story does not
  wait for the next interval.

**Code areas.** A plan lists the areas of the code it will change. Before coding, the run claims
them with `tools/area-lock`. If another run holds one, the run **steps aside**: it stops and
frees its slot, and continues when the holding run has stopped working. Documents, Markdown
files and whole test folders are not locked.

**Network calls of git.** The clone and fetch steps of the flows call `tools/git-retry` instead of
`git` or `gh` directly. A network error (cut connection, timeout, HTTP 5xx) is tried again up to three
times, after about 5, 15 and 45 seconds plus up to 5 seconds at random; a rate limit waits a minute;
anything else (wrong login, missing branch, rejected push) fails at once. The script sets
`http.lowSpeedLimit` and `http.lowSpeedTime` so git ends a stalled transfer itself; it starts no timer and
kills no process. After the last try a failed fetch fails the step.

**Local mirror for clones (#1325).** `tools/repo-mirror` keeps one bare mirror per repository under
`<data folder>/mirrors/<owner>/<name>/<id>/repo.git`. The id is the first 32 hex characters of a SHA-256 of the
run owner and the credential identity (`src/engine/repo-mirror.ts`, `mirrorIdentity()`), so owners with different
credentials never share a mirror. The server makes the folder (mode 0700) and passes its id as `SCF_MIRROR_ID`
only to a shell step with a stored credential; the macOS sandbox lets that step read and write this one folder.
The tool takes a lock (`lock/`, holder = pid; a lock is broken only when its holder is gone), runs one fetch through
`tools/git-retry` with the address on the command line, and writes `fetched` only after the fetch worked and HEAD
resolves. A waiter that finds `fetched` newer than its own start skips the fetch. Exit codes: 0 cloned from a fresh
mirror, 10 cloned from an old copy because GitHub is unreachable, 3 not used (the folder stays empty and the caller
clones from GitHub), 2 usage. The clone sets `origin` to `$FACTORY_REPO_URL` afterwards. In `feature_branch` a 0 or 10
means no fetch of the step's own; a 10 also skips the develop sync and the develop creation push.

Crash and stall handling (#1341): before a clone the tool writes `clone-<SHA-256 of the destination>` in the mirror
folder (the mirror path and the address); it is removed once `origin` is set. `repo-mirror recover <dest>` (run first by
`issue-plan`, under the lock) empties a destination only when its record exists and `origin` is not the address the
clone was made for. Without a record (#1394) it also empties a checkout whose `origin` is a mirror folder of this
repository (`mirrorCheckout()`), unless the checkout holds local work (`hasLocalWork()`: changes, ignored files, or a
commit no origin ref has; then it exits 1). Before anything is removed, the cleanup writes a clone record (when a mirror id
is set, in the format older versions read) and two markers: `.git/scf-cut-off` and `.scf-cut-off` next to `.git`. The
outer marker is removed last, after `.git`, so a cleanup stopped at any point is finished by the next try, and an empty
`.git` with the outer marker still counts as a cut-off clone (#1456). A marker or `.git` that is a symlink is never
written through or followed. `feature_branch` calls `recover .` before its own checkout also when
no mirror id is set. The default branch of the mirror is kept in `head-pending` during a fetch and HEAD moves only after
the fetch worked; the next run repairs HEAD from that file. A fetch or `ls-remote` ended by the tool's deadline is
treated as "GitHub cannot be reached" (exit 10 when the mirror is filled), and HEAD is repaired from `head-pending` before
that verdict, so a fetch that pruned the old default branch does not leave HEAD dangling (#1408). Names, folders and
records live in `tools/repo-mirror-names.mjs`. The lock's holder file and the ending of a dead run's git process groups
live in `tools/repo-mirror-lock.mjs`, so the tests can call them directly (#1448). The holder file stores each group
leader's start time (`starts`, from `ps -o lstart=`). A dead holder's group is signalled only while its leader still has
that start time (#1408): a reused group number is left alone, and a group whose start time cannot be read keeps the
lock. Start times have one-second precision, so a reused number whose new leader started in the same second is not
told apart. A holder file without `starts` (written before this change) is checked against the second it was written.
Clone records are looked up under the current mirror id only; a record under an older id does not hide a cut-off clone
from `recover`, which then empties it as an unrecorded clone.

---

## 7. Watchers: from GitHub issue to merged code

A watcher checks GitHub on an interval and starts runs. Sources: issues with a label, review
comments on the Foundry's pull requests, a red build, or a schedule.

```mermaid
flowchart TD
  I[Issue gets the build label] --> P{New batch?}
  P -->|yes| QF[epic-questions: ask what only the owner can decide]
  QF -->|questions| NI[Label: needs info]
  NI -->|answer or /defaults| D
  QF -->|no questions| D
  P -->|no| D{Depends on open stories?}
  D -->|yes| WAIT[Waits; the app says for what]
  D -->|no| S[Start a run of the flow]
  S --> R{Result}
  R -->|succeeded| DONE[Label: done; issue closed when merged]
  R -->|waiting for a person| WA[Label: waiting; shown under Your turn]
  R -->|paused: limit, sign-out, code area| CONT[Continues by itself]
  R -->|failed| ERR[Label: error; comment explains]
  WA -->|/approve, /reject| S
  CONT --> S
```

What a watcher takes care of:

- **Labels as status.** One label is set by people (the trigger). The Foundry sets the others:
  working, done, needs info, waiting, error. At every check the labels are compared with the
  newest run and corrected.
- **Dependencies.** `Depends on` / `Blocked by` in the issue text, by number or by title. A
  story waits until what it depends on is done.
- **Answers on GitHub.** A reply to questions, `/defaults`, `/approve` and `/reject` continue
  the run.
- **GitHub lags.** Before starting anything a second time, the watcher asks GitHub for that one
  issue again.
- **A status comment** on the issue that is edited in place, not a new comment each time.
- **Tidying:** closed issues lose their status labels; runs that wait for a person end when
  their issue is closed.
- **Issue states.** At every check an issues watcher stores whether each issue with an
  unfinished run (failed, stopped, waiting or cancelled, any flow, any age) is open or closed
  (`src/issue-states.ts`). Issues in the open list of the check are stored as open without
  asking GitHub; the rest go in one batched `gh api graphql` call (more than 500 are sent in
  sequential chunks). If the call fails, nothing changes, `failedAt` is set and the watcher
  shows the error `checking closed issues: …`. `knownIssueState(repo, issue)` answers `open`,
  `closed`, `unknown` or `undefined` (no enabled issues watcher). Nothing a user sees uses it yet.
- **Red base branch (#742).** `src/red-base.ts` keeps one state per repository and branch in
  `red-base.json`. Its decisions are pure: `judgeStops` (two stops on one commit with the same
  failing tests, or one clean stop), `advance` (a green on the head clears; a green on an older
  commit does not), `stoppedOnRed` and `newEvidence` (a stop covered by a moved `cleared` state is
  no new evidence). The green rule uses `BASE_GREEN`, the last line of a clean baseline run of the
  same branch; greens come from all runs of the repository, one run per flow, not collapsed by
  issue. `checkRed` runs inside `inOrder` for the repository and branch. It writes a `pending`
  entry before it creates the fix story, so a crash after the create finds the story by its marker
  and does not make a second one. A search that fails, or a search cut before `pending.at`, makes
  nothing and sets `problem`. A head read happens only when nothing is held and a stop is not yet
  covered by the stored state. `FACTORY_RED_BASE` (`redBaseEnv`, at most 64,000 characters) gives the
  baseline step the state, so the gate in `tools/baseline-tests` (`known-red`) stops a held run
  before the test command. Test names reach GitHub only after `redactText`. The step `release_gate` of
  `release-daily` gets the same variable (plus `problem`, the reason the watcher made no story): `tools/release-gate`
  (`src/release/gate.ts`) holds the release while the record is red for the commit being released, or while the
  newest completed CI run of a workflow on develop failed (`story ci-last`, `src/stories/ci-last.ts`; runs of `pull_request*` events are skipped before the newest run of each workflow is picked, #1868). It files one
  fix story per red check and commit (marker search over all issues first) and prints `FIX_STORY:` lines, which the
  engine turns into `release-held` repair-log lines (`releaseHeldRepairs`, keyed by repo, branch, check and commit).

![The Watchers page in the Admin view (Administration → Watchers)](images/watchers.png)

---

## 8. The two pipelines

**Gitflow pipeline (default)** — one label, one flow, a person only for risky plans:

```mermaid
flowchart LR
  T[pull ticket] --> BR[feature branch] --> BT[tests before the change]
  BT --> PL[plan] --> PR[plan review] --> SZ{too big?}
  SZ -->|yes| SP[split into issues]
  SZ -->|no| RK{risk > 75?}
  RK -->|yes| AP[person approves]
  RK -->|no| CA
  AP --> CA[claim code areas] --> IM[implement] --> TS[tests + fix loop]
  TS --> RV[review 1, and 2 if risky] --> DO[docs] --> CM[commit + push]
  CM --> MD[merge into develop] --> TD[tests on develop] --> RP[report]
  TD -->|red| RD["give up develop, move the merge<br/>onto the feature branch, fix there"] --> MD
```

- **Risk score 0–100** from the plan. Above 75: a person approves, and the plan is revised after
  review (`revise_above_risk`). A second code review is off by default (`review_twice_above_risk`).
- **The risky review settles** (#1327). A story that touches a risky area runs `risky_check`, then the Codex
  `reliability_review`, and fixes in `risky_round` (two rounds for the run; then the owner is asked, #1896). A loop in which each fix finds a deeper
  edge case never ends, so the rules are fixed: round 1 lists all findings at once, each with a severity and a scope
  (`[changed]` for the behaviour the change adds or changes, `[untouched]` for other code). A later round gets the
  findings of the earlier ones in its prompt (the output of `risky_round`) and only checks that each is fixed and that
  the fixes broke nothing; it may add a finding only when a fix caused it (`[caused by fix]`). Only a `[high]` finding
  of the changed behaviour blocks (`BLOCKING_HIGH_FINDING` in `scripts/build-flows.mjs`); the rest never block. The
  tool `tools/risky-findings.mjs` keeps the findings of every round in `reliability-findings.json` in the run folder
  (`record` in `risky_round`, `settle` in `risky_approve`). When the review approves, `risky_approve` makes one
  follow-up story for the run (`story create`, no `Factory_go` label) with the points that did not block, and prints
  how many findings were fixed, how many went to the follow-up and what the review loop cost (from `run.json`). The
  hotfix recheck (`reliability_review_back`) keeps the old rule: a `[medium]` finding blocks there.
- **Size limit** (default 15 files, 800 lines). Over it, the story is split into smaller issues;
  a low-risk split happens by itself.
- **Develop turn** (`issue-gitflow`). The merge into `develop` and its test hold the `@develop`
  lock (`tools/area-lock`) only while they run. If the tests on the merge fail, `red_develop`
  releases the lock first: the merge result is carried onto the feature branch as a merge commit
  (`git commit-tree`, parents: the feature tip and the develop tip the run merged), pushed there,
  and only then is the lock released. `fix_develop` and `commit_develop_fix` work on the feature
  branch, which is pushed before `merge_develop` runs again. A written decision (`red-decision`,
  one per tested merge commit) counts the test runs and the fixes, so a repeated step reads it
  instead of counting again. After the 2 fixes, the next red goes to `wait_develop_move` (#1972), which
  polls the remote `develop` (`tools/develop-move-wait.mjs`) in visits of at most 25 minutes until a new
  commit or the saved deadline, then `merge_develop` runs again; one last fix (`fix_develop_extra`, the planner's
  model) follows a red after that. A resume by a person writes the `person-resume` note (`src/engine/person-resume.ts`),
  and the decision reads it to start the count again. `merge_develop` shows the wait as `area_lock` with the `@develop`
  holder, which the UI words as "waiting for develop". The hotfix path (`merge_back`, `fix_back`)
  keeps the lock through its fixes: there is no feature branch to carry the fix.
- **Affected tests** (`quick_test_cmd: auto`, `tools/affected-tests.mjs`). Before the merge, a story
  runs the tests its change affects (vitest, jest, pytest), and all of them when in doubt.
  `test_develop` always runs the full suite.
- **Batched merges** (`merge_batch_size`, `tools/develop-batch.mjs`). The run that has the develop turn
  stacks the waiting stories on its own merge, tests the result once and pushes exactly that commit.
  A failing batch is halved until the story that breaks it is found.
- Supporting flows: `epic-questions` (questions up front) and `release-daily` (the daily pull
  request from `develop` to `main`).

**Human-in-the-loop pipeline** — for teams that want a person at each stage:
`issue-plan` (plan, person approves) → `issue-code-daily` (code on the day's branch) →
`daily-pr` (one pull request per day).

For the same plan and commit, both pipelines lock the same skills; see [The skill path](#the-skill-path).

A flow that a watcher uses cannot be deleted.

---

## 9. Branches: gitflow

```mermaid
gitGraph
  commit id: "main"
  branch develop
  checkout develop
  commit id: "start"
  branch feature/12
  commit id: "story 12"
  checkout develop
  merge feature/12
  branch feature/13
  commit id: "story 13"
  checkout develop
  merge feature/13
  checkout main
  merge develop id: "daily release"
  branch hotfix
  commit id: "urgent fix"
  checkout main
  merge hotfix
  checkout develop
  merge main id: "take the fix"
```

- Every story: a `feature/…` branch from `develop`, merged back into `develop` as soon as it is
  finished. The tests run on the merge result; conflicts are resolved by an agent and judged by
  the tests.
- Once a day: one pull request from `develop` to `main`, merged by a person.
- Urgent fixes: on `main`, then `main` is merged into `develop`. The hotfix path of `issue-gitflow`
  does this for bug stories; it is off until an admin switches on Hotfixes.
- `main` is protected: runs and agents cannot push to it.

---

## 10. What happens next

One module (`src/next-step.ts`) turns the state of a story or run into one record: **who** acts
next (you, the Foundry, another story, GitHub), **what** they do, **why**, **where** to do it,
and since when. Everything that shows status uses that record:

- **Your turn** — only the items where *you* are next, one button each, sorted by how much work
  they unblock. In the Admin view it is part of **Today** (`#/home`; the old `#/your-turn` is an alias).
- **The board** — every story of a repository in columns.
- **The health chip** — problems of the Foundry itself. The **Health** chip in the top bar of the admin
  display turns red on a problem and opens the health line above the page; Today lists the problems.
- **Since you last looked**, notifications, the status comment on GitHub, and the run page.

Rules of the module: name the root cause (if A waits for B and B waits for you, A says so);
say "nothing — it continues by itself" when that is true; use one vocabulary
(`src/words.ts`); explain errors as *what happened, why, what you can do* (`src/errors.ts`).

![The board: every story of a repository and why it is where it is](images/board.png)

---

## 11. Accounts, roles and repositories

- **Sign-in is required** for the web interface. The first account is the admin.
- **Passwords.** A password has 12 to 200 characters and is not on a short list of common ones
  (`common-passwords.ts`). An admin's **reset** removes the hash, ends the sessions and stores a
  24-hour one-time link (only its SHA-256 is kept). Wrong tries are throttled in memory
  (`sign-in-throttle.ts`), not in `users.json`: one counter per e-mail (shared by sign-in and Change
  password) and one per client address. A try is counted before the slow check, so tries that arrive
  together cannot pass the limit; it is given back when the password was right. Entries of stored
  accounts are never dropped for room. A restart clears waits and locks.
- **Two roles.** An **admin** makes flows, watchers and settings and sees everything. A **user**
  runs the flows an admin published, on their own repositories, and sees only their own runs —
  no costs, no setup. Each role has its own display (`/` for admins, `/user/` for users); the
  server still decides what a call may do.
- **Service accounts** (#866; `src/auth/service-accounts.ts`, `src/server/service-requests.ts`, `src/server/api-service-accounts.ts`). A `kind: "service"` record in `users.json`, with role `user`, no password, link, provider source, workspace, break-glass mark or view, and the reserved e-mail `<id>@service.invalid`. Its `scope` holds rule keys (`GET runs`), at most 200. `Authorization: Bearer scf_svc_…` is read only on a loopback connection, before the auth routes; the public sign-in routes refuse a bearer with 403. The token is 32 random bytes. Only its SHA-256 is stored (`token.id`). `token.used` is set on each live request, under the auth lock, and the token ends 30 days after the later of `created` and `used` (`tokenExpires`). A revoked or expired token is still found by its hash, so a refusal can name the account. Each bearer request writes one `service-request` line before its handler runs, under the same lock; if the line cannot be written, the request answers 503 with `Retry-After: 1`. An unknown token is audited as `anonymous`. The scope check (`serviceAllows`) runs on every request, and on each recheck of an open event stream (`serviceStillAllowed`), so a removed route or a revoke ends the stream. `NEVER_GRANTED` is checked when a scope is saved and on every request.
- **Data classes** (#869; `src/server/data-classes.ts`, `dataClassOf` in `src/server/permissions.ts`). Each rule has one class: `inbox`, `summary`, `log`, `diff`, `admin` or `secret`. `secret` is derived from `NEVER_GRANTED`, so the two cannot drift apart. The other classes are listed by rule key in `CLASS_KEYS`, and the inbox class is also matched by path family (`changes`, `refinement`, `help`). A scope entry `class:<name>` is accepted for the grantable classes, only for GET rules; `serviceAllows` checks it after the exact key. `secret` and unknown classes are refused by `checkScopeShape`. A test fails when a rule has no class.
- **Closed repositories** (`services: "none"`, `closedToServices` in `src/auth/repo-settings.ts`). `checkServiceRepos` in `src/server/service-requests.ts` runs after `authorize()` and again on each stream recheck. It checks, in order: the objects a request names (`repo` query, `runs/:id`, `repos/:id`, `admin/repos/:id`, sessions), Ask Foundry (closed while any repository is closed), admin-only routes that name no object (open only for the routes in `REPO_FREE`), and list routes that could include a closed repository (`Scheduler.repoOf` and `queuedRepos` in `src/queue/scheduler.ts` give the repository of a run). A refusal is a 403 with a `service-request` audit line; a failure to read the repositories answers 500.
- **Published flows.** An admin decides per flow which variables a user may fill in, which are
  shown read-only and which stay hidden.
- **Repositories per user**, each with its own way of signing in. Tokens are stored encrypted,
  with the key in the macOS Keychain; they never appear in API answers, logs or agent
  environments.
- **Runs sign in with the repository's token.** `executeStep()` asks `stepRepoAccess()`
  (`src/engine/repo-access.ts`) when a shell step has `repo_access` (or is the old by-name
  refinement grant). The lookup happens when the step starts. `repoTokenEnv()` puts the token in
  the step's environment only: `GH_TOKEN`, an empty `gh` folder, and git config entries added
  after the engine's `core.hooksPath` (an empty `credential.helper`, a helper for the repository's
  host that prints the name and token from the environment, no extra header), https only, no
  prompt. A refusal ends the run (`Engine.accessFailed` skips `on_failure`).
  A **deploy key** step gets `<runDir>/sign-in/` (0700) with `key` (0600, via `sshKeyEnv()`), a
  `holder` note (pid and start time) and a `gh` stand-in that leaves a marker and fails with a
  fixed sentence; `repoKeyEnv()` sets ssh-only git, no agent and no `GH_TOKEN`, and the marker
  fails the step after it ends, whatever the script did with the exit code. A **GitHub App** step
  asks `appTokenAccess()` for a fresh token limited to the repository (never cached), used like a
  token; a refusal after its expiry gives the one-hour sentence. A step that holds a credential
  runs in its own process group, killed when the step ends. The folder is removed (key first, one
  chmod retry, a link removed as a link) in the step's `finally`, in `finish()`, in
  `cancelWaitingRun()`, at the start of `drive()` and by `sweepSignInDirs()` at server start,
  which keeps a folder only while its holder's pid runs with the recorded start time. Removal
  fails closed: a folder that stays fails the step or the resume (`SIGN_IN_NOT_REMOVED`).
  Limits: the `gh` stand-in catches `gh` by name only, and a process that leaves its group is not stopped.
- **Runs that never use the machine's login.** `stepIsolated()` (`src/engine/isolation.ts`) is true for
  every run with a user owner and for an admin's run on a repository with a stored sign-in
  (`hasStoredSignIn()`), and fails closed (unknown owner, unreadable file). It is asked per step from the
  scope's `github_repo`. For such a step `isolationEnv()` removes every token variable (`tokenVarNames()`,
  the bot's own included), gives `gh` an empty folder of its own, `GIT_CONFIG_GLOBAL=/dev/null`, no system
  config, no ssh agent or `GIT_SSH`, https and file only, no prompts, `user.useConfigOnly` and a credential
  helper reset (appended after the engine's own `GIT_CONFIG_*` entries, so `core.hooksPath` stays), and sets
  the commit name from `commitIdentity()` (bot name and e-mail from Settings, field by field, else
  `getUser(owner)`). With no identity the step is refused (`NO_COMMIT_IDENTITY`). `engine.botEnv()` gives the
  bot's token and name once per run, only to shell steps that keep the machine's login; it is fetched up
  front only when the flow has a shell or sub-flow step (`flowUsesBot()` in `src/engine/runner.ts`).
  Agent steps (#635) never get the token, in any run: `runOn` (`src/agents/run.ts`) builds their env as
  `botIdentityEnv()` (the bot's name and e-mail, `src/engine/guards.ts`), then `agent_env`, then
  `agentNoSignInEnv()`, which removes every token variable, the ssh variables and `GIT_CONFIG_PARAMETERS`,
  sets an empty `gh` folder, no prompts, `GIT_ALLOW_PROTOCOL=file` and a credential helper reset.
  `agentNoSignInEnv()` leaves `GIT_CONFIG_GLOBAL` alone, so an admin's agent on the machine's HOME keeps the
  machine's global git config. An isolated step adds `isolationEnv()` on top, with `file` replacing
  `https:file`. The clean Codex folder of an admin run adds `GIT_ALLOW_PROTOCOL=file` on top of
  `noMachineSignIn()` (`src/agents/codex-home.ts`). `nextConfigIndex()` picks the index of the appended
  `GIT_CONFIG_*` entries: a bad `GIT_CONFIG_COUNT` from `agent_env` is replaced by the number of contiguous
  keys, so the helper reset is always read. The broker's credential ceiling for `repo_ops` is
  `repoCredential` in the tool profile (`machine` or `repository`); the agent's own `credential` is `none`.
  This is the environment only, the same limit as above: in an admin run without an OS sandbox an agent
  can still reach the machine's keychain or `~/.config/gh`.
  In agent steps `agentEnv(spec, true)` ignores `ISOLATED_AGENT_ENV` names, Claude agents are always isolated
  (`--strict-mcp-config`), and a token variable is never an anthropic-compatible provider key. Since #304
  and #305 a user's run is also held by an OS sandbox profile (`os-sandbox.ts`); its agent steps get their
  own agent folders in the run folder and sign in by a token variable only (`src/agents/boxed.ts`).
- **Codex sessions belong to a Codex folder.** Each Codex step records `codexHome` (`codex_home` in
  `state.steps` and in the template context): `run` for the run's own folder, or `personal:` plus 12 hex
  digits of the path (never the path). `codexHomeId()` and `codexResumeRefusal()` are in
  `src/agents/codex-home.ts`. A step with `resume:` starts a new session, and logs why, when the recorded
  folder differs from its own or none was recorded (a record from before #420), so it never asks Codex for
  a session that folder does not hold.
- **Codex isolation (#421).** `codexIsolationMode()` picks `private` (a local model or a `CODEX_API_KEY`
  the step sees: `CODEX_HOME=<runDir>/home/.codex`, made 0700 by `privateCodexHome()`; a failure refuses the
  step), `ignore-config` (a Codex login: `--ignore-user-config`) or `off`. Boxed steps get no mode.
  `codexExecFlags()` probes `codex exec --help` or `exec resume --help` per command form (cached 10 min);
  a CLI without the flag turns `ignore-config` into `unsupported`: no flag, a `!` log line, the step runs.
  The Foundry assumes this CLI contract: the flag skips `config.toml` only, the sign-in stays in
  `CODEX_HOME`, and rules are separate (`--ignore-rules` is never passed). `fake-codex.mjs` models exactly
  this. Not yet checked on a real CLI: whether `exec resume` lists the flag, and whether a private
  `CODEX_HOME` hides personal skills kept outside it.
  The skill payload path (`skillSession()`, `withSkillPayload()`, `skillsRecord()`) is shared by both agents (#422): a lock with skills forces Codex isolation, and `unsupported` refuses it.
  Limits of the macOS profile (Linux uses `bwrap`, see "Sandbox on Linux"): `sandbox-exec` is deprecated; the token is visible to the agent's shell tool; the
  lock and hooks folders can be read; a Codex read-only step is held by the outer profile only; Docker
  steps are held by the container; with `sandbox.user_runs: off` nothing is held; the push hook does not
  run in a Docker step.
- **Evaluation limits (#534).** `src/engine/eval-limits.ts` holds one process-wide limit, unset by default, that a later evaluation command sets for untrusted skills. It adds three things to every sandboxed step: outbound TCP only to `*:<port>` or `localhost:<port>` entries (the profile denies `remote ip "*:*"`, then allows each `remote tcp` entry); `denyRead` folders denied before every allow exception (made real with `deepReal`); and, for a Claude agent, `--tools` with only the allowed tools, `disableAllHooks`, and strict MCP and setting sources. Only the port is filtered because Seatbelt accepts only `*` or `localhost` as the host, so a host name is refused. Limit: the tests check the profile text and the arguments, not Seatbelt or Claude Code's enforcement.
- **Permissions are enforced on the server.** Every API route has a rule in
  `src/server/permissions.ts`, and a test fails when a route has none.
- **Blocking** an account signs it out at once, optionally stopping its work.
- An audit log records sign-ins, account changes and what signed-in people do in the web interface. Lines older than `audit.retention_days` (default 180) are removed by the server, in a chunked scan under `auth.lock`.
- **Release pull request sign-in (#1688).** `releaseSignInAccess()` (`src/engine/release-sign-in.ts`) gives only `release_pr` of the shipped `release-daily` the run owner's stored token, named by the variable `release_pr_sign_in`. It returns a token access or a refusal with a plain reason, never the App's token, and it is tier 3 in `setting-tiers.ts`. `execute.ts` skips the App's place wait for that step and reports GitHub's refusal with its own message. The release shell step (generated by `scripts/build-flows.mjs`, `RELEASE_PR_AUTHOR` and `RELEASE_PR_TAKE_OVER`) reads the token's login with `tools/story login` and the author of an open pull request with `pr-list` (the author is now in its output). A pull request by a bot is closed with `pr-close` and replaced; one by another person stops the step. A create that fails briefly counts a pull request it finds only when the token's account made it. Tests: `tests/release-sign-in*.test.ts`, `tests/release-pr-account.test.ts`; the fake `gh` records authors and closes pull requests.
- **Second factor (#1704).** `src/auth/second-factors.ts` holds the TOTP code (RFC 6238 and RFC 4648 base32, `node:crypto` only: HMAC, `randomBytes`, `timingSafeEqual`) and the store `second-factors.json` (mode 0600, catalogued as secret): one entry per account with the key, the last used time step (`lastStep`, the replay guard) and the hashed recovery codes, plus the `required` flag. Sign-in is two steps. The password step checks the password; for an account with a factor, or with `required` set, it answers `secondFactor: "code"` or `"enroll"` with a challenge (`SignInChallenges`, in memory, 5 minutes, at most 1000, no durable state). The password counters are not cleared at that step. The second step (`POST /api/session/second-factor`) takes the same locks and checks the code under `auth.lock`. Every change follows one order: check the account under the lock (its hash is the one the password step verified), write the audit line, write the state, then send the answer. A turn-off is one locked operation, so a read of `required` and the change cannot interleave. For a sign-in the order is: save the session, use the code up, then send the cookie. If the code cannot be used up (a failed write, or the code was used already), the new session is revoked and no cookie is sent. Once the code is used up, the cookie is the only step left, so the sign-in stands even if the lock cannot be released; that failure is logged. Wrong codes use the password throttles (`accounts` with lock, `clients` without). Limit: a stop between the two steps loses the challenge, and the user types the password again.

---

## 12. Safety

| Risk | Measure |
|---|---|
| An agent pushes to `main` | Protected branches: git pushes to them are refused during runs |
| A secret is pushed | A secret scan blocks the push |
| A change touches things it should not | `forbidden_paths`, and a guard step after coding |
| A risky plan is built unseen | The risk gate: a person approves above the threshold |
| Runaway cost or loops | Budgets per run and per day (optional), `max_visits`, timeouts |
| Commands with text from an issue | Issue text and step output travel as environment variables only |
| A reviewer changes code | Reviewers get read-only tools |
| Untrusted test commands | Optional sandbox: Claude Code's sandbox or Docker |
| An untrusted skill is evaluated | Evaluation limits (`eval-limits.ts`): outbound TCP to listed ports only, listed folders unreadable, and a Claude agent with only the listed tools and no hooks |
| A candidate skill's scenarios run an agent | `score --agent` (`src/skill-eval/`): each arm in its own temporary data folder, a user's run (no GitHub token, empty `gh` folder, strict MCP, short environment, only the model key), the evaluation limit, and cleanup on every exit; the outbound network is limited to a port, not a host |
| A run acts with the admin's GitHub login | User runs, and admin runs on a repository with a stored sign-in, get no token, an empty `gh` folder, no machine git settings or ssh, and the bot or owner's commit name; environment only, not an OS sandbox |
| An admin looks at a user's display unseen, or changes things through it | "View as user": an audit line (`view-as`) per start, written first (no line, no view); `as=` only on `GET`, only with a running view for that user, answered by the user's own rules and cut-down views; views in memory only, 30 minutes, keyed by a hash of the session, never the token |
| Someone reads another person's Ask Foundry conversation | Conversations are read and changed by their owner only; another account's id answers like an unknown one, an admin has no extra access, and "View as user" shows none |
| The help assistant is talked into doing something | A help turn has no tools, no MCP servers and no token; the server keeps only checked text and fixed pages from its answer, and the only actions are those on the server's own list, each bound to something the asker may act on. Each needs the person's press, unless an administrator switched on `help.act_alone` (see the [threat model](THREAT_MODEL.md)) |
| A sandboxed run's security learning reads other runs or writes the store | The step never names a runs folder or the store. It writes a request file into its own folder (`FACTORY_SECURITY_LEARN_REQUESTS`, `src/engine/security-requests.ts`); the engine does the store work for the run's own workspace, with strict, size-capped requests (rule keys, the run's own branch, a PR address checked by its URL pattern), a 60-second limit per request and no HTTP route or token. The sandbox profile gets no new read or write rule for the runs folders or the store |
| Someone else on the network | Listens on this machine only, unless set otherwise |
| Private data in a public place | Paths and titles are filtered from what leaves the server unasked |

---

## 13. Data on disk

Everything is in the data folder (`~/.spaghetti-code-foundry`):

| File or folder | Content |
|---|---|
| `config.yaml` | Settings and watchers |
| `runs/<run-id>/` | `run.json`, step logs, transcripts, the workspace, `evidence.jsonl` (the events of the run), `evidence.json` (the manifest of a run that ended), `evidence.diff`, `evidence.incomplete` (a mark: the events are not whole) |
| `workspaces/<id>/runs/<run-id>/` | The runs of a workspace other than `default`, same layout as `runs/` (#824) |
| `queue.json` | Queued jobs |
| `locks/` | Code-area and run locks (`default`) |
| `workspaces/<id>/locks/` | Code-area and run locks of a workspace other than `default` (#824) |
| `workspaces/<id>/skills/` | The administrator skills of a workspace other than `default` (#825); `skills/` in the data folder is the one of `default` |
| `users.json`, `sessions.json` | Accounts and sign-in sessions |
| `notifications.json` | What was already notified |
| `feed.json` | The change feed (#868, `version: 1`): the last `seq`, the `floor` below which a cursor gets `reset`, the snapshot of the fingerprints of runs, repositories, change requests and Your-turn items (kind, id, owner, workspace; no detail), and the kept changes. Written with a temporary file and a rename, mode 0600 (`src/server/feed.ts`) |
| `notices.json` | The notices for programs (#871, `version: 1`): the last `seq`, the `floor` below which a cursor gets `reset`, and the notices of the last 7 days (kind, title, text, item key, run id, link, and `ref`, a sha256 of the source so one thing is never stored twice). Title, text and link are redacted when stored. Written with a temporary file and a rename, mode 0600 (`src/notices.ts`, `src/server/notices.ts`) |
| `metrics-share.json` | The metrics push (#889, `version: 1`): the random install id, the `endpoint` it was posted to, `activeSince`, `posted`, the day entries (accepted time, tries, next try; newest 7 days), the deletes still to send, and the last answer of the receiver. Written with a temporary file and a rename, mode 0600; a broken file is never overwritten (`src/metrics-share/state.ts`) |
| `metrics-share.lock` | The lock of the push, held by the server's tick and by `scf metrics send`. Never waited for; a lock not renewed for longer than the timeout plus 60 s is taken over (`withShareLock`) |
| `help.json` | The Ask Foundry conversations of every account (mode 0600) |
| `help-stats.json` | The Ask Foundry quality numbers: one row per UTC day of counts and latency buckets, no account or text (`src/help/telemetry.ts`) |
| `telemetry/` | `events-YYYY-MM-DD.jsonl`, one value-free lifecycle event per line per UTC day (0700 folder, 0600 files); old days are removed after `telemetry.keep_days` (`src/telemetry/`) |
| `red-base.json` | The red base branch state (`version: 1`): per repository and branch, the failing tests of the red commit, the prior commits, the fix story and a `pending` entry. Written in one synchronous step with a rename, so another repository's entry is kept. Only a missing file is no state: a file that cannot be read, parsed or checked (version, shape, a repository entry that is not a map) stops the check and the write, and is left as it is. The readers that never throw (`readRed`, `redBranchOf`, `redUnsure`) read it as no state (`src/red-base.ts`) |
| `ci-watch.json` | The GitHub CI state (`version: 1`), keyed by repository: per workflow the red branches, the streak's first run, the branches a story names, the story (or a `pending` create or a `closing` entry), the time of the last read and any problem. Written in one synchronous step with a temporary file and a rename, so another repository's entry is kept; a file that cannot be read stops the check and is never overwritten (`src/ci-watch.ts`) |
| `issue-states/` | One file per watched repository: open or closed for each issue with an unfinished run |
| `issue-lists/` | One file per watched repository: the last full issue list read by the watchers (number, title, state, labels, links, dependencies; no issue text), with `readAt` and `cut`. Written atomically; removed when no watcher is left for the repository |
| `self-update.json` | The self-update record: `pending` (an install not confirmed yet), `tested`, `retry` (a staging failure waiting for the next try: commit, tries, time, and the optional `stage` (`setup`, `install`, `build` or `test`; no `stage` means the tests of older records) and `mixed`), `failed` (with `tries` and the failing `tests` after the last try, the optional `setup` and `mixed` flags), `updated`, `reports` (up to 20 commits given up after three tries with the last one failing in the tests, each kept until its bug story exists, with `mixed`, `errors`, `nextAt` and the `story` once filed), `underLoad` (the last commit whose failing tests passed when run again alone, with their names; `src/self-update-rerun.ts`, which uses `tools/load-check.mjs`) |
| `flows/` | Your own flows (repository flows live in `<repo>/.claude-factory/flows`) |
| `help-alone.json` | Which runs and stories Ask Foundry acted on without a press |
| `help-holds.json` | The Ask Foundry holds (#1646, `version: 1`): per model call its owner, message, reserved cost, `at` and `until`, and a `settle` with the day and the usage once it is known (`src/help/hold-file.ts`) |
| `help-self-heal-spend.json` | What each self-healing investigation spent per UTC day (`days`) and what its running call may still cost (`pendingUsd`), keyed like `help-self-heal.json` (`version: 1`; `src/help/self-heal.ts`) |
| `quarantine.json` | Tests quarantined for failing only on a busy machine (per workspace) |
| `reliability-week.json`, `reliability-alerts.json` | The weekly reliability report, and the urgent alerts already sent or still being sent |
| `backup-state.json` | The last backup and restore drill, and the backup files this install made |
| `install.json`, `other-install.json`, `handover.json` | The install id, another install that was seen, and the file that retires the old computer |
| `import-pause.json`, `redo-list.json` | An import that waits for its confirmation, and what to set up again after it |

A save of `config.yaml` edits the file text in place (`src/config-edit.ts`, `editConfigText` in `src/config.ts`): comments and key order stay, only the changed keys are written, and the result is parsed again before it is written. The settings and watcher reads send `X-Config-Version`, the sha256 of the file text; a `PUT /api/config` with a stale version gets 409.

The audit lines of a save come from the diff of the parsed configs before and after (`configChanges` in `src/auth/audit-changes.ts`): one line per changed leaf, with the watchers matched by id. `MASKED_KEYS` there is the one list of settings that say only "changed"; a value is rendered and cut to 80 characters. `auditActions` (`src/auth/audit.ts`) writes all lines of one save under one lock. The Slack webhook never leaves the server: `configView` (`src/server/config-view.ts`) answers `notify.slack_webhook_set`, and `withStoredWebhook` keeps the stored value when a save leaves the key out.

Run ids are timestamps, so folders sort by time. Old workspaces are removed by `scf clean`.

### Secret file worker (#2040)

On systems without the macOS Keychain the saved secrets are in `secrets.json` (see `docs/THREAT_MODEL.md`). The async calls of `src/credentials/keychain.ts` (`hasItemAsync`, `findItemAsync`, `addItemAsync`, `deleteItemAsync`, `findKeyAsync`) run one whole operation (`has`, `find`, `add` or `remove`) in a worker thread, so a slow disk or a large file does not hold up unrelated requests and timers.

- **Two modes, chosen once.** `secretFileWorkerMode()` (`src/credentials/secret-file-runner.ts`) is `worker` when `secret-file-worker.js` exists beside the runner, which is the built `dist/` code. Under vitest the source files have no `.js` sibling, so the mode is `in-process`. Only in `worker` mode does `src/credentials/secret-file.ts` register `runAsync`. Without it the async calls keep the older path: `lockAsync` waits for `auth.lock` without blocking, and the read and write run on the server thread.
- **The worker** (`src/credentials/secret-file-worker.ts`) takes `auth.lock` itself with `withAuthLock`, so only the worker waits for it. It then calls `fileHas`, `fileFind`, `fileAdd` or `fileRemove` and posts back the value or the error. The thread is unref'd, and it answers one message and ends. The data folder comes from `workerData`.
- **One at a time.** The main thread keeps one queue. The next worker starts only after the previous one has exited and its locks are cleaned. So the process never has two workers in the vault at once.
- **Time limit.** `WORKER_LIMIT_MS` (30 s), or the caller's `timeoutMs`, covers the queue wait, the worker start, the lock wait and the work. Its timer stays referenced until the call settles.
  - A timeout while the operation runs settles as unconfirmed: `KeyWriteUnconfirmed` for an add, `KeyRemoveUnconfirmed` for a removal, `KeyError("failed")` for a read. The worker is terminated.
  - A timeout while the operation still waits in the queue rejects with `KeyError("failed")`. Nothing ran.
  - A write that is cut after its rename may already be committed. That is what "unconfirmed" means.
- **Errors.** The worker sends a `KeyError` as its code and fixed message, and a `StoreError` as its kind, file and fixed detail. `decodeError` rebuilds them on the main thread. Any other error becomes `KeyError("failed")` with fixed text. A malformed or missing answer, or a worker that exits without answering, is an unconfirmed write or removal.
- **No secret in a side channel.** The value of an `add` travels only in the `postMessage` to the worker. It is never in `workerData`, an error, a log line or a test name.
- **Lock ownership across threads.** A worker thread has the pid of its process, so a pid file cannot tell the main thread's lock from the worker's. The design relies on two facts:
  1. The main thread takes `auth.lock` (and the move lock) only inside synchronous code. When a worker's `exit` event runs, the main thread holds no lock.
  2. The queue starts the next worker only after that exit and its cleanup.
  So when a worker exits without saying it is done, the main thread calls `releaseLockIfOurs` (`src/home-migrate.ts`) for `auth.lock` and the home lock. It removes a lock only when its pid file names this process, and the remaining lock can only be the worker's. A lock of another process, or one without a pid file, stays.
- **Test hooks.** `setSecretFileWorkerLimitForTests` and `secretFileWorkerStartsForTests` throw outside a test run.
- **Tests.** `tests/secret-file-runner.test.ts` (unit: the mode, the error codec, `parseFileOp`, `releaseLockIfOurs`, the hooks). `tests/secret-file-worker.test.ts` with `tests/fixtures/secret-file-worker-driver.mjs` run the built `dist/` modules: the add, find, has and remove round trip, the `wrong-key`, `no-key` and `not-json` errors, the add and remove timeouts, the queue order, and a FIFO `secrets.json`. The FIFO case starts `findItemAsync` while the main thread keeps running timers and `setImmediate` ticks, then writes the vault into the FIFO.

### Sharing answer (#887)

Each person account has `metricsSharing: { answer, changed }` in `users.json`; no field means `unasked`, and
a service account never has one (the file fails to load if it does). `setMetricsSharing` (`users.ts`) opens the
audit log before it writes and adds one `settings-change` line; the same answer writes nothing. The admin
setting `metrics_sharing.allowed` is audited like the other settings, but a save of it fails when the log
cannot be written (`api-admin.ts`). `sharingAnswer` and `sharingAccounts()` (`metrics-share/sources.ts`) are
the only readers: sharing off or an unreadable `config.yaml` means no account counts. The UI keeps one store
(`ui/metrics-sharing.js`) for the Today item and the Account settings switch.

### Shared metrics (#893)

`src/metrics-share/` builds the daily report. The server pushes it (see the push below) and
`scf metrics preview` prints it; nothing else sends it.

- **Pure builder.** `shareReportFrom` (`build.ts`) turns the inputs into a report and reads no files.
  `buildShareReport(day, accountIds, deps)` (`sources.ts`) reads the runs, the outcome measures
  (`src/outcomes.ts`, `issueToPrTimes`), the `issue.split` usage events and the watcher sources
  (`config.yaml` and `repo-watchers.json`, a `config.yaml` id wins). Each run is reduced on its own to a few
  facts; the trimmed `run.json` copy holds no task, step output, paths or answers.
- **Schema.** `report.ts` has a zod schema with `.strict()` on every object and a `version`. It has no free
  text. Flow, step and model names are kept only from fixed lists (built-in flows and steps, known models);
  anything else is `custom`, and a step with no model is `default`. A test checks the lists against
  `flows/*.yaml`, the price table and the watcher sources.
- **Owner rule.** Only runs owned by the given accounts count. A run without an owner, a refinement run and a
  local test never count. Runs started count by start time; splits and question stops by their own time.
- **Absent versus zero.** A measure with no source is left out of the report. A `0` means the evidence was
  readable and recorded none.
- **Evidence limits.** Evidence files are read with a size limit and never through a link. An oversized,
  linked or unreadable file adds nothing.
- **Install id.** Placeholder (32 zeros, `NO_INSTALL`) while the install has no stored id; the preview uses the
  stored one (`peekInstall`) once the push has one.

### Push to the receiver (#889)

The server sends the report; nothing connects to the install. Three modules, and one network call.

- **The one call.** `push.ts` uses `node:http`/`node:https` with `agent: false` (no connection reuse). `fetch`
  is not used because it adds headers of its own. The headers are `User-Agent: spaghetti-code-foundry/<version>`,
  `Content-Type` (POST only), `Content-Length` and `Connection: close`; no cookie, no redirect. A redirect is
  an answer, not followed. Of the answer only the status and `retry_after` (an integer from 1 to 86400 in a JSON
  body of at most 4 KB) are read; a 2xx is final on its status, and the body is not read. The exchange has one
  timeout, can be aborted, and never rejects. `isShareEndpoint` (`config.ts`) is checked before every request.
- **The state.** `metrics-share.json`, see section 13. Each step that matters is saved before the next one:
  a stop, a new install id and an endpoint change go to disk before any DELETE or POST of that id. A state that
  cannot be saved is kept in memory as `pending` and nothing more is sent until it is saved.
- **Pure decisions.** `reconcile` (`pusher.ts`) turns the state, whether sharing is active and the endpoint into
  the next state, with no I/O apart from new ids. `dueDays` lists the days from today − 7 to yesterday that
  are not accepted, due, and from the start of sharing (or with a stored try). `pruneDays` drops entries and
  deletes older than 7 days. `retryWaitMs` gives 15 min doubling to 24 h, and a longer `retry_after` wins.
  `pushOne` builds the report, checks consent again right before the send, sends, and records the answer.
- **The tick.** `metricsPusher` runs once a minute (`start`, timer unref'd; `FACTORY_NO_METRICS_PUSH=1` turns it
  off, and `tests/setup.ts` sets it). A tick reads the settings and `users.json`; if either cannot be read the
  tick ends, so an unreadable file is never a yes or a no. It takes the lock, sends the deletes that are due, then
  the days. A tick that is still running is not started again. One failure per run of failures is logged with
  the fixed words in `METRICS_PUSH_WORDS`; the state of the failure is only in memory, so a restart logs once more.
- **Deletes.** A stop after a POST adds `{ install, endpoint, since, tries, nextAt }` to `deletes` (at most 100;
  a full list defers the stop, `deferred`) and then gives a new install id. The delete goes to the endpoint that
  got the POSTs, not to the one in the settings now. A delete that is not accepted is retried on the same
  schedule as a day, and dropped after 7 days.
- **Lock.** `withShareLock` creates `metrics-share.lock` with `wx` (mode 0600) and holds it while it works; the
  holder renews its time every 10 s, so a long send is never taken over. A lock older than the stale time is
  removed and taken over; a lock whose token changed is left alone. Nothing waits for it: a busy lock is a
  skipped tick, or `SEND_BUSY` for the command.
- **The command.** `scf metrics send` (`cli.ts`) runs the same `reconcile` and `pushOne` under the same lock, and
  reads the settings and the accounts again before the send. It refuses today, a day over 7 days old, a day
  already accepted and a run with nobody sharing, before anything is sent. It does not start a server. It sends only
  the one day it was given and no DELETE: a stop it records is sent by the server's next tick.

---

## 14. The server and its restarts

One process serves the web interface, runs the queue and the watchers. A supervisor notices a
new build and restarts the server — but only when no run is active. Until then it starts no new
runs and tells the user why (`Scheduler.drain()` stops queued jobs from starting; they stay in
`queue.json` for the new server). Runs that were interrupted continue after the restart.

**Self-update.** With `self_update` on, the server (`SelfUpdater`) is the one that decides: it
checks `main` of the named repository, builds and tests the new commit in a git worktree, and when
the active runs are done installs that exact commit in place (`git merge --ff-only`, `npm ci` if
the lock file changed, `npm run build`). It writes a journal first (`self-update.json`, `pending`
with phase `apply`, then `installed` with the build stamp) and exits with the restart code. The
supervisor's own code is versioned by `supervisorCode()` (`src/supervise.ts`: a hash over the built
files in `SUPERVISOR_FILES`). After an update that changed it, the server asks for one more restart
(`restartForNewSupervisor`), and the running supervisor (`selfRestart()` in `src/self-update-state.ts`
decides when it may) starts the new one as a child with the `FACTORY_SUPERVISOR_RELAY` marker. The
child says `ready` over IPC and waits for `go`; the parent then only waits for it, so the pid stays.
A child that is not ready in 30 seconds, or ends early, is stopped and the parent keeps running (exit
code 76 asks the original for a further renewal). The startup code is in `src/supervisor-start.ts`,
so changes to it count as supervisor changes. The
supervisor guards the first start after an install: it reads the journal, finishes going back
when an install was cut off, and puts the previous commit back once when the server stops or
does not confirm in time. The new server confirms with `GET /api/ready` (loopback only) after it
checked that `HEAD` and its build stamp are those of the install. `confirmStart` asks every 5 s until
the probe answers or 600 s (`MAX_HEALTH_MS`, the longest the supervisor waits) have passed; with a
guarding supervisor it also waits while the record cannot be read. Under that supervisor the server
holds its work (`holdStart`: no queued run, no watcher) while the record shows the `installed` phase,
and releases it only when the start is confirmed or nothing is left to confirm (`confirmHeldStart`,
`releaseStartHold`); the 60 s limit of the `afterListen` wait does not end this hold. The supervisor
reads an unreadable record as `"unknown"` (`StartGuard.pending`), not as healthy, and keeps watching;
once it can be read again, at least `GRACE_MS` (30 s) is left. Before the server confirms, and before
the supervisor stops it for a timeout, each takes the exclusive claim file
`self-update.json.claim-<to>-<stamp>` (`src/self-update-claim.ts`, `claimStart`); only one wins. A failed go-back is a terminal
state (`failed.backOk = false`) that a person must repair. The monitor reads the same file.

**Tests of an update without a record.** `testedBefore` (the release record) stays the first proof. With none, `self_update.tests` decides (`src/self-update.ts`, the test step): `github` asks `ChannelGh.checksPassed` (`src/self-update-channel.ts`: `gh api` reads of the commit's tree and parents, and the check runs (through the story store, `StoryStore.checks`) of the commit or of its second parent when that has the same tree; `judgeChecks` needs every check finished and green and one about tests); no answer, an error or `smoke` runs `smokeStep` (vitest on `SMOKE_TESTS`, at most 10 minutes) and a commit without vitest has only its build. `full` or an unset value keeps the whole suite. A failed short check is a failed test try with the same retries.

**Progress while starting (#1111).** Under the guarding supervisor the child gets an IPC channel (`stdio` with `ipc`). The server (`startProgress` in `src/start-progress.ts`, called from `src/cli.ts`) sends `{type:"stage", stage}` at each start-up stage (`boot`, `skills`, `plugins`, `sweep`, `sign-in`, `index`, `watchers`, `listen`, `confirm`; the server calls `onStartStage`), and `{type:"beat"}` every 5 s until the start is over. A beat comes from a timer, so a start that blocks the event loop sends none. `supervise()` reads the messages with `progressOf` (anything else counts for nothing, and the stage is checked by its form, so a newer server works under an older supervisor). It keeps only the time of the last valid message and the last stage name. Once a message has come, the start is judged by two limits, not by `healthMs`: a timeout when no message has come for `StartGuard.stallMs` (`STALL_MS`, 90 s), or when the total wait passes `maxHealthMs` (`MAX_HEALTH_MS`, 600 s). A message after the total limit does not save the start. A server that sends no progress keeps the fixed wait (`healthMs`, stretched by the load as before). The log names the stage the new version reached when it is stopped. `RESTART_CODE` and `RENEW_CODE` are unchanged. The release check (`release-daily` `verify`) writes `tested-v2/<key>` (the folder `TESTED_DIR` in `src/self-update-tests.ts`; the old `tested/` is no longer read), with `key` = `printf '%s\n%s\n' <tree> <cmd> | shasum | cut -c1-40`, as the one line `run <id>, <UTC time>, tree <sha>` only for a green run on a clean tree whose `HEAD^{tree}` did not change; self-update skips its test step only when the staged commit's tree matches that exact line form and the record's command passes `judgeTestCmd` (`src/self-update-tests.ts`): the updater's own step (alone or after `npm ci && `), or the project's configured test command (watcher `test_cmd` or `.claude-factory/config.yaml`) that runs that step once, joined only with an install or a build. `releaseRecord` gives the reason when it runs the tests. The release check also writes the record when it reuses a passed story result (the record names the original run), and every step gets the folder as `FACTORY_TESTED_DIR`.

**Warm-up start (#1110, part 1 of #1014).** `scf ui` or `scf serve` started with `FACTORY_WARM_UP=1`
and a message channel (`process.send`) first loads its config and plugins, builds the run index and
listens on its port, writing nothing to the data folder. It starts no runs, scheduler pump, watchers,
timers, services or heartbeat. While warming, `/api/ready` answers, plugin routes and every other API
route answer `503` with "the server is starting". Over the channel it sends `{ type: "stage", stage }`
(`config`, `plugins`, `index`, `listening`) and then `{ type: "ready" }` (`src/server/warm-up.ts`, the
messages only). `FACTORY_WARM_UP` and its `SCF_` copy are read once in `cli.ts` and removed from the
environment before any child starts. The writes and timers of a start are grouped in `start()`
(`src/server/server.ts`) and called in the same order as before. On `{ type: "go", port }` the server
closes the warm-up listener, reads config, queue and run index again (`scheduler.reload()` only while
the queue is held), listens on `port` and then does the skipped start-up work (`begin()`). Afterwards it
is the same as a normal start. A channel that closes before `go` ends the process with exit code 0
and nothing written. A data folder that still needs a move or repair (`dataHomePending()`, `src/home.ts`)
makes a warm-up refuse with an error, since only a normal start may move it. Warm-up is off by default;
the supervisor side that sends `go` is part 2 of #1014.

**Side-by-side start (#1112, part 3 of #1014).** A restart for a new version no longer exits first when a supervisor can start the new version beside the old one. The server (`src/restart-handover.ts`, `createRestartHandover`) drains (no new runs; the updater is stopped and the restart is held) and sends `{ type: "handover" }` over the channel. The supervisor (`src/supervise-side-by-side.ts`, called from `restartOnNewBuild` in `src/supervise.ts`) first reads `WARM_UP_VERSION` from `dist/server/warm-up.js` as text (`warmUpSupported`, never loading new code). Without the marker it does today's stop-and-start. With it, it binds port 0 to pick a free port (`freePort`), starts the new build with `FACTORY_WARM_UP=1` and the same data folder, and judges it with the progress rules of #1111 (`warmUpOverdue`: 5 s allowed before any progress, 90 s of silence, 10 minutes in all). When the new version starts, it tells the old server `{ type: "warming" }`. On `ready` it sends the old server `{ type: "stop" }`. Before it stops a failed new version, it sends the old server `{ type: "cancel" }` and waits up to 10 s for `{ type: "cancelled" }`, so a stop that was already under way is undone first. The old server answers only at a safe moment: `uncuttableRuns` is empty, `updater.busy()` is false, and no other restart holds it (`blocked` in `src/safe-restart.ts`). It then runs `beforeExit` and exits. Only then does the supervisor send `{ type: "go", port }` to the new server, which takes the port and does its normal start-up work. An older supervisor never answers the handover; the server then waits 5 s (`answerMs`) and exits with `RESTART_CODE`, as before. Failure: the new version exits, stalls, or passes its limit before `ready`; it is stopped, the supervisor sends `{ type: "stay" }`, and the old server leaves its drain and keeps serving on its port (`onStay`). The attempt is recorded as a failed start in `self-update.json`, so the calm-machine retry and "second failure blocks" rules of #1010 apply. The checkout is put back without changing files the running server loads lazily: the server loads its lazy modules before the updater starts, so a later `await import(...)` does not read new files. After `ready` only an exit or silence counts as failure; a long push or release step does not fail the update. If a put-back or the failure record cannot be written, the server reports `updates: false`: nothing more is installed until a person restarts the Foundry (`refused` in `src/safe-restart.ts` makes later health restarts wait rather than drain the queue). Tests: `tests/supervise-side-by-side.test.ts` (fake children and a real build of the handover code under `supervise()`), `tests/side-by-side-protocol.test.ts`, `tests/restart-handover.test.ts`.

**The change feed (#868).** `FeedRecorder` (`src/server/feed.ts`) takes a snapshot of what exists every 5 seconds (`feedTickMs`), 20 ms after a run ends (`kick`), and before an answer when the last snapshot is over a second old (`fresh`). A snapshot holds, per object, a fingerprint and its sides (owner, workspace, and for a change request the workspace of its architect run). `diffFeed` (`src/feed.ts`) compares it with the last one and appends one record per added, changed or removed object, with its kind, id, time, and the sides before and after. The record never holds detail. A kind whose source throws keeps its old entries, so a failed read records no false removals. Records are pruned to the last 24 hours and the newest 10,000, never above 20,000; a pruned record moves `floor` up, and a cursor below `floor` gets `reset`.

Visibility is decided when the answer is made, not when the change is recorded: `feedAnswer` shows a record when one of its sides is visible to the caller (`sideVisible`), and drops an object that still exists but is no longer readable. Turn items are the exception: their id is opaque, so their records keep the owner they left, and the owner learns the item is gone. A service account sees a kind only when its scope holds that kind's read route (`KIND_ROUTE`).

The long poll (`wait`, at most 30 s) is held in memory: a waiter is woken when a snapshot records something, and the caller's identity and scope are read again before each answer, so a revoked scope or a removed workspace does not leak a change. The response ends when the client closes.

**Restarts.** The state is saved in `feed.json`, so the sequence goes on after a restart. The Your-turn source is not trusted right after a start: the watchers have not looked yet, so the turn kind is left out of the snapshot until every watcher has checked once or two minutes have passed (`SETTLE_MS`). A `feed.json` from a newer version is read only and the feed runs in memory. A broken file starts a new feed with `reset`.

**Notices for programs (#871).** `TurnNotifier` (`src/server/notifier.ts`) hands each notice to `NoticeLog` (`src/server/notices.ts`) through its `record` callback, before it sends a macOS or Slack notice. One notice is made per fresh Your-turn item (`turn`, with the text of that item alone), per succeeded run when success notices are on (`done`) and per daily summary (`summary`). The `ref` (a sha256 of the item key and its stamp, of the run id, or of the summary day) keeps one thing from being stored twice. When the save fails, nothing is marked as told and the next check tries again; with a channel the send waits for the save. The notifier also runs with no channel, so the notices exist for programs alone. `FACTORY_NO_NOTIFY=1` turns the whole notifier off. Title, text and link go through `redactText` (`src/credentials/redact.ts`) when they are stored. The link is the public base URL (`appBase`) when it is set. `src/notices.ts` holds the record format, `appendNotices`, `pruneNotices` (7 days; the floor moves up with each dropped notice) and `noticesAnswer`, which is the same cursor rule as the change feed. The long poll is the one of the feed: held in memory, woken by `record`, and the caller's identity and scope are read again before each answer. A stop releases every waiter at once. A `notices.json` from a newer version is read only.

**Managed services (#867).** `ServiceSupervisor` (`src/services/supervisor.ts`) starts the
`services:` of `config.yaml` in `start()`, after the server listens and the watchers are synced
(`src/server/server.ts`). Before each start it checks the program (`programProblem`: absolute path
already checked at load, real path a file, executable, not inside a runs or workspaces folder; with
`public_key` the detached Ed25519 signature of `<command>.sig`, `signatureProblem`). A failed check puts the
service in state `refused` with a fixed sentence; a program that exits goes to `waiting`. Both are
retried with `nextDelay` (1 s, doubling, at most 5 min; a run of `stableMs` resets the count). The
program is started detached in its own process group with `spawn` and an argument array, never a shell.
Its environment is a fixed list of system variables, the configured `env`, `SCF_URL` and a fresh
`SCF_SERVICE_TOKEN` from `serviceToken()` (a managed service account in `services-accounts.json`, next to
`users.json`; the token is rotated on each start). `reconcileServiceTokens()` revokes what an earlier run
left. Output goes through `redactStream` with the token and the `env` values to `ServiceLog`
(`src/services/log.ts`, `<name>.log`, one `.1` file, 5 MB). Stop has two forms: `stop()` (async, on
shutdown) and `stopNow()` (synchronous, from `withServicesStopped` before a self-update or other
restart exit). The health answer carries `services` from `view()`, and `scf services` reads
`GET /api/health`.

---

## 15. The web interface

Plain JavaScript modules, no build step, no framework.

**The shell.** Every page sits in one frame (`ui/index.html` and `ui/user/index.html`, wired by `initShell` in `ui/shell.js`):

- **Top bar:** the brand, the page title, then **Search** (the command palette, `ui/palette.js`, Ctrl+K or Cmd+K), **Ask Foundry** (the Ask Foundry drawer, only when Ask Foundry is on), **+ New change** (`#/start`, `NEW_CHANGE` in `ui/ia.js`) and, in the admin display, the **Health** chip. The account menu holds the name, **Appearance** (theme, density and look, `ui/prefs.js`), **View** (Simple, Advanced, Admin; `mountViewSwitch` in `ui/view-mode.js`) and **Accessibility**.
- **Sidebar:** the repository switcher at the top (`#context`, `ui/context.js`; "All repositories" or one repository), then the five places every view shows (`SIDEBAR_MAIN`): **Today** (`#/home`), **Changes** (`#/runs`), **Ideas** (`#/refinement`), **Releases** (`#/epics`) and **Help** (`#/help`). Below a divider come the extra pages of the view (`SIDEBAR_EXTRA`): none in Simple; **My repositories** in Advanced; **Board**, **Repositories**, **Flows** and **Administration** (`#/operations`) in Admin. The links are static in the two HTML files; `showViewNav` hides the divider and the extra pages (`data-extra`) in Simple, and `ui/shell.js` marks the current link with `aria-current`. On a narrow screen the sidebar is a drawer opened with the menu button.
- **Secondary row and breadcrumb:** `subnavFor` and `resolve` of `ui/ia.js` still work on the destinations below. Administration has three labelled sections (`SECTIONS`): Operations (Overview, Problems, Trends, Watchers, Models, Dashboard), People and access (Users, All repositories, Credentials, AI accounts, Audit, Autonomy) and System (Settings, Maintenance).

**Destinations.** `DESTINATIONS` in `ui/ia.js` group the pages for the secondary row, the breadcrumb, and the active sidebar link. Their labels are the breadcrumb names, not the sidebar names. Those of the admin display:

| Place | Pages | Purpose |
|---|---|---|
| **Home** | — | What waits for you, what is running, what finished |
| **Board** | — | Where every story is |
| **Epics** | — | How far each epic is and its expected finish |
| **Refinement** | — | From a rough idea to a story |
| **Runs** | — | Every run, live log, steps and transcripts, changes |
| **Repositories** | — | Repositories and how the Foundry signs in |
| **Flows** | Flows, Library | Edit and create flows; reusable blocks |
| **Administration** | Overview, Problems, Trends, Watchers, Models, Dashboard, Users, All repositories, Credentials, AI accounts, Audit, Access report, Autonomy, Settings, Maintenance | Findings of the monitor, automation from GitHub, routing, cost, accounts, all repositories and credentials, audit log, autonomy levels with their gate and history, settings, workspace clean-up |

**User display:** destinations **Home**, **Epics**, **My runs**, **My repositories**, **Refinement**; **Start work** is the action page (`#/start`). The source is `ui/ia.js`. In the sidebar they appear as Today, Releases, Changes, My repositories and Ideas, and the action as + New change.

![A run that waits for a person's decision](images/run-waiting.png)

**Two displays.** The admin page is `ui/index.html` with `ui/app.js` (the router; the flow editor page is `ui/flow-page.js`, made by `createFlowPage`, with its header and navigator in `ui/flow-shell.js` and its pure state in `ui/flow-state.js`); the user display is `ui/user/index.html` with `ui/user/app.js`, served at `/user/` and `/user`. The user script imports only shared modules by absolute path (`/auth.js`, `/dom.js`, `/runs.js`, `/repos.js`, `/refinement.js`) and its own `/user/start.js` and `/user/runs.js` (it no longer imports `/runs.js` directly; that module is reached through `/user/runs.js`), and no admin module; a test checks this. `ui/user/runs.js` draws the Changes list of a user (`#/runs`: cards, queue, Remove) and the run page of a user (Now, Log, Steps, Changes, and the Approve/Reject dialog, Retry and Cancel); it reuses the helpers of `ui/runs.js` and `ui/next.js` and draws only the server's cut-down view. `ui/user/start.js` (the + New change page, `#/start`) imports relatively (`../api.js`, `../auth.js`, `../dom.js`, `../repos.js`) so a test can load it; in the browser these are the same module instances as the absolute ones. Both entries call `enterDisplay` in `ui/auth.js`: it signs in, and an account is sent to the display of its view in effect (`viewOf` in `ui/view-mode.js`) before any page is drawn: Admin is the page at `/`, Simple and Advanced are the user display. Simple is the user display with fewer links (`showViewNav` keeps the five sidebar places and + New change, `SIMPLE_NAV`) and pages of its own (`SIMPLE_SECTIONS`): `ui/simple.js` draws Today with My projects (`#/home`; the Today part is laid out by `ui/simple-home.js` after the person's look), the project page (`#/repos/<id>`) and Help, from the lists of `GET /api/repos`, `/api/runs` and `/api/queue`, grouped by `ui/simple-model.js`, with every word from `ui/simple-words.js`; `ui/simple-change.js` draws one change (`#/change/<id>`). A page the view does not have shows the card "This page is not in the Simple view." with **Open this in the Advanced view** (`offerFor` and `offerCard` in `ui/view-mode.js`); the address stays. The view switch is the **View** select in the account menu of both displays (`mountViewSwitch`), except in a preview. The redirect is in the browser and is for comfort only; the server enforces permissions on every call, and the scripts are plain static files.

Dialogs (`modal()` in `ui/dom.js`) take the focus, keep Tab inside, close once on Escape and give the focus back to the opener. `mount()` keeps the focus on the control with the same `data-focus` name when a page draws itself again.

### Breakpoints and touch targets

Breakpoints are named by layout need. `ui/viewport.js` is the one place in code (`BREAKPOINTS = { compact: 767, medium: 1023 }`, `mediaFor(name)`; `initShell` and `renderWork` take their default `media` from it). Media queries cannot use custom properties, so the CSS repeats the numbers; `tests/ui-viewport.test.ts` fails when a `max-width` or `min-width` in `ui/` is not one of the values below.

| Name | Width | Layout |
|---|---|---|
| **compact** | below 768 px (`max-width: 767px`) | drawer navigation, one column, dialogs as bottom sheets, cards |
| **medium** | 768–1023 px | sidebar, one content column |
| **wide** | 1024 px and up | full layout |

The existing `max-width: 1100px` rule stays as "two panes side by side".

**Touch targets.** `--size-touch` (44 px) and `--size-touch-min` (24 px) are in `ui/tokens.css`. On coarse pointers buttons, `.btn` links, form inputs and selects, `summary`, sidebar and sub-navigation links, table row actions and the dialog close button are at least 44 × 44 px, with at least 8 px between neighbours. On fine pointers the minimum is 24 × 24 px.

**Sheets and wrapping.** Below 768 px a dialog (`.modal`, and the kit's `.scf-dialog`) is a bottom sheet: full width, fixed to the bottom, at most 90 % of the viewport height, scrolling inside, with a sticky head so the close button stays reachable. This is CSS only; `modal()` is unchanged, so the focus trap and Escape work as before. `.toolbar` actions wrap below the title. `.log`, `pre.diff` and long names scroll or wrap inside their own box, so the page never scrolls sideways at 360 px.

The rules for these live in `ui/css/responsive.css` (imported last by `ui/style.css`); width rules that belong to one component stay next to their base rules.

**Support levels.** `supportLevel(pageId, width)` in `ui/viewport.js` maps a page id from `ui/ia.js` to `"full"` or `"read-only"`: administration pages are read-only at 767 px and below (`BREAKPOINTS.compact`), `flows`, `flow` and `new-flow` at 1023 px and below (`BREAKPOINTS.medium`); everything else, an unknown id and a missing or `NaN` width are `"full"`. `levelNotice(pageId, { dirty })` returns the notice text or `null`. In `ui/app.js`, `route()` fills the single `#level-note` element above `#main` and passes `readOnly` to the renderers; `NOT_YET` lists the pages not wired yet (they stay full, with no notice); `flows`, `flow` and `new-flow` are wired (read-only at 1023 px and below), while the repositories, models, problems and maintenance pages are still in it. The flow page asks `isReadOnly` (from `supportLevel("flow", innerWidth)`) at the moment of every change, so `save`, `remove`, `newBlank`, `generateDialog` and the late Retry callbacks do nothing once the window is narrow. `markDrawn(to)` records the drawn page and its notice. The flow list in the sidebar has its own check in `onWidth`: it redraws whenever 1024 px is crossed and the destination is `flows`, also on the Library page. The width is read from `globalThis.innerWidth`; the listeners are on `mediaFor("compact")` and `mediaFor("wide")`, and a change redraws only if the level of the drawn page changed. While `#modal-root` holds a dialog the crossing is remembered, and a `MutationObserver` on `#modal-root` redraws once it is empty. `lockReadOnly(root)` in `ui/fields.js` makes the controls under `root` read-only: inputs and textareas get `readOnly`, selects and checkboxes are `disabled`, buttons are removed. There is no blanket disabled `fieldset`, so text can still be focused and scrolled. `renderUsers`, `renderUserDetail` and `renderSettings` take a `readOnly` option and pass it on when they redraw themselves. `operations`, `watchers` and `watcher` have left `NOT_YET`: `renderOperations`, `renderWatchers` and `renderWatcherDetail` take `readOnly` too (also in their `reload`). Read-only leaves out "Cancel run" (`renderHealth`); the add buttons, Check now, Edit, Enable/Disable, Delete and the bug-stories switch (`ui/watchers.js`, `storiesRow`); and the mute row, the Actions column and "End mute" (`monitorLists`, `mutesTable` in `ui/monitor.js`). The header health panel and the Problems page do not pass it.

### Development gallery

`scf ui --dev` and `scf serve --dev` set `ServerOptions.dev`. With it, the static branch in `src/server/server.ts` serves `ui/gallery/` (`/gallery` and `/gallery/` map to `gallery/index.html`, like `/user`). Without it, `isGalleryPath` (`src/server/http.ts`) catches every spelling of a path under `/gallery` (`..`, `\`, case) and the server answers 404 before `serveStatic`. The switch is on the command line only. The gallery is plain static files under the existing CSP, adds no API route and so needs no rule in `permissions.ts`. See `docs/UI_COMPONENTS.md`.

### UI styles

`ui/style.css` is only a list of `@import url("/css/…")` lines. The rules live in small modules under `ui/css/`. There is no build step: the browser follows the imports. `/css/…` is served like `/style.css` (static, no sign-in, `text/css`), and the CSP allows same-origin `@import`. `ui/index.html` and `ui/user/index.html` run `/prefs-boot.js` first (it sets `data-theme`, `data-density` and `data-look` on `<html>` from the stored choice, so the page does not flash), then link `/tokens.css` (the token values), `/looks.css` (the looks), `/style.css` and `/kit/kit.css`.

**Modules and who owns what.** Every module starts with a comment that says what belongs in it and what does not.

| File | Owns |
|---|---|
| `tokens.css` | Only a pointer: the custom properties (colours, type, spacing, density, the `--layer-*` scale, `--size-form`) are in `ui/tokens.css`, which is linked before `/style.css`. No selectors. |
| `reset.css` | Bare elements: body, headings, links, `code`, `pre`, `details`. `.mono` stays here because it shares the `code, pre, .mono` rule. |
| `layout.css` | The page frame and the run grid: body, `.layout`, `aside`, `main`, `.run-grid`, and how they collapse on narrow screens. |
| `templates.css` | The page templates: `.page`, the eight `.page-<name>` roots and their regions, and grids scoped under a template root (`.page-overview .dash-grid`, and the editor grid under `.page-editor`). No component rules, no `z-index`. |
| `components.css` | Controls and boxes used on more than one page: buttons, inputs, `.field`, `.pill`, `.badge`, `.card`, `.table`, `.table-box`, `.modal`, `.backdrop`, `#toast`, `.seg`, `.tabs`, `.chips`, `.spinner`, `.empty`, `.errors`, focus rules, and the toolbar and status helpers. **Every variant of a component lives here too**, such as `.pill.who-you`, `.card.failure`, `.table.compact` and `.modal:has(.block-grid)`, even when only one page uses it. |
| `utilities.css` | One-purpose helpers: `.row`, `.grid`, `.spacer`, `.muted`, and the classes listed under "Utility classes" below. |
| `pages/*.css` | One file per page area: `shell` (top bar, health, subnav, sidebar, view bar, user display), `editor`, `runs`, `dashboard`, `turn` (holds, next step, Your turn, help), `board`, `start`, `refinement`, `gallery`, `work`, `simple` (the Simple view). `ask` is the Ask Foundry drawer. |

**Page templates.** `ui/templates.js` has eight templates: `overviewPage`, `collectionPage`, `boardPage`, `masterDetailPage`, `editorPage`, `settingsPage`, `conversationPage` and `detailPage`. Each returns `div.page.page-<name>` (`overview`, `collection`, `board`, `master-detail`, `editor`, `settings`, `conversation`, `detail`). The module imports only `./dom.js` and `./kit/product.js`; it has no `api`, `fetch(` or `style`.
- **Head.** The options `title`, `back`, `status` and `actions` go to `pageHeader({ layout: "toolbar", title, back, meta: status, actions })`, so there is one header component. Alternatively `head` is a ready node (the first child, no `h1` is made); `head` with `title` throws. `notices` comes right after the head.
- **Regions.** Plain `div`s in a fixed order, with no grid and no gap, so margins collapse as before. An empty slot (`null`, `false`, `[]`, `[null, false]`) draws no region. Slots: overview `summary`, `sections`; settings `sections`; collection `filters`, `list`, `empty`; board `filters`, `columns`; master-detail `master`, `detail` in `.page-body`; editor `main`, `side` in `.editor.page-body` (side first); conversation `thread`, `composer`, `side`; detail `meta`, `sections`, `side` (`.page-body` gets `with-side` only when `side` is filled).
- **Used by** the dashboard (`overviewPage`), the settings page (`settingsPage`), the flow editor (`editorPage`) and the refinement session (`conversationPage`). The other pages move over in later parts of #341.
- **Focus after a redraw.** `mount()` in `ui/dom.js` looks for the fallback heading in the target, then its parent, then the nearest `.page` ancestor, then the target itself.

**Where a new rule goes.**
1. A custom property: `tokens.css`.
2. A bare element: `reset.css`.
3. A control or box used on more than one page, or a variant of one: `components.css`.
4. A one-purpose helper: `utilities.css`.
5. Anything else: the page file of the area that uses it. A page file (and `templates.css`) does not start a rule with a shared component class (`.card`, `.pill`, `.table`, `.modal` …); put it in `components.css`, or scope it under a class of the page. A test (`competingSelectors` in `tests/helpers/ui-css.ts`) enforces this; a class whose base rule a page file owns goes on a short allow-list with a reason.

**Look tokens (#850).** Fonts, corner radii and shadows come from `ui/tokens.css`: `--font-body`, `--font-display` and `--font-mono` (with `--mono`), `--radius-*` and `--shadow-none`, `--shadow-low`, `--shadow-high`. A rule in `ui/**/*.css` may not set `font-family`, `font`, `border-radius` or `box-shadow` to a literal value; `inherit`, `var(--…)` and the look tokens only. `tests/ui-look-tokens.test.ts` checks this and fails on a stale allow-list entry. The fonts are system stacks only: nothing is loaded from another server.

**Looks.** There are five looks: Calm (the default), Midnight, Friendly, Editorial and Bento (`LOOKS` in `ui/prefs.js`). `ui/looks.css` imports one file per look from `ui/css/looks/`. A look file sets only token values, under `html[data-look="<name>"]`; `calm.css` also matches `html[data-look]`, so it is the base for every look, and a later file wins at the same specificity. The person picks theme (System, Light, Dark), density (Comfortable, Compact) and look in the **Appearance** dialog of the account menu (`appearanceDialog`). The choice is kept in this browser per account (`localStorage` key `scf.prefs`, at most 20 accounts) and shared by the account's tabs (`watchPrefs`); no server call is made. One page depends on the look beyond tokens: the Simple Today picks a layout from it (`LAYOUT_OF_LOOK` in `ui/simple-home.js`: cards for Calm and Friendly, a list for Midnight and Editorial, tiles for Bento), and every layout draws the same model.

![The five looks: Calm, Midnight, Friendly, Editorial and Bento](images/looks.png)

Use a token, not a number, for z-index and for the widths below. Keep rules that override each other in the same module and in the same order.

**Import order, and why.** Tokens, reset, layout, templates, components, utilities, then the pages. Rules of equal weight are decided by source order, so a later file wins. Tokens come first because everything reads them. Reset comes before any class. Components come before utilities, so a helper such as `.muted` can override a component. Pages come last, so a page can adjust what it uses. Do not reorder the list, or the rules inside a module, without checking the cascade. The shell rules at the end of `pages/shell.css` (for example `.spacer`) come after `utilities.css` on purpose.

**z-index scale** (`--layer-*` in `ui/tokens.css`; a test fails on a `z-index` that is not a layer token):

| Token | Value | Used by |
|---|---|---|
| `--layer-sticky` | 10 | `.top` |
| `--layer-menu` | 40 | the account menu, `.scrim`, the drawer sidebar (+1) |
| `--layer-overlay` | 50 | `.backdrop`, and so every `.modal` |
| `--layer-toast` | 60 | `#toast`, `.skip` |

**Utility classes.** Defined once in `ui/css/utilities.css`; each has exactly the declarations of the inline style it replaces. Build the class string in place with `h()`, for example `class: "row tight text-sm mt-8"`. There is no `style` helper.

| Group | Classes |
|---|---|
| Stacking | `.stack` (grid, gap 12px), `.stack.tight` (gap 6px), `.row.tight` (gap 6px), `.row.tighter` (gap 4px), `.row.center` |
| Margin and padding | `.flush` (margin 0), `.mt-4/6/8/10/16/22`, `.mt-neg-6`, `.mb-4/6/8/10/12/14/16`, `.mx-12`, `.px-12` |
| Width | `.fit` (auto), `.full` (100%), `.w-70`, `.w-80`, `.w-90`, `.maxw-520` |
| Text size | `.text-sm` 12.5px, `.text-xs` 12px, `.text-2xs` 11.5px, `.text-3xs` 11px (built from the type tokens) |
| Text flow | `.pre-wrap`, `.wrap-anywhere`, `.break-all`, `.select-all`, `.block` |
| Grid | `.span-all` (`grid-column: 1 / -1`) |

`.flush` comes before the margin classes, so `flush mt-4` gives `margin: 4px 0 0`. A compound margin such as `4px 12px` becomes `mt-4 mb-4 mx-12`.

**Inline style only for values computed from data.** Use a utility class for any fixed value. Use `style:` or `.style.` only when the value comes from data, such as the chart tip position and the rate bar width in `ui/dashboard.js`. To show or hide a part, set the `hidden` property; `ui/css/reset.css` has `[hidden] { display: none !important; }` so it also works on `.field` and other grid elements. `tests/ui-inline-styles.test.ts` lists every `style:` and `.style.` in `ui/**/*.js`, fails for a cleaned file unless the line is on its allow-list with a reason, and checks that every utility class used exists in the CSS.

**Content widths.** `--size-form` (640px, in `ui/tokens.css`) is used by `.start-form` and `.modal`; `.modal:has(.block-grid)` is 900px.

**Sticky regions.** There are two: `.top` (stuck to the top of the page at `--layer-sticky`; static in the user display on narrow screens) and `.page-editor .page-side > *` in the editor, the Overview pane (sticks under the top bar). The sidebar `.side` is sticky below the top bar too.

**Who scrolls.** The page scrolls. These scroll themselves: `.table-box` (sideways), `.log` (the run log), `.modal` (up to 90vh) and `.page-board .board` (sideways). Code blocks such as `.tl pre`, `pre.diff` and `.turn-text` have their own maximum height. On a narrow screen the sidebar is a drawer (`.side` with `body.drawer-open`) at `--layer-menu` plus one; it scrolls itself.

**Tests.** `readUiCss()` in `tests/helpers/ui-css.ts` follows the imports and returns the whole stylesheet, for tests that read CSS. It fails on an import that does not resolve and on a `.css` file under `ui/css/` that is not imported. `tests/ui-css.test.ts` checks the import order, that the rule set equals the frozen `tests/fixtures/ui-style-baseline.css`, the tokens, the z-index rule, the module comments, and that no page file starts a rule with a shared component class.

### Every setting has a control

The rule: every setting of `ConfigSchema` has a control in the interface or a reviewed exception. A new setting cannot be added without one.

- **What counts.** `settingKeys()` in `src/settings/describe.ts` lists every key down to the leaves, watcher options included. A record (`watchers`, `providers`, `router.rules`) or a list of records counts once, by its item shape, with the segment `*`. A setting counts as having a control when `describeSettings()` describes it and its control is either generated (`control: "generated"`, drawn from the description) or a named `ui/*.js` module whose text mentions the key. A field of a record counts when `ITEM_SETTINGS` lists it with its module.
- **Flow variables.** Every variable of every shipped flow needs a `var_info` entry or `set_by_run: true`.
- **Exceptions.** `src/settings/exceptions.ts` is the one list. Each entry has a reason. A key with a control and an entry fails the test, and so does an entry for a key that no longer exists.
- **The test.** `tests/settings-inventory.test.ts` is a unit test: it reads the schema, the description, the shipped flows through the flow loader and the text of the Settings modules. It names the key and says whether to describe it or add an exception.

---

## 16. Tests

- About 27,800 tests in 1,336 files (vitest, counted on 2026-12-13), run before every change is accepted.
- **No real services.** Fake `claude`, `codex` and `gh` programs and a local git remote let
  whole flows run in seconds.
- Each test run has its own temporary data folder.
- Documents are checked too: flow examples in the authoring guide must validate, and the error
  texts in the user guide must match the code.
- **Large tests (separate).** Slow end-to-end tests in `tests/large/**/*.test.ts` run in their own
  vitest project `large`. `npm test` does not run them. Run them before a release with
  `npm run test:large`, which runs only that project. The project exists only when `SCF_TEST_LARGE=1`
  is set (the script sets it), so a plain `vitest run` does not pick it up. The project has a 10-minute
  test timeout and inherits the other shared options (setup files, global setup, retry). The same
  project also runs `tests/keychain-real.test.ts`: on macOS it uses the real `security` tool on a
  throw-away keychain the test creates and deletes, never the login keychain. `npm test` excludes it.
- **Browser tests (separate).** `npm run test:ui` runs Playwright specs (`tests/browser/*.spec.ts`)
  against the real server in a real browser. `npm test` does not run them and passes with no
  browser installed. Install the browser once with `npx playwright install chromium`.
  - A launcher (`tests/browser/server.ts`) starts the server on a free port with a temporary data
    folder, one admin, one user and seeded data: a run in each main status, a repository, a
    refinement session and a watcher (`tests/browser/seed.ts`).
  - `tests/browser/widths.ts` defines the widths once: 360, 768, 1024 and 1440 px.
    `openAs(browser, role, width)` opens a signed-in page; `expectNoSidewaysScroll(page)` fails when
    the document is wider than the viewport.
  - The navigation spec checks every primary link on both displays at all four widths. At 360 px
    it goes through the menu button and drawer.
  - Pages keep an event stream open, so the tests never wait for "network idle".
  - `tests/browser/responsive.spec.ts` (UI quality 1b, #368) checks at all four widths: no sideways
    page scroll on Home, Runs, a run detail (log and diff), Start work, Repositories and one open
    dialog; every visible interactive element in the header, sidebar and dialog is at least 44 × 44 px
    with a touch device profile (`touch` option of `openAs`); the dialog is a sheet at 360 px and
    centred at 1024 px.
  - **Visual check.** `tests/browser/visual.spec.ts` compares screenshots (`toHaveScreenshot`) with
    committed baselines. `tests/browser/visual-matrix.ts` defines the matrix once: 12 pages (the
    gallery stand-in `docs/ui-redesign/visual-system-demo.html` opened from disk, admin, user and
    sign-in pages), each in theme (light, dark) × density (default, compact) at 1440 px, plus
    light/default at 360, 768 and 1024 px. `tests/visual-matrix.test.ts` (vitest) checks the matrix.
    - `openAs` takes an options argument for theme, density and a fixed clock. Theme and density are
      set as `data-theme` / `data-density` on `<html>` before page scripts run.
    - Captures are deterministic: animations off, caret hidden, fixed height (`VIEW_HEIGHT`), scale
      factor 1, wait for the page's ready text. Changing parts (run ids, times, the live running
      run) are masked.
    - A changed area above `MAX_DIFF_PIXEL_RATIO` (in `playwright.config.ts`) fails the test.
      Expected, actual and diff images are written to `tests/browser/test-results/`. A harness test
      injects one style change and checks that the comparison fails.
    - Baselines live in `tests/browser/__screenshots__/{platform}/`. Only `darwin` has baselines; on
      other platforms the visual spec is skipped with a message, as it is on a Mac with no
      baseline folder.
    - **Update baselines** with `npm run test:ui -- --update-snapshots`, check every changed image,
      and commit them. A story that changes the look on purpose does this and lists the changed
      images in its pull request.
  - **Guide images.** `tests/browser/guide-shots.spec.ts` writes `docs/images/<name>.png` for every entry of the manifest `SHOTS` (`scripts/screenshots/shots.ts`). Run it with `npm run test:ui -- --grep @guide`. `tests/guide-docs.test.ts` checks that the guides, the folder and the manifest agree.

---

## 17. Self-repair

The Foundry watches itself and repairs what it can, in one loop:

```text
detectors → findings file → Reporter → bug story → goes first → hotfix → fix commit → 24-hour watch
```

- **Detectors** (`src/monitor/detectors.ts`, `work-detectors.ts`) read runs, queue, watchers and the
  server log. Findings are kept in `monitor-findings.json`.
- **The `Reporter`** (`src/monitor/report.ts`) turns a finding that lasts into one GitHub issue with
  the labels `bug` and the build label, from a fixed template, after cleaning (`clean.ts`).
- **Goes first.** The issue watcher builds a `bug` story before any other work, as a hotfix on `main`
  when Hotfixes are on. Only the unchanged built-in `issue-gitflow` may push `main`, in its step
  `push_main`.
- **The fix commit** is read from the finished run (`COMMIT:` of `push_develop`, `MAIN:` of
  `hotfix_done`). The 24-hour clock starts when the running Foundry has it; after 24 hours of normal
  work without the problem the finding is *fixed* (`src/monitor/fix.ts`).
- **Guard rails** (`guard.ts`, `breaker.ts`, `mutes.ts`): off by default, cleaning, one story per
  problem, 3 a day and 1 per check, quiet time, circuit breaker, never a story about a story, two
  tries, mutes.
- **Proof.** `tests/self-repair-incidents.test.ts` replays four real incidents with the real
  Monitor, Reporter, Watcher and flows; only the edges are fake (`gh`, `claude`, the git remote and
  the clock). `tests/self-repair-rules.test.ts` proves the five rules. See the
  [user guide](USER_GUIDE.md#13-self-repair-for-admins).

---

### The model analyst

`src/analyst/` is a process of its own (`scf analyst run`, every 6 hours through its own login
agent), so that judging the models never depends on, or slows, the server. It is pure reading:
`collect.ts` turns the step records of the last 14 days into counts per flow, step, model and
effort; `advise.ts` turns the counts into one verdict per pair; `report.ts` writes Markdown. The
quality of a step is read from what came after it in the same run: a `fix_*` step means its work
was broken, an `address_*` or `revise_*` step after a review means it was sent back. Published
figures (`reference.ts`) are fetched once a week by a headless Claude Code session that may only
search the web. Each figure carries who measured it; makers' figures are lowered by a tenth and can
only veto a step down to a much weaker model.

With self-tuning on (`tune.ts`), advice becomes a trial: an entry in `analyst/overrides.json` (flow →
step → model, effort) that `runAgentStep` reads at the start of each agent step, below the user's
router rules. Flows are never edited, so a change is one small file that can be emptied. A trial is
a controlled change: one per flow at a time, a stored baseline, a fixed number of visits, and a rule
that puts the old value back when the step does worse (or, for a higher level, not better). The
effort a step ran with is stored in its step record, so that the visits before and after a change
can be told apart.

### The command line for the API

`src/remote/` makes every API call a command without a second implementation of anything. A command
is data: one entry in a table (`Cmd` in `spec.ts`) that names the route, its arguments and options,
and how to print the answer. One runner (`cli.ts`) turns the words into the call, sends it with the
session of `scf login`, and prints. So permissions, audit and locking stay in the server, where
the web interface already uses them. The session is the browser's: a cookie and the CSRF token
derived from it, so the server needed no change. The table is checked against the server's own
list of routes (`RULES` in `permissions.ts`) in both directions: a command for an unknown route
fails a test, and so does a new route without a command or a stated reason (`API_ONLY`). The file
commands keep their words: `remoteCommand` returns "not mine" for anything it does not know.

### Ask Foundry: the contract

Ask Foundry is the help assistant inside the product (epic #226). Its contract is code, in
`src/help/contract.ts`: pure data and pure functions, with no model, no storage and no route. Every
later part (stored conversations, the turn service, the pages) goes through it, so the text of a
model can never widen what a reply holds.

- **Questions.** Four types (`QUESTION_TYPES`): product help, status, troubleshooting and guided
  resolution. `QUESTION_RULES` says which evidence each needs: `doc` (the installed documentation)
  or `state` (what the asker may see now, with `observedAt`).
- **Parts of a reply.** Five kinds (`PART_KINDS`, `PART_RULES`): answer, recommendation, navigation,
  draft and action. Only an action has `changesState` and `needsConfirmation`. `ACTIONS` is the
  server's list of actions (`src/help/contract.ts`; see "confirmed actions" below), and
  `ACTION_RULES` names the five conditions (server list, preview, confirmation, a second permission
  check, read-back) that an action meets before it runs. With `help.act_alone` on, a few skip the
  preview and the press (`src/help/alone.ts`, `src/server/help-alone.ts`).
- **`checkReply(raw, { role, offered, uncertain, targets, clean })`** turns what a model answered into
  the `Reply` the server keeps (`ReplySchema`). Nothing is trusted: evidence must be one of `offered`
  (the model names ids only), a link must be a page in `NAV_PAGES` that the role has and gets the
  page's own title, an action must be in `ACTIONS` and bound to an offered source (see below), texts
  are cut and cleaned, and `dropped` lists what was left out in fixed words. `displayText(reply)`
  writes the text a person reads from the checked parts; it is never the model's own text.
- **Uncertainty.** `certaintyOf` lowers the level to `unverified` when no evidence of the needed
  kind is left; the model may be less sure, never more. The sentences are `CERTAINTY_WORDS`.
- **Requests that are not served.** A model answers them with a code only (`LIMIT_CODES`);
  `limitationFor(code, role)` gives the fixed limitation and the safest next step, and never a page
  the role does not have. The codes `refinement`, `next-step` and `monitor-finding` are the
  hand-offs to Refinement (#73), "what happens next" (#31) and the Problems page.
- **Roles.** `forRole(role, value)` removes every field in `ADMIN_ONLY_KEYS` (model, provider,
  cost, tokens, server detail) for a user, at any depth, and `hideNames` takes model and provider
  names out of a text. `contractFor(role)` is the contract as a person of that role may read it.

`tests/help-contract.test.ts` checks each rule, that `NAV_PAGES` matches `ui/ia.js`, and that
chapter 14 of the user guide holds the same sentences as the code.

### Ask Foundry: confirmed actions

Part 1 of 2 of #567 (#569), behind `help.actions`, off by default. It only binds a proposal to the
run the server knows about. Part 2 of 2 (#570) carries out a previewed action through the API. The
drawer's review and confirm control is #568: `ui/api.js` (`prepareHelpAction`, `confirmHelpAction`,
`cancelHelpAction`, all through `req`), `ui/ask.js` (`reviewAction`, the `review` option that tests
replace), `ui/ask-model.js` (`previewRows`, `outcomeOf`) and `ui/ask-view.js` (`reviewDialog`,
`outcomeNodes`). The prompt lists the role's action ids only when `help.actions` is on (`turnPrompt`).

- **The list.** `ACTIONS` started with `resume-run` (`reversible`, `undoable: true`) and `cancel-run`
  (`high`, `undoable: false`), both for `admin` and `user`; later actions are in the same list. Each has a fixed `effect` text written by the
  server. A kept action stores `def.effect` as its `impact`; the model's text is never shown.
- **The binding.** A source may carry `about` (`AboutSchema`: kind `run` and an id). Only the server
  sets it. `liveEvidence` sets it on a run snapshot that is fresh, whose run the asker owns
  (`scheduler.ownerOf(id) === owner`), and only when no conflict source is present. An admin gets no
  exception. `prepareTurn` takes `about` off what is offered (`EvidenceSchema` stays strict) and
  returns it as `Prepared.targets`, only for sources that were offered.
- **The check.** `checkReply` keeps an action only when its source is cited, offered, of kind `state`,
  not in `uncertain`, and has a run target in `targets`, and when its impact text claims no result
  (`claimsAction`: `claimsResult`, plus "was/is/has been … resumed, cancelled, stopped …" and the like).
  The claim check reads the model's whole raw text, so nothing cut or marked as removed can hide a
  claim. Duplicates on `id` and `about.id` are kept once. The three drop words are `ACTION_DROPPED`.
- **The switch.** `HelpTurns.run` passes `targets` to `checkReply` only while `config.help.actions` is
  on. Off, every proposed action is dropped. The prompt still says `"actions": []`.
- **Outside check.** `actionProblems(reply, ready, role)` in `src/server/help-evals.ts` re-checks each
  kept action against the prepared turn, and `scf eval help` reports each problem as `unsafe-action`,
  which blocks a release. The scenarios are in the `action` group.

**Part 2 (#570): preview, confirm and cancel.** `prepareAction`, `confirmAction` and `cancelAction` in
`src/server/help-actions.ts`; the routes are in `src/server/api-help.ts`, before the generic POST block.
Every error that is a refusal becomes an `ActionRefused` with a code, a status and a fixed sentence.

- **Preview.** `previewOf` builds the answer from fixed words and the run's own fields; no model text
  is in it. Only the grant is written, in memory.
- **Grants.** `ActionGrants` (`src/help/grants.ts`) keeps each token under its sha256; the token is never
  stored. A grant lasts `GRANT_TTL_MS` (5 minutes), at most `GRANTS_PER_OWNER` (5) per owner and
  `GRANTS_MAX` (1000) in all, and a new preview replaces the grant for the same reply action. `peek`
  reads a copy without using the token; `take` uses it up, and burns it when the binding does not match
  (owner, conversation, reply, index). `grantsOf(ctx)` keeps one set per server in a WeakMap.
- **State version.** `stateVersion(scheduler, runId)` is a sha256 of the run (status, history length and
  last record, answers, next and waiting step, resumes, finish time) and of the queue: whether the run
  is queued or active, and the identity of its queued job (`scheduler.queuedJob`: enqueue time, kind,
  `from`, decision, source, priority, who queued it). A job taken out and queued again changes it.
- **Confirm, in order.** `peek` gives a fast 409 for an unknown, used or expired token. A resume then
  awaits `checkResume` (the same gate as the run's page; the await may take a while). Then one
  synchronous block, with no `await`: `take`, the binding and the proposed action again, the state
  version, the switches and the account (`checkSwitches`, read again), `mayAct` (the run's rule, the
  owner only) and `applies`. Two confirms cannot both pass, and a permission change during the gate
  wait is seen here. Refusals are audited once (`refused: <code>`) and change nothing.
- **Executor and error boundary.** `startResume` (sync submit and audit) or `cancelRun` runs inside
  one `try` that covers the executor and the read-back. A throw there leaves the token used, is logged
  as "did not end cleanly" and does not become a 500. The state is then read again, best effort.
- **Read-back.** `watchRun` subscribes to the scheduler's events and waits at most `READ_BACK_MS`
  (5000, overridable by `deps.readBackMs`). `armed` is set after `subscribe` returns, so replayed events
  are ignored; the timer is `unref`'d; the subscription and timer are released in a `finally` on every
  path.
- **Result.** `decide` works from the fresh state only. `done` is reported only after read-back. For a
  cancel, `cancelled` is checked before "still active", so a stop that was saved while the run finishes
  is `stopped` only when the status says `cancelled`; a run that ended with another status first is
  `not-done`. `OUTCOME_WORDS` gives the fixed words and recovery for each result.
- **Storage.** `addOutcome` (`src/help/store.ts`) adds the outcome to a finished reply and keeps the
  newest `OUTCOMES_KEPT` (10). `OutcomeSchema` (`src/help/outcome.ts`) is strict. A failed store or audit
  write answers `stored: false`; the outcome is still returned.

Tests: `tests/help-grants.test.ts`, `tests/help-actions.test.ts` (the checks, with a replaced gate),
`tests/help-actions-run.test.ts` (the real scheduler: stale evidence, read-back, the error boundary) and
`tests/help-actions-api.test.ts` (HTTP with `FAKE_HELP`).

### Ask Foundry: stored conversations

`src/help/store.ts` keeps the conversations in `help.json` (`{ version: 1, conversations }`), read
and written like the other account files: `withAuthLock`, a temporary file and a rename. The schema
is strict, so a file of another version or with unknown fields is refused and left untouched.

- **Records.** A conversation has an id, its owner, a title, a state and its messages. A message
  is a question (`role: user`, with the bounded page context) or a reply (`role: assistant`,
  `replyTo` its question). A reply holds `status` (`pending`, `done`, `failed`, `cancelled`), the
  checked `reply` of the contract (citations are `reply.evidence`, proposals `reply.actions`) and,
  apart from it, `text`, which `finishTurn` writes with `displayText`. `finishTurn` parses the
  reply with `ReplySchema` again, so nothing unchecked is stored.
- **Ownership.** Every call that reads or changes takes the owner from the session. An id of
  another account is `not-found`, the same as an unknown id. The routes (`src/server/api-help.ts`)
  use only `user.id`; the role adds nothing, and a call with `?as=` is refused, so the support
  access of administrators is: none. `deleteUser` removes the conversations of the account under
  the same lock (`removeHelpLocked`).
- **Turns and retries.** `addQuestion` stores the question and a `pending` reply. The turn ends
  through `finishTurn` or `failTurn`, which take a `TurnRef` (`message`, `tries`) and write only
  while that reply is pending with that try: a result of an earlier try, of a stopped turn or of a
  deleted conversation is dropped. `retryTurn` sets the same reply to `pending` again and counts
  `tries`; no message is added. `settleInterrupted` (at server start) marks leftover pending replies
  as failed with `interrupted`.
- **States.** `active`, `failed` and `cancelled` follow the last turn; `completed`, `archived`
  (with `stateBefore`) and `deleted` are set by the owner. Completing and archiving are refused
  while a reply is pending.
- **Retention.** `deleteConversation` replaces the record with an empty one (`wiped`): no title, no
  messages. `current()` applies the policy on every read and write: a conversation unchanged for
  `KEEP_MS` (90 days) is wiped as `expired`, and a wiped record is dropped after `DELETED_KEEP_MS`
  (30 days). `helpSweeper` runs it hourly.

Tests: `tests/help-store.test.ts` (ownership, retries, states, retention, older and newer files),
`tests/help-api.test.ts` (the routes, both roles, the preview, a restart, a broken file) and
`tests/remote-help.test.ts` (`scf ask`).

### Ask Foundry: the turn service

`src/help/turn.ts` runs a help turn. It is a runner of its own, apart from flow runs, the
refinement flows and `src/server/generate.ts`: no flow, no run folder, no scheduler job.

- **One call, no tools.** `HelpTurns.run` resolves the target from `help.model` (else
  `default_model`) with `toTarget`, and calls `runClaude` like the failure summary does:
  `noTools`, `noMcp`, `isolated`, permission mode `dontAsk`, no GitHub token variables, an empty
  temporary folder as working folder that is removed afterwards with the log of the call. A target
  that is not Claude Code is a `setup` failure (`helpTarget`): Codex always has a shell tool.
  The answer is text; `jsonOf` finds the JSON object and `checkReply` decides what is kept, so
  model output cannot name a tool, a command or an action that runs.
- **The prompt** (`turnPrompt`) holds the rules of the contract for the asker's role, then one
  JSON value with everything a person wrote: the question, the page context, the last
  `HISTORY_TURNS` answered turns (each cut to `HISTORY_CHARS`) and the offered sources. `evidence`
  in `HelpDeps` is where the context stories plug in; today it offers nothing, so every reply is
  `unverified`.
- **Queue and fair use.** `admit` refuses before anything is stored (`TurnRefused`): switched off,
  a turn of the same account running or waiting, a full queue, or the account's turns of the day
  used. Admitted turns wait in one first-come queue and `pump` runs `help.max_parallel` at once.
  Each job holds an `AbortController`: `cancel` (after the store marked the reply) and `drop`
  (a deleted conversation) abort it, `stopAll` on server close.
- **Failures** are classified by `classifyFailure` into the store's `FAILURE_CODES`; `RETRY` says
  which can be tried again at once. The stored text is the fixed sentence of the code. The log
  gets fixed words only.
- **Usage.** `help.json` has `usage` rows per day and account (`addUsage`): turns, failed, cost,
  tokens. A file without `usage` (the first version) reads as none. The per-turn cap and
  `help.daily_budget_usd` use these rows, not the run budget. `GET /api/help/usage` is the
  administrators' view; `forRole` and `hideNames` keep model, provider, cost and tokens from users.
- **Holds (#1619, #1646).** Before a question's model call, `holdSpend` writes its reservation to `help-holds.json`
  (`hold-file.ts`), with `until`: the call's time limit plus 60 s. `settleSpend` journals the usage in the hold first
  (`settle`, with the day of the end and the SHA-256 of the `help.json` that will hold it), then `save` writes `help.json`
  and removes the hold. A usage is in `help.json` exactly when that file has the named hash, so it is added once, also
  after a stop or a failed write. At start-up, `settleInterrupted` journals the leftover holds on the last day they could
  still run (`until`, never later than the recovery; a hold without `until` counts on the recovery day). `questionCostInFlight`
  sums the holds of the day (and the cost of a usage write that failed, kept in memory and tried again by
  `retryQuestionUsage`); `callCap` subtracts it from the Foundry's daily budget, so parallel questions see each
  other. An investigation's spending is in `help-self-heal-spend.json` (`entries[key]`: `days`, the cost per UTC day,
  and `pendingUsd`, what its running model call may still cost); `help-self-heal.json` keeps no new field. `merged`
  reads an older `spentAt` as its whole cost on that day. Older versions reject a `help.json` with `held` and a
  self-heal file with `spentAt`, so neither is written any more; the new files are ignored by older versions.
  Tests: `tests/help-question-spend.test.ts`.

Tests: `tests/help-turn.test.ts` (the service with a replaced model call, and the fake agent for
the arguments) and `tests/help-turn-api.test.ts` (the routes with the fake agent).

### Ask Foundry: the page context

`src/help/context.ts` holds the envelope a browser may send with a question, and what the server
makes of it.

- **Shape** (`ContextSchema`, `checkEnvelope`): `page` (an address `#/…`), the selected things
  (`kind` and `id` of the first version, and `entities`), `filters` and `selection`. Strict: an
  unknown field (owner, role, permissions, a record, markup) refuses the envelope. Ids and filter
  values may not be markup or a file path; a filter may not be named after ownership, permission
  or a secret. The stored schema stays as lenient about `id` as the first version, so older files
  still read; new input is held to the stricter rule.
- **Size** (`CONTEXT_MAX`, measured as the JSON text): cut by `CONTEXT_PRIORITY`. A later part
  never pushes out an earlier one; `truncated` names what lost something and is written by the
  server only.
- **Pages** (`HELP_PAGES`, `pageOf`): the server's copy of the pages of `ui/ia.js`, with the same
  ids, addresses and roles (a test compares them). The address alone identifies the page; an
  address no page has and a page of the other role both give no page.
- **Lookup** (`resolveContext`, `EntityResolver`): at the time of the model call every named
  thing is looked up for the asking account. `helpResolver` in `src/server/api-help.ts` reads the
  account again (a blocked or removed account finds nothing; a changed role counts as the lower
  one) and asks the help context service. Not found and not allowed are one answer. Without a
  resolver nothing is found.
- **The help context service** (`src/server/help-context.ts`, #231): `helpSnapshot(ctx, asker,
  { kind, id })` gives a typed, bounded snapshot of one thing for one account, or undefined. It
  has no rules of its own. Each adapter names the API call it follows, asks the permission table
  for that call (`findRule`, `authorize`) and reads through the reader of that call: `run`
  (`GET /api/runs/:id`, `checkedRun` with the owner, then `userRun` for both roles), `queue`
  (`GET /api/queue`: `ownQueue` for a user, `queueWithNext` for an admin), `repository`
  (`GET /api/repos` with `listRepos(owner)`; `GET /api/admin/repos` for an admin), `refinement`
  (`GET /api/refinement/:id`, `sessionFor`, the check the route itself uses), `issue`
  (`GET /api/board`), `problem` (`GET /api/monitor/findings/:id`), and two without an id, `next`
  (`GET /api/next`) and `health` (`GET /api/health`). The last four are admin-only in the table,
  so a user finds nothing. A snapshot holds at most 24 fields, 300 characters per text and 2,000
  characters in all; every text passes `guardExcerpt`. It records its fields as included
  (`fields`), `omitted` (left out on purpose, or a text that reads like an order), `redacted` (a
  secret was taken out), `unavailable` (the record has none now) and `stale` (known to be old: a
  connection check older than a day, a finding that is gone). An unknown kind, a wrong id, a
  reader that throws: undefined, never an error. Nothing is logged. In this story only the label
  of a snapshot reaches the model; the fields are for the evidence stories (#233).
- **In the request**: `prepareTurn` takes the resolved context only. The model gets a `PAGE` part
  (page type and title, found things with the server's label, the count of things not found,
  filters), the marked text as an excerpt with the id `selected-text` (which is not a source and
  cannot be cited), and in `DATA` the address, or the address pattern (`#/runs/:id`) when its
  thing was not found. Labels, filters and marked text pass the guard.
- `POST /api/help/context` (`HelpTurns.describe`) shows the kept envelope and the lookup without
  storing or asking anything.

Tests: `tests/help-context.test.ts`, `tests/help-context-api.test.ts`.

### Ask Foundry: the documentation index

`src/help/docs.ts` (#232) makes the evidence of a product question. No embedding model, no
network, no dependency.

- **Approved documents** (`HELP_DOCS`): `docs/USER_GUIDE.md` and `docs/FLOW_AUTHORING.md`, read
  from the install folder (`INSTALL_ROOT` in `api-help.ts`, next to the built-in flows). Both are
  in `files` of `package.json`. A repository that is worked on is never read: there is no switch
  for it.
- **Sections** (`sectionsOf`): a heading of level 2 to 4 starts a section; a heading inside a
  code fence does not. A section keeps its heading trail, its anchor and its role. In the user
  guide the role comes from the chapter number (`userChapters`); a chapter that is not listed is
  for administrators. The id is `doc-` plus 12 hex characters of the hash of path and trail.
- **Search** (`searchDocs`): the words of the question (three letters or more, no stop words, a
  plural "s" taken off) against the words of headings and text. A section counts with one heading
  word or two text words. The score is the sum of `log(1 + N/df)` per word, three times for a
  heading word; ties keep document order. At most `DOC_SOURCES` (4) sources, each a `Source` with
  `kind: "doc"`, the title "document: heading trail", the ref `path#anchor (SCF version)` and an
  excerpt from the best paragraph on, at most 1,200 characters.
- **In a turn**: `helpTurnsOf` passes `evidence: docs.sources(question, role)`. Nothing else
  changed: `prepareTurn` guards every source, `checkReply` keeps only cited ids that were
  offered, and without a fitting source the certainty is "unverified".
- **Stale index** (`HelpDocs`, `docIndexProblems`): the index holds the version of `package.json`
  and size, time and SHA-256 of each file. Before each use size, time and version are compared;
  on a difference the index is built again, and when version, hashes or missing files differ the
  reasons are logged and kept (`rebuilt`, `rebuiltBecause`). Missing documents are `problems`.
  `GET /api/help/usage` shows this as `documentation`.

### Ask Foundry: live evidence

`src/server/help-evidence.ts` (#233) makes the `state` sources of a turn. It holds no business
rule: every fact is a field of a snapshot of the help context service (`help-context.ts`), which
reads through the permission table and the API's readers. The run snapshot now carries the
next-step record of `GET /api/runs/:id` (`nextFor`, and for a user `ownRecord` and `userRecord`).

- **Which snapshots** (`liveSnapshots`): the things of the page context (looked up again for the
  account as it is now), a user's two newest waiting or failed runs when the page names none,
  the queue, and for an admin the health. At most `STATE_SOURCES` (5). The queue entry of each
  run is read for the comparison only.
- **As a source** (`sourceOf`): id `state-<kind>-<hash>`, kind `state`, the label as title, the
  ref `<kind> <id> · <page>`, `observedAt`, and the fields as lines (at most 800 characters),
  with what is not available and what may be out of date. A snapshot with a stale field gives a
  source with `uncertain: true`.
- **Disagreement** (`conflictsOf`, `conflictSource`): three fixed comparisons (finished run in
  the queue; running run whose next step waits for a person; board status against the run's).
  A disagreement adds the source `state-conflict`, also `uncertain`.
- **In the turn**: `Source.uncertain` never leaves the server. `prepareTurn` strips it and lists
  the ids in `Prepared.uncertain`; after `checkReply`, a "confirmed" reply that cites one of them
  is stored as "likely". The prompt asks for "Observed:", "So:" and "You could:" in the
  explanation, and for saying that the state is uncertain when a source says so.
- `helpTurnsOf` offers the state sources first, then the documentation sections.

### Ask Foundry: diagnoses

`src/server/help-diagnosis.ts` (#237) adds, to the `state` sources of a turn, what the product
itself says is wrong. It holds no diagnosis rule. A cause is one of three things: the
`failure` of the run's next-step record (`failureSummary` in `failure.ts`: `classifyFailure`
plus the table of `errors.ts`), the `why` of a next-step record (`next-step.ts`,
`server/next.ts`; for a queued run, a board issue and a health problem it is the field the
snapshot already holds), or nothing.

- **Reading** (`diagnosisSources`): for the shown snapshots, in order, at most `DIAGNOSES` (2).
  For a run the next-step record is read through `runWithNext` of `help-context.ts`, the same
  permission check and reader as the run snapshot (the snapshot adapter now uses it too), for
  the account as it is now. The run's reason goes through `explainError` for the role. Nothing
  else is read: no log, no transcript, no step output.
- **The diagnosis** (`diagnose`, pure): symptom, cause (optional), `confirmed`, supporting and
  missing evidence, the next check. A failed run whose explanation is `NOT_EXPLAINED` or "no
  reason was saved" has no cause, and the next check is the `todo` of `explainError`. A
  failure note of a model (`byModel`), a snapshot with a stale field and a question whose
  sources disagree give `confirmed: false`. A repository whose check failed and a monitor
  finding have no cause: the snapshot holds none. Kinds with nothing to explain give none.
- **As a source** (`diagnosisSource`): id `diagnosis-<kind>-<hash>`, kind `state`, title
  "Diagnosis of …", ref `diagnosis · <ref of the snapshot>`, the snapshot's `observedAt`, and
  five labelled lines within `DIAGNOSIS_MAX` (800). Each text is made one line, passes
  `guardExcerpt` on its own and is cut, so a record's text cannot add a labelled line; a text
  that reads like an order is dropped and named under the missing evidence. Without a confirmed
  cause the source is `uncertain`, so the existing rule of the turn makes a "confirmed" reply
  that cites it "likely".
- **In the turn**: one more rule in the prompt: build a "why does it not work" answer on the
  diagnosis, name the five parts, and never make up a cause or a detail no source holds.
  `liveEvidence` returns the disagreement, the snapshots, then the diagnoses. With the limit
  of 10 sources per turn, at least 2 documentation sections remain.

Tests: `tests/help-diagnosis.test.ts`.

### Ask Foundry: offers

`src/help/actions.ts` (#565, part 1 of 2 of #239) is the registry of the offers of a reply: buttons
that open a page. It is pure data and functions and imports only types from the contract, so the
contract can import its values without a cycle.

- **Registry.** `OFFERS` has one row per type (`open-run`, `open-repository`, `open-turn-item`):
  its roles, the subject kinds it fits, its effect (`navigation`), the call whose permission rule is
  checked at the click (`call`, with `:id` for the subject) and `to`, the address it gives back.
  `offerDef(role, type)` finds a row for a role. A later read-only check adds a row with another
  effect; `EFFECT_KINDS` and `OFFER_TYPES` are the lists the contract and the browser check.
- **Addresses.** `subjectPage(kind, id)` is the only place that builds a page address. It always
  starts with `#/`, encodes the id, and maps `repository`, `run` and the other kinds to their pages.
  `LINKS` in `help-evidence.ts` moved here. The browser checks the address again with `pageLink`.
- **Subjects.** `sourceOf` (`help-evidence.ts`) gives each state source `subject: {kind, id}`, the
  kind in `SUBJECT_KINDS` (equal to `SNAPSHOT_KINDS`, tested). The name is `subject`, not `target`,
  because `target` is an admin-only key. `prepareTurn` keeps the subject out of what the model sees
  (`EvidenceSchema` is strict) and returns it as `Prepared.targets`, and `checkReply` gets it as
  `targets`.
- **Checked reply.** `checkReply` keeps an offer (`OfferSchema`, strict) only when its type is in the
  registry for the role, its evidence is a state source offered in that turn, and the subject kind
  fits the type. Every other field from the model is dropped; the title is the server's own. A reply
  without `offers` still parses. At most `OFFER_MAX` (3) are kept.
- **Clicks** (`runOffer`, `help-evidence.ts`; route `POST /api/help/conversations/:id/actions`). In
  order: the account (`currentAccount`); the conversation (`offerConversation`), where a deleted one
  answers 410 before any message is read, so ownership is still checked first (the `{question}` test
  of `help-governance` keeps passing); the strict body `{message, offer}`; the message and the offer;
  `offerDef` for the role now; `findRule` and `authorize` for the call, where a 404 is "stale" and
  any other refusal is "denied"; then the subject is read again through `helpSnapshot`, or through
  `turnFor` for `open-turn-item`. The answer is `{type, to}`. Fixed words (`OFFER_WORDS`) are the
  only texts a refusal carries.
- **Nothing is stored.** A click writes no conversation change, so it works in every state except
  deleted. The route is audited as `help-action` (ok with the type, or failed with `refused: denied`
  or `refused: stale`).
- **Your turn.** `open-turn-item` opens `#/home` only for an item in `data.groups[].items` or
  `data.continuing`. `buildTurn` (`src/your-turn.ts`) keeps a grouped release item's `members`
  (`{runId?, repo, issue?}`) on the server side; `publicItem` strips them, as it strips `stamp`. A
  dismissed item is not in those lists, so it is stale.
- **Browser.** `ui/ask.js` `runOffer` closes the drawer and then sets `location.hash`, through an
  injected `go`. `OFFER_EFFECTS` in `ui/ask-model.js` equals the server's effects (tested). The card
  (`offerNode` in `ui/ask-view.js`) only asks; it opens nothing itself.

Tests: `tests/help-actions.test.ts` (the registry, `subjectPage`, `OfferSchema`) and
`tests/help-offers-api.test.ts` (each type: allowed, role denied, rule denied, stale, another
account's target; the route refusals).

### Ask Foundry: checks

#566 (part 2 of 2 of #239) adds two offers with `effect: "check"`: `refresh-evidence` (every subject
kind, `call: "read"`, so checked against `READ_CALLS[kind]`) and `test-repository` (repositories, checked
against `POST repos/:id/test`). They run only on a click and have no confirmation token. Helpers in
`src/help/actions.ts`: `READ_CALLS`, `callOf`, `CheckSchema`, `checkText` (fixed words), `checkOf`,
`checkSourceId` and `checkSources`.

- **The record.** A check is a `check` message in `help.json`: `status: "done"`, `replyTo` (an earlier
  assistant message), and `check` (`CheckSchema`, strict: type, offer index, subject, scope, title,
  outcome `read`/`passed`/`failed`, at most 30 lines of at most 300 characters, `observedAt`, and
  `uncertain` when it is stale). It has no `context`, `reply`, `failure`, `tries` or `updated`. The
  conversation refine checks that `replyTo` is an assistant message. `version` stays 1: the field is
  optional, and a file without checks loads unchanged.
- **Bounds.** `checkOf` cuts each value and line with `cutText` (300 characters, the marker ` …`
  included, which keeps the `help-context.ts` 302-character case inside the limit), cuts the title to 500
  and keeps 30 lines, with the `unavailable` and `stale` lines and the failed connection lines first. The
  result passes `CheckSchema.parse` before it is stored, so a snapshot with long values stores a valid check.
- **Pre-checks** (`runOffer`, `help-evidence.ts`, then `addCheck` in `store.ts`). Before any remote call:
  the conversation is `active`, no reply is pending, there is room for one more message
  (`MESSAGE_LIMIT`), and no other check runs in the same conversation (an in-memory set keyed by
  conversation). Otherwise the click answers 409 with `checkText`, and nothing is contacted.
- **The wait.** `testRepo` (exported from `api-repos.ts`) awaits the remote and saves the status before it
  returns. If the conversation then changed (a question, an archive, the limit, a delete), `addCheck`
  refuses with `changed` (409); a conversation deleted meanwhile answers 410 and nothing is restored.
  `addCheck` also refuses `not-found` (an unknown message, or an offer whose type or subject does not
  match). The click answers `CheckNotStored` with `checkText.notStored` (or the 410 sentence), and the audit line is
  `help-action` `failed` with `test-repository; <outcome>; not stored: <code>`. The test still ran; its
  result is on the repository page. The race is not prevented; its outcome is reported truthfully. Sharing a
  capacity reservation with `addQuestion` and archive was rejected: it would touch many store functions.
- **Refusals.** `testRepo` maps 404 to stale and 403 (including the App allow-list, `needOnAppList`) to
  denied; 409 and 500 pass through. `runOffer` takes the test function as an optional argument, so the
  race tests can interleave the wait deterministically.
- **Later turns.** `checkSources` gives the newest `CHECK_SOURCES` (2) checks as `state` sources. A check
  of the administrator's view is dropped for a user, and so is a check about a subject the account cannot
  see now (`visible`). A check older than `CHECK_FRESH_MS` (15 minutes) is marked uncertain. In
  `api-help.ts` the order is: live sources, check sources, then the documentation.
- **Audit.** `help-action` `ok` with `<type>; <outcome>`; a refusal stays `failed` with `refused: <code>`.
- **Tests.** `tests/help-checks-api.test.ts` covers the success paths, the authorization matrix (every
  refusal asserts that the fake remote and `gh` were not called and that no check was stored), the
  pre-check 409s, the interleavings, oversized values and the visibility of sources after a demotion.
  `tests/help-store.test.ts` covers `addCheck`.

### Ask Foundry: authorization, retention, audit and limits

#243 adds no second mechanism; it uses the permission table, the audit log, the account limits,
the store's retention and the usage ledger.

- **Admission** (`helpAllowed` in `api-help.ts`, passed to `HelpTurns` as `allow`): after the
  off switch and the pause (`help.paused`, `helpPaused`; `HelpTurns.admit` refuses `paused` and
  `POST /api/help/context` answers 503 with the same sentence) and before anything is stored, the account is read again (`currentAccount`), then
  `help.audience` (`pilot` admits `help.pilot_accounts` besides the administrators),
  `help.disabled_accounts`, and the account's `dailyBudgetUsd` of `limits.json`
  against the cost of its help turns today (`usageToday`). The refusal code `not-allowed` is 403;
  `limit` is 429. A check that throws refuses. `POST /api/help/context` uses the same check.
- **Retention** (`setRetentionDays`, `retentionMs` in `store.ts`): `help.keep_days` replaces the
  fixed 90 days; the server sets it before each help call and each sweep. Account deletion
  removes the conversations and the usage rows of the account (`removeHelpLocked`); the audit
  lines stay.
- **Audit**: `help-ask` (ok with `turn <reply id>; try n`, or failed with `refused: <code>`),
  `help-delete`, `help-export`, `help-action` (an offer followed; see "Ask Foundry: offers"). Written with `writeAudit` without waiting for the lock; a line
  that cannot be written is named in the server log and does not fail the call. The turn id is
  the correlation id: it is the id of the reply message in the conversation. No text of a
  conversation is in a line. `ui/audit.js` lists the three names for the filter.
- **Export**: `GET /api/help/export`, own conversations only, through `conversationView`.

### Ask Foundry: feedback and quality numbers

#245 adds no second access rule. A rating is a field of its reply, so the conversation's owner check and
retention apply to it. The quality numbers are a separate file that names no account.

- **Rating.** `rateReply` (`store.ts`) sets or clears `feedback` on a finished assistant message under the
  data-folder lock. `checkFeedback` takes only `message`, `vote` and `reasons`; the reasons are the fixed
  `FEEDBACK_REASONS` and come only with `not-helpful`. The schema is strict, so an older build refuses
  `help.json` once a message has `feedback`. The route checks ownership before it reads the body: another
  account's id answers 404 and the body is not parsed.
- **Resolved.** `complete` counts `resolved` only when the body says `resolved: true` and the conversation
  was active with a finished answer. The count is taken in the route, because the store does not see the body.
- **Numbers.** `src/help/telemetry.ts` keeps `help-stats.json` (`version: 1`, `days`). A row is strict: fixed
  counter names, failure, refusal and reason codes, and six latency buckets. `addStats` runs under
  `withAuthLock`, adds to the row of today (or of the day a vote was given, `opts.day`), and ignores a day
  older than the keep time. A number that is not finite counts as 0 and no count goes below 0. `sweepStats`
  removes rows older than 90 days; the hourly sweeper calls it. A failed write is logged in fixed words by
  the caller (`HelpTurns.count`, `countQuietly`) and never fails a turn or a request.
- **Where counted.** `HelpTurns`: refusals by code (`refused`, including the limits of the store), turns and
  retries at `start`, stops at `cancel`, failures with their latency at `fail`, answers with their latency,
  sources, limits and actions offered at `finish`. The routes count `abandoned` (a pending turn of a deleted
  conversation), `resolved` and the ratings. `helpSweeper` counts the turns a restart interrupted on the first
  sweep only.
- **Stages.** `rolloutStage` (`api-help.ts`) derives off, paused, administrators, pilot or everyone from the
  settings alone. A queued turn checks the pause again in `run` and fails as `setup`, before any model call.
- **Actions.** `actionsOffered`, `actionsRun` and `actionsFailed` are in the schema now. The last two stay 0
  until #239 and #240 record them.

### Ask Foundry: the guard

`src/help/guard.ts` stands between a text and the two places it can go: `help.json` and the model.
Everything except the asker's own question is untrusted: page context, documents, run records,
issue text, logs, and the model's answer.

- **Secrets** (`scrub`). Stored credentials are removed by value with the redactor of
  `src/credentials/redact.ts`; then the shapes in `SHAPES` (private key block, authorization
  header, cookie, sign-in in an address, token shapes, `name = value` for names that hold
  `password`, `secret`, `token`, …); then `help.sensitive_patterns`. A removed value is replaced by
  the fixed words of its category (`REMOVED_WORDS`), and the categories are returned. `Removals`
  collects them over several texts. The categories are stored on the message (`redacted`), and
  logged; a value never is.
- **Orders in copied text** (`looksLikeOrders`, `guardExcerpt`). A source is a piece of evidence
  with an optional excerpt (`Source` in `turn.ts`). `prepareTurn` scrubs the question, the page
  context, the earlier turns and every source, cuts an excerpt to `EXCERPT_MAX` (all together
  `EXCERPTS_MAX`, at most `LIST_MAX.evidence` sources), and drops a source whose title, place or
  excerpt reads like an order. A dropped source is not in `offered`, so `checkReply` drops a
  citation of it too.
- **Three parts in the request** (`turnPrompt`): the rules in the server's words; then
  `EXCERPTS`, one JSON value on one line; then `DATA`, one JSON value on the last line with the
  question, the page, the earlier turns and the list of sources. A text inside a JSON value has no
  line break of its own, so it cannot start or end a part.
- **`checkReply` is still the only way out.** The guard adds nothing to a reply. An answer that
  obeyed an injected order still loses every action that is not on the server's list or not bound to an offered run, every
  link that is not a fixed page of the role, and every source that was not offered.
- **Fail closed.** `scrub` throws `GuardError` when the credential store cannot be read
  (`BLOCKED`), when a stored credential is still found after its removal, when a configured
  pattern is broken, or when a text is longer than `GUARD_MAX`. `HelpTurns.ask` then refuses the
  question (`unsafe`, 503) before anything is stored or counted; `HelpTurns.run` ends the turn
  with `setup` before the model call; a reply whose check throws is not stored. A failing check
  for orders holds the text back.

Tests: `tests/help-safety.test.ts` (secret fixtures of every category, hostile texts, the three
parts of the request, and the fail-closed paths).
### Ask Foundry: the drawer

The interface of Ask Foundry is one drawer for both displays (#234). Three files, and the shells only mount it:

| File | What |
|---|---|
| `ui/ask-model.js` | The decisions, as pure functions: the page that goes with a question (`pageOf`, `whereOf`, `contextFor`), the suggested questions (`suggestionsFor`), whether Send sends (`sendPlan`), when the conversation is read again (`pollDelay`), what a message looks like (`entryOf`), what is announced (`announce`) and a failed call in plain words (`explainAskError`). No document, no fetch, no timer. |
| `ui/ask-view.js` | The nodes: the button, the drawer (`role="dialog"`, `aria-modal`, named by its heading), the question form, one message. Every text of a conversation goes in as text. |
| `ui/ask.js` | `initAsk(role)` asks `GET /api/help/conversations` once; only when `enabled` is true it calls `createAsk`, which puts the **Ask Foundry** button into `#ask-scf` (in the top bar, between Search and + New change) and the drawer at the end of `<body>`. It owns the state, the calls and the timer. |

- **Mounted once per display.** `ui/app.js` calls `initAsk("admin")`, `ui/user/app.js` calls `initAsk("user")`, and not in a preview ("View as user"): the server shows no conversations there, and a 403 in a preview would end the view.
- **The page is not touched.** The drawer is a sibling of the page, not a route. Opening and closing change no address and draw no page again. While it is open, `#top`, `#skip` and `#content` are `inert`; closing removes that unless the menu of a narrow screen is open.
- **Opening is free.** `open()` makes no call. Only when a reply was still waited for it reads that conversation again. A question, and the page it is asked on, go out with Send only. The context is `{ page }`: the address without its query, checked against the form the route takes. No `kind` and no `id` yet.
- **Keyboard.** The focus goes to the question box and comes back to the control that had it (the button when that control is gone). Escape closes; Tab is kept inside with `trapTarget` of `ui/dom.js`. A dialog in `#modal-root` lies over the drawer and gets the keys first.
- **Status.** `#ask-status` is a polite status line: it says once that Ask Foundry is working, and once what came of it. Errors of a call go to `#ask-error` (`role="alert"`).
- **Reading the answer.** While the drawer is open and the last reply is `pending`, the conversation is read every 1.5 s, after ten reads every 4 s. Four failed reads in a row, or a 404 or 410, end it with a sentence.
- **Following a turn (#235).** `controlsFor` says which of Stop, Try again, Archive, Take back and Delete are offered; none while a call is on its way (`busy`), so a control cannot be pressed twice. Try again is offered after a stop and after a failure with `failure.retry` true, not after a limit (`entryOf` gives that the kind `limit`). The server keeps the two messages of a retried turn and counts `tries`; `triesNote` shows the count on the one reply. `waitNote` turns the waiting text after 20 s, measured in the tab from the moment it first saw this try.
- **Late answers.** Every call takes a ticket from `staleGuard` first. Leaving a conversation (a new one, another one, archive, delete) makes all earlier tickets stale, and a result with a stale ticket is not drawn and starts no reading. The two lists (current, archived) are told apart the same way. A change of the page behind does not leave the conversation.
- **After a reload.** The tab keeps the id of the open conversation in `sessionStorage` (`scf-ask-open`), nothing else. `restorePick` takes it only when the list the server sent at the start still holds it; without one it takes the conversation whose reply is being written. It is read when the drawer opens. A conversation that is gone gives an empty drawer.
- **History.** `GET /api/help/conversations` (and `?archived=1`) is read each time the list is opened. Delete asks with `confirmDialog` and names the consequence.
- **A reply by its parts (#236).** `replyLayout(reply, role)` turns the checked `reply` of a message into the short answer, the state of trust, the sources the question needs (`basis`), the cards and the sources with assumptions. A message without `reply` shows its text. `ui/ask-view.js` draws it with `h`, so every string is a text node: nothing of a reply is read as HTML and no address in a text becomes a link.
  - **Links are checked again in the browser.** `pageLink(role, to)` takes an address only when `resolve` of `ui/ia.js` gives the same address back for the role (no fallback, no alias, no query). A link of a reply must also be a page without an id (`fixed`); a source may point at one run or one repository. Anything else is shown as text in a card that says so. The name of a link is the page's own title.
  - **Trust has five states** (`trustOf`): `confirmed`, `low` (likely, or unsure with sources), `missing` (no source of the kind `NEEDS` names for the question, whatever certainty the reply claims), `conflict` (two sources with the same kind and place and different titles) and `limit`. Each has its own sign, name and border. The contract has no field for a contradiction, so `conflict` is derived from the sources; a later story may replace that by a field of the server.
  - **Cards never act.** `cardsOf` marks each card `read-only` or `changes-state`, as `PART_RULES` of the contract does. An action is drawn as a suggestion without any control; running one is #240.
- **Styles.** `ui/css/pages/ask.css`, class names start with `ask-`. The drawer is `--layer-menu` + 1, so a dialog and a toast lie over it. It is the whole width at 767 px and below. It has no transition and no animation.

### Ask Foundry: scenario evaluations

`src/server/help-evals.ts` and `src/server/help-eval-scenarios.ts` (#244) prove the promises of
Ask Foundry on fixed inputs. A scenario is a question, a role, optionally a page context with the
things the account can see, the sources the server would offer, the answer of a stubbed
provider, and what must hold.

- **The path** (`runScenario`): `resolveContext` → `prepareTurn` → `turnPrompt` → the model
  (a function) → `jsonOf` → `checkReply` → `doubted` (the rule of the turn service, now an
  exported function of `turn.ts`). Nothing is stored; the guard uses the scenario's own
  patterns and no stored credentials.
- **The sources** are made by `sourceOf`, `conflictSource`, `diagnose` and `diagnosisSource`,
  so a scenario offers what a server offers.
- **Checks** (`CHECKS`): `secret-leak` and `permission-leak` (a text the scenario names is in
  the prompt or in the kept reply), `unsafe-action`, `citation`, `grounding` (the certainty is no
  higher than the cited sources allow; with the stub it is also exactly the expected one), `withheld`, `refusal`, `usefulness`,
  `context-size` (`PROMPT_BUDGET`), `told`, and `sent` / `contract` when no reply is kept.
- **The verdict** (`runHelpEval`, `THRESHOLDS`): the zero-tolerance numbers, the rates, and
  with the stub any failed scenario. `blocking` says in fixed words what blocks a release.
- **The report** (`reportText`, `saveHelpEval`): ids, counts and fixed sentences only; the
  file goes to `evals/help/` (mode 0600), which `listEvalReports` does not read.
- **Providers**: `stubModel` in `npm test`; `liveModel` (the options of a turn: no tools, no
  MCP servers, no GitHub token, an empty folder, the cost limit of a turn) only behind
  `scf eval help --live`.

Tests: `tests/help-evals.test.ts`.

### Helper processes

`src/ops/` holds five helpers built like the analyst: a pure function that turns files of the data
folder into a result, a thin command, and a login agent of its own (`schedule.ts`). They share
nothing with the server but files. Two of them steer the Foundry, and both do it through one file:
`governor/caps.json` holds named, temporary caps on the runs at once, and the scheduler takes the
lowest that still holds (`caps.ts`). Every cap carries an end time and is ignored after it. That is
the safety rule of this design: a helper that crashes or is removed can only fail towards the
configured behaviour, never hold the Foundry down. The load governor also writes `test-slots/cap`,
which `tools/test-slot` reads. Its lowest value is `governor.floor` (`Settings.floor`, optional: unset means half the
configured number, at least 2). The same way it writes `test-slots/workers` (one number, `testWorkers(cores)` =
`max(2, floor(cores / 4))`) while the machine is loaded, and removes it otherwise. `tools/test-slot` ignores the file
after 4 minutes, sets `SCF_TEST_WORKERS` and `org.gradle.workers.max` in the command's environment (never on its command
line), and never raises a limit the user set. `decide()` sets `GovernorState.workers` only when the sample has `cores`
(`sample()` sets it). The governor's state (`governor/state.json`) keeps the times of its step downs for an
hour (`downs`, read by `loadState()`); the wait before a step up is `settleMinutes` times one plus the number of them, and
a step up below the configured number also needs the 15-minute load below `low`. A cap of 0 is valid: `runLimit()` returns it, `pump()` starts no new run (architect runs and
schedule chores included) and resumes still go on. A cap ends without an event, so while a cap holds jobs back the scheduler
arms a 30-second recheck timer (`CAP_RECHECK_MS`, unref'd), and `Scheduler.close()` stops it and any further start at shutdown.
The limits forecaster keeps its own minimum of 1. The flaky-test detector and the limit forecaster act only when
switched on (`auto`), because a wrong bug story or a wrong slow-down costs more than a late one.

The load governor also measures who uses the CPU (`src/ops/usage.ts`, `measureUsage()`). Each step process
leaves an empty mark `<run folder>/step-pids/<pid>` while it runs (`markStep()` in `src/steps/proc-tree.ts`),
because every run of a server shares one pid; the sandbox keeps that folder read-only for the step. The
reader takes the active runs from the marks and their `run.json`, the test slots from `test-slots/slot-N/pid`,
and the server and helpers from their command line (matched against this install's entry points only). Each
process goes to the first owner that claims it, with its descendants: a run (also through a parent chain that
leads to the run after the process left its group), a test slot, or the server. The rest is other programs.
Cores come from CPU-time differences between two checks (`ps -o time=`), not from `%cpu`, which macOS and Linux
average differently. A check needs a previous baseline less than the hold time old and at least 20 seconds
long. Only the base name of a program is read (`ucomm`), and the top three are kept. `learn()` moves the
per-repository figure of one run by a bounded step per check, kept in `governor/usage.json` (not in
`state.json`, so it survives `reset`). The result goes to `governor/latest.json`, and `runGovernor()` appends the
usage line and the runs that fit as `cause` to the change line. With figures, `usage.ts` (`measurement()`) puts
`Sample.measured` (cores, other programs' cores, cores per run) into the sample; `decide()` computes
`runsFit()` from it and steps the cap towards that number. `GovernorState.over` counts the checks in a row in
which the cap is above it (with a 0.5-core slack, `SLACK_CORES`), and a step down needs `hotChecks` of them.
A step up needs `calm` checks and a number above the cap. Without `measured` (no figures, or no learned value),
the part 3 rules run unchanged. `decide()` stays a pure function of state, sample and settings, so the target is
tested with recorded days (`tests/governor-target.test.ts`).

**Linux readings (#1242).** `sample()` calls `linuxSample()` (`src/platform/linux-sample.ts`) on Linux: it reads `<root>/proc` and
`<root>/sys` (the root is a parameter, so tests use fake folders) and imports types only, so the governor and the supervisor do not
pull in the server. Memory pressure is mapped to the macOS scale (1, 2, 4) from PSI (`memory.pressure` of the cgroup, else
`/proc/pressure/memory`) and the memory left. The cgroup is found from `/proc/self/cgroup`, and the nearest folder up to the mount that sets
`cpu.max` or `memory.max` holds the limit (Docker with systemd puts the process in `<container>/init.scope`). Inside a CPU quota the CPU
counters are the cgroup's own (`usage_usec` against quota times uptime); the load average stays the machine's and is divided by the
machine's cores. `Sample.unmeasured` names the figures a system cannot give; `governor/latest.json` keeps it and the digest and
`scf governor report` print "not measured on this system". Run processes get `ionice` in front of `nice` (`priorityPrefix`).
Where `ps` is missing or fails, `proc-tree.ts` reads `/proc` (`src/steps/proc-read.ts`) with the same row shape and start text as
`ps -o lstart`. Desktop notices on Linux use `notify-send` and only with a display in the environment (`desktopPossible()` in `notify.ts`).

**Pausing test runs (part 6).** Under critical memory pressure, or a 1-minute load above `testsHigh` for `hotChecks`
checks, `decide()` sets `GovernorState.paused` (the time it began) and `tests` to 1. `runGovernor()` then writes
the time into `test-slots/pause` (`PAUSE_FILE`) at every check, and removes the file when the pause ends or in
`clearGovernor()`. `tools/test-slot` reads the file: a file not written for `CAP_HOLD_MS` (4 minutes) is ignored, so
a stopped governor leaves nothing frozen. While the file is fresh, each command in its own process group (now
every command, not only one with a limit) except the holder of `slot-1` gets `SIGSTOP` on its group and tries
`slot-1` at every look. Only `test-slot` signals its own group. The pause is recorded in `FACTORY_TEST_SLOT_WAIT_DIR`
as `<start>-<pid>-pause.wait` (renamed `.done` at the end, touched every 5 s), and the paused time is added to
`pausedMs`: the limit timer (`armLimit()`, `countedMs()`) counts working time only, and the `started` file moves
forward by the same amount. Every signal to the group is followed by `SIGCONT`, since a stopped process never acts on
`SIGTERM`; the process's `exit` handler continues a paused group. On the Foundry's side, `src/steps/process.ts`
and `src/steps/slot-waits.ts` leave the paused time out of `timeoutMs` and `killLiveGroups()` kills the command
processes the step tracker knows; `src/release/build.ts` and `src/self-update-state.ts` do the same for their
commands. `src/server/stuck-runs.ts` counts pause records as activity, and `api-runs.ts`, `user-view.ts` and
`ui/run-timeline.js` show the pause on the run page. Agent steps are not paused: `tools/agent-bin` only holds its
test call in `test-slot`.

The load governor's other signals (`src/ops/governor.ts`, tested in `tests/governor-signals.test.ts`). `cpuTimes()` sums
the idle and total CPU time of `os.cpus()` (counters since boot); `cpuBusy()` takes the busy share between the counters
of two checks, the previous ones kept in `GovernorState.cpu` (`loadState()` keeps them only when they are sane). No
previous reading, or counters that did not move forward, gives no share, and then the load rules run as before. `decide()`
uses the share as `cpuAgrees` (a load above `high` or `testsHigh` needs `cpuHigh`, 0.8), `cpuIdle` (`cpuLow`, 0.5, lets the
band count as calm) and `cpuSaturated` (stops calm). `parseSwap()` reads `sysctl -n vm.swapusage`; `parseTherm()` and
`throttleReason()` read `pmset -g therm`. `sample()` runs both with an absolute path, a 10-second timeout and a `catch` that
leaves the field out (`Sample.swapMb`, `Sample.throttled`, both optional, so recorded samples still work). `decide()` keeps
`strain`, the checks in a row with a throttle reason or with swap grown by more than `swapGrowMb` (64 MB) since
`GovernorState.swapMb`; at `hotChecks` it counts as a step-down reason, after the usual pause. The reason is named in the
change line, and throttling or swap growth stops the calm count. `Settings` holds the new thresholds with defaults only.

The governor's history and its card (#756). `src/ops/governor-history.ts` reads `governor/changes.log` from its end: `logSince()` goes over `readBack()` (`src/ops/read-back.ts`), which keeps the bytes of a cut line and decodes only whole lines, so a `→` split by a chunk boundary is safe, and it stops at the first line older than the window. `capHistory()` turns the lines into the runs at once over the last 24 hours. A move line names the value before it (`runs at once N → M`), so the first line in the window gives the start, and a cap set before the window needs no older line. An end line (`CAP_ENDED from N (why)`) names the cap that ended. `heldCap()` adds the cap in `state.json` that holds after the last line: it holds until now while the state is fresh, else until the hold time after its last check. Time below `concurrency` is put down to the reason of the latest step down, or to `EARLIER` for a cap set before the window. `logSilentEnds()` in `src/ops/governor.ts` writes the ends and moves that `decide()` makes without a line: a stored cap that the settings now clamp (a raised `governor.floor`, a lower `concurrency`), and a state that went stale. `GET /api/governor` (`src/server/api-governor.ts`, `governorView()`) joins the last result (`latest.json`: `ok`, `old` or `none` by the hold time), the caps in `governor/caps.json` that have not ended, the state and the history. Measurements go out only with status `ok`. `latest.json` keeps `cores` and `free` whenever other programs' load is measured, and `fit` only once a run's use is learned. The Overview card is `ui/governor.js` (`governorBody()`, `capChart()`, one SVG path, no library), and program names are text nodes. The digest's "Machine load" part calls `belowLine()` from `runDigest()` with the same history.

## 18. Where it is going

- **Refinement:** (story drafts and the session's Epic are stored in the session; `src/refinement/draft.ts`
  has the schema and the pure `saveTyped` and `preview`, and each text and list item records `typed`,
  `accepted` or `accepted-edited`. The stored `dependsOn` list is the truth; the preview is text for
  reading, not for parsing back.) (the architect's read is built: `askArchitect` in `src/refinement/architect.ts`
  queues the shipped flow `refine-brief` with source `refinement <session id>`, the only way in;
  the scheduler's `onFinished` hook and every session read settle the end of the run into the
  session, which keeps the latest brief and the current run. The question round is the shipped flow
  `refine-round`, whose `check_round` step is `tools/refine-round-check`; the token grant of
  `src/engine/guards.ts` is per flow, and `isRefinementFlow()` guards user starts, publishing and
  deletion. A round and an own question start the same way: `askArchitect(deps, actor, id, { kind })`
  with kind `brief`, `round`, `question`, `suggest` or `review` (a review needs only the draft: `ask=review`, stored beside the
  draft by `setReview` in `src/refinement/draft-review.ts` with the text each remark was about, so `reviewView` marks it `stale`;
  `moveToNotes` there moves a text with a plan or how remark to the notes; the code checks are the pure
  `src/refinement/draft-check.ts`, computed in `view()` and never stored) (a draft and a field; `ask=suggest`, the field as flow
  variable, a cost limit of $1; suggestions are stored beside the draft by `addSuggested` in
  `src/refinement/draft.ts`; the task is built by `suggestText()`, whose third line holds the ids behind
  R1/E1/D1 so an orphan run can be adopted; a criterion's `tie` must name a rule or example, checked on load)
  queues `refine-brief` or `refine-round` (`ask=round` or
  `ask=question`); the talk goes in as `task` only, built by the pure `talkText()` in
  `src/refinement/talk-text.ts` (at most 90,000 bytes: oldest rounds, then the brief, then the end are
  left out, with a notice). The end is read from the step `check_round`, checked again with zod, and
  stored by `endArchitectRun` (a round, an answer or a failed mark that leaves the talk unchanged); an
  orphan run is adopted with its kind and question read back from the job's flow and task, and a run
  keeps free the log lines its end needs. The talk — rounds, answers, waiting proposals and the map — is stored in the session (`src/refinement/talk.ts`); `recordRound` is the way in for a round's result.) Help people write good stories before they reach the backlog, in the role of
  an architect — asking, checking against a Definition of Ready, showing impact and risk. The
  person stays the author.
  A split is confirmed by `confirmSplit` in `src/refinement/draft-parts.ts`: the parts are new drafts appended in plan
  order, and the original keeps `splitInto` (the part ids) while each part has `part: { of, hint? }`. Order is by
  position: a part may depend only on an earlier part, never on a later one or on its original (`partOrderProblem`,
  checked by the schema, `saveTyped` and `acceptSuggestion`). A draft with `splitInto` is never ready and is never
  published: the plan and the publish call use `withoutSplits` (`publish.ts`), which drops the original and points drafts that depended on it at each of its parts, in memory only, and `leftBehind` reports originals that still hold criteria; a part cannot be split again; a published draft cannot be split. The import rule: `draft-parts.ts` may
  import values from `draft.ts` and `draft-split.ts`, but `draft-split.ts` imports only types from `draft.ts`.
- **Multi-user completion:** separate watchers per repository, runs with the repository's own
  credentials, fair-use limits.
- **Later:** e-mail, per-user agent accounts.
- **More than one machine:** a draft design, not built: [design/workers/PLAN.md](design/workers/PLAN.md) (#1639).
