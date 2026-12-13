# SonarQube Community in the Foundry: design

**Status: built in epic #1220.** How to use it: [user guide](../../USER_GUIDE.md#sonarqube). How to set up the server:
[setup guide](../../SONARQUBE_SETUP.md). This page says what was built and why it has this shape.

## What it is for

The Foundry already runs type checks and lint, the tests, and a Codex review. SonarQube adds fixed rules those do not
have: security hotspots, bug patterns, duplicated code and functions that are too complex. It adds a check. It does not
replace the Codex review, which judges a change against the issue and the plan.

## Decisions

| Question | Decision |
|---|---|
| Where does the server run? | Outside the Foundry, in a Docker container the owner starts. The Foundry knows only its address and a token, so it has no Docker dependency for the server. |
| Where are the settings? | Foundry-wide, in the block `sonar` of `config.yaml`: `sonar.url`, `sonar.scanner` (`docker` or `local`) and `sonar.scanner_image`. |
| Where is the token? | In the Foundry's credential store (Keychain or the encrypted secret file), never in a flow, a setting or a log, and never given to Claude or Codex. |
| Which project? | One project for each repository, `scf-repo-<id>`, with a **Scan with SonarQube** switch for each repository. |
| Where is the scan? | In `release-daily`, on `develop`, after its tests and build and before the release pull request is opened. A scan that fails never holds the release. |
| How are findings fixed? | With `sonar_fix` at `yes` (default): at most 3 rounds of Claude fixing a batch (`sonar_fix_size`), a guard that refuses fixes that hide a finding, the tests, a new scan, and a Codex review. |
| What may stay open? | A Medium finding, only when Claude and Codex both say SonarQube is wrong. The entry goes to `docs/SONAR_EXCEPTIONS.md` with a SHA-256 fingerprint of the flagged code. Blocker and High are always fixed. |
| How do fixes reach `develop`? | Like a story's change: merge, risky-path gate, tests, push. If the delivery fails, `develop` stays as it was and the pull request says why. |

## The Community edition limit

SonarQube Community Build analyses **one branch only, the main branch**, and has no pull-request analysis (see the
[feature comparison](https://docs.sonarsource.com/sonarqube-community-build/feature-comparison-table/)). So the daily
scan targets `develop`, once a day, and each repository keeps one project with a trend. The fix loop scans its local fix
branch under the same project to check a fix; that scan temporarily replaces the project's analysis until the next daily
scan of `develop`. A third-party branch plugin is not used, because SonarSource does not support it.

## Where the code is

- Server, settings and token: `src/sonar.ts`, `src/sonar-check.ts` (connection check).
- Projects: `src/sonar-project.ts`, `src/sonar-create.ts`, `src/auth/sonar-switch.ts` (the switch).
- Scan: `src/sonar-scan.ts`, `src/sonar-run.ts`, `src/sonar-lines.ts`, `src/engine/sonar-step.ts`, `tools/sonar-scan`.
- Fix loop: `src/sonar-fix.ts`, `src/sonar-guard.ts`, `src/sonar-claims.ts`, `tools/sonar-fix`, `tools/sonar-fix-guard`.
- Exceptions and delivery: `src/sonar-exceptions.ts`, `src/sonar-deliver.ts`.

## Stories of the epic

- #1293 to #1296 (1a to 1d): fix the findings in the Foundry's own code, with real test assertions, SHA-256 and no exported `let`.
- #1321 (2a): Foundry-wide SonarQube settings.
- #1322 (2b): the SonarQube token in the Keychain.
- #1323 (2c): the connection check.
- #1223 (3): a project for every repository.
- #1224 (4): scan `develop` before the daily pull request.
- #1402 to #1406 (5a to 5e): read the findings as a work list, the guard, the fix loop, Medium exceptions agreed by two models, and delivery of the fixes to `develop`.
- #1226 (6): the exceptions file for Medium findings.
- #1227 (7): this documentation and the website.

## The first draft, not chosen

The first draft scanned each story on a throwaway project `scf-<run id>`, gated on the lines a story changed, and had
per-watcher settings `sonar`, `sonar_url`, `sonar_required`, `sonar_fail_on`, `sonar_max_rounds` and `sonar_exclusions`.
None of this was built: there is no scan step in the story flow, no throwaway project and no changed-lines gate.

## Risks and how they are handled

- **Prompt injection through findings.** A finding quotes source text. The fix prompt treats it as untrusted data, and
  the guard refuses a change that hides a finding or weakens a test.
- **Load and time.** A scan adds a few minutes to the daily release, and the server needs about 2 to 4 GB of memory. The
  setup guide advises a separate machine when the one running the Foundry is busy.
- **A token that is too strong.** The setup guide has the owner make a user with only the rights the Foundry needs.
- **Leaving the machine.** The source goes only to the owner's own server. The setup guide says how to check the
  server's telemetry setting.
- **Failure of the fix and delivery.** A scan or a fix that fails does not hold the release. A checkout that cannot be
  put back, or a push whose outcome the remote cannot confirm, stops the run, so that nobody releases an unknown state.
