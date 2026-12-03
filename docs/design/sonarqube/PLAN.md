# SonarQube Community in the story flow: design draft

**Status: a draft. Nothing in this plan is built.** It describes a step for the story flow (`issue-gitflow`) that scans a
change with a SonarQube Community server the owner runs outside the Foundry. To set the server up, read
[the setup guide](../../SONARQUBE_SETUP.md); its steps up to "Try it by hand" work today and need no Foundry change.

## What it is for

The story flow already runs type checks and lint (`static_check_cmd`), the tests, and a Codex review. SonarQube adds
fixed rules those do not have: security hotspots, bug patterns, duplicated code and functions that are too complex.
It adds a check. It does not replace the Codex review, which judges the change against the issue and the plan.

## Decisions

| Question | Decision | Why |
|---|---|---|
| Where does the server run? | Outside the Foundry, in a Docker container the owner starts. The Foundry knows only its address and a token. | The Foundry never starts or stops it, so it has no Docker dependency and a stopped container cannot break the install. |
| Per repository? | A setting `sonar`, `off` by default, on each watcher like the other flow settings. | Some repositories (documentation, generated code) gain little. |
| Where is the token? | In the Foundry's credential store (Keychain), never in a flow, a setting or a log. | The Foundry's repository is public. |
| Where in the flow? | After the tests pass and before the first review. | The reviewer sees the scan and its fixes, and does not spend comments on what a rule can find. |
| Does Codex still review? | Yes. The review stays as it is, and checks that a Sonar fix did not change what the story does. | A rule-based scan cannot judge intent. |
| What if the server is down? | The step is skipped with a note on the run. `sonar_required: yes` turns that into a stop. | A stopped container should not stop every story by default. |

## The Community edition limit

SonarQube Community Build analyses **one branch only, the main branch**, and has no pull-request analysis (see the
[feature comparison](https://docs.sonarsource.com/sonarqube-community-build/feature-comparison-table/)). Stories live on
feature branches, so a plain scan would overwrite the main branch's history and two runs would collide. A third-party
plugin adds branch analysis, but SonarSource does not support it, so this plan does not use it.

**Chosen approach: a throwaway project for each run.** The scan uses the project key `scf-<run id>` on the story's
workspace and the project is deleted when the run ends. A sweeper deletes leftovers of runs that were killed.

Because every line of a fresh project counts as new, SonarQube's own "new code" quality gate says nothing here. The
Foundry decides: it reads the findings through the server's API and keeps only those on files and lines the story
changed (`git diff` against `develop`). The step passes when none of them is at or above `sonar_fail_on`.

Not chosen: one persistent project per repository for the story branches (history is overwritten, runs collide), and
a branch plugin (unsupported). The scan of `develop` after the merge, which keeps a real trend per repository, is
story 4 and optional.

## Settings (all per watcher; names may change in story 1)

| Setting | Default | Meaning |
|---|---|---|
| `sonar` | `off` | `on` adds the step to the story flow of this repository. |
| `sonar_url` | empty | Address of the server, for example `http://127.0.0.1:9000`. Required when `sonar` is `on`. |
| `sonar_required` | `no` | `yes`: an unreachable server stops the run instead of skipping the step. |
| `sonar_fail_on` | `high` | The lowest severity of a finding on changed code that must be fixed. Named after the server's own scale: check the names of your version. |
| `sonar_max_rounds` | `2` | How many times the step may fix findings and scan again. After that the run goes on, with the open findings on the run. |
| `sonar_exclusions` | empty | Paths the scan ignores, in addition to the repository's own `sonar-project.properties`. |

## Flow

1. **`sonar_scan`** (shell): checks the server (`/api/system/status` is `UP`), creates the project, runs the scanner on
   the workspace, waits for the analysis, reads the findings, keeps those on changed lines, and writes a short report.
2. **`fix_sonar`** (agent): runs only when there are findings to fix. It gets the report as quoted data, never as
   instructions. It may use the same commands as the other fix steps. It may not ignore a rule or add `NOSONAR`
   unless it says why in the report.
3. The tests run again for the new code (the Foundry already skips tests for a tree that passed), then the scan, up
   to `sonar_max_rounds`. The first review follows.
4. **Cleanup:** the throwaway project is deleted when the run ends, whatever the outcome.

## Risks and how the plan handles them

- **Prompt injection through findings.** A finding quotes source text. The report is fenced as untrusted data like other
  model input, and the step has no tools beyond the fix steps' own.
- **Load and time.** A scan adds a few minutes per story and the server needs about 2 to 4 GB of memory. The setup guide
  advises a separate machine when the one running the Foundry is already busy.
- **Noise.** Only changed lines count, and `sonar_fail_on` starts at a high level. The owner can lower it later.
- **Languages that need a build.** For Java the scanner needs compiled classes, so the build runs first.
- **A token that is too strong.** The setup guide has the owner make a user with only the rights the Foundry needs.
- **Leaving the machine.** The source goes only to the owner's own server. The setup guide says how to check the server's
  telemetry setting.

## Stories (drafts to paste into issues)

Do not label these for the Foundry until the owner has run the scanner by hand (setup guide, last section) and is happy
with what it reports.

### 1. Settings, credential and server check for SonarQube

As the owner, I want to switch SonarQube on for a repository and see whether its server answers, so that a scan can be
trusted later.

- The settings above exist with the defaults above, are checked (a bad address, an unknown severity), and show in
  Settings and in the watcher form.
- The token is stored with the other credentials and is never written to a log, a run record or a flow.
- A check calls the server and reports "reachable", "wrong token" or "not reachable", without a scan.
- A repository with `sonar: off` runs exactly as before; a test proves the generated flow is unchanged for it.
- Tests use a fake server. The user guide and the setup guide are updated.

### 2. The scan step and the changed-code gate

As the owner, I want each story scanned on its own throwaway project, so that findings on its changed code are known
before the review.

- `sonar_scan` runs after the tests and before `review_1`, only when `sonar` is `on` and the server answers.
- It makes the project `scf-<run id>`, scans, reads the findings through the API, keeps those on changed lines, and
  writes a report on the run. The project is deleted at the end of the run; a sweeper removes leftovers.
- An unreachable server skips the step with a note, or stops the run when `sonar_required` is `yes`.
- A run killed halfway leaves no project behind after the next sweep.
- Tests use a fake server and cover: reachable, unreachable, a finding on a changed line, a finding on an unchanged
  line, a deleted project.

### 3. Fixing findings, and the review of the result

As the owner, I want the agent to fix findings on changed code, and Codex to review the result, so that the change
ends up better and still does what the story asked.

- `fix_sonar` runs when the report has findings at or above `sonar_fail_on`, for at most `sonar_max_rounds` rounds.
- The report is passed as fenced data. The step may not add `NOSONAR` or turn a rule off without saying why.
- The tests and the scan run again after a fix. The first review sees the report and its fixes.
- After the last round, open findings go on the run and in the story's status comment; the run is not stopped by them.
- Tests use a fake agent and a fake server. The user guide says what to expect.

### 4. Optional: scan `develop` after the merge

As the owner, I want `develop` scanned after each merge, so that a trend per repository builds up on the server.

- One persistent project per repository, analysed after the merge into `develop`, never blocking it.
- The setup guide says how to read the trend and set the "new code" period.

## Open questions for the owner

- Which repositories first? A small one with good tests is the best trial.
- Does a repository need its own rule set (a Sonar Quality Profile), or is the default enough?
- Which paths to exclude (generated flows, test data, screenshots)?
- Which machine runs the container?
