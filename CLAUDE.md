# claude-factory — notes for coding agents

An AI coding factory: YAML **flows** of agent steps (Claude Code / Codex CLI) and shell steps, run
headlessly against git repositories, with a web UI and GitHub watchers. Node.js + TypeScript (ESM),
no frameworks. This repository is **public** — never commit private data, paths or secrets.

## Commands

```bash
npm ci                 # install
npm run build          # TypeScript → dist/ (the CLI runs from dist/)
npm test               # vitest; ~40 s; must pass before anything is committed
npm run flows          # regenerate flows/*.yaml (node scripts/build-flows.mjs; see below)
```

## Layout

| Path | What |
|---|---|
| `src/engine/` | Runs a flow: steps, jumps, budgets, resume (`runner.ts`, `execute.ts`, `state.ts`) |
| `src/steps/` | Step runners: `claude.ts` (Claude Code CLI), `codex.ts`, `shell.ts` |
| `src/agents/` | Picking agent/provider/model, fallbacks on limits |
| `src/flow/` | Flow schema (zod) and loading; `blocks.ts` for the block library |
| `src/monitor/` | The monitor: detectors, findings store, the `Monitor` check (`detectors.ts`, `work-detectors.ts`, `findings.ts`, `monitor.ts`) |
| `src/queue/` | Scheduler (concurrency, locks), GitHub watchers, dependencies |
| `src/server/` | HTTP API (`api-*.ts`) and the server; the UI calls it |
| `ui/` | Web UI: plain JavaScript modules, no build step, no framework |
| `flows/` | Built-in flows — **generated**, do not edit by hand |
| `blocks/` | Reusable step blocks (YAML) |
| `tools/` | Helper scripts the flows call (`$FACTORY_TOOLS/…`) |
| `scripts/build-flows.mjs` | Generates `flows/*.yaml` from `blocks/` and code |
| `website/` | The public website (spaghetti-code-foundry.com): `build.mjs` turns `docs/` and `website/content/` (how-to guides, home, features, FAQ) into `website/dist/`; deployed by `.github/workflows/website.yml`. Edit the docs or the content, never `dist/` |
| `docs/` | `USER_GUIDE.md`, `DESIGN.md` (how it is built), `LESSONS_LEARNED.md`, `FLOW_AUTHORING.md` (flow format for AI assistants), `CHANGELOG.md` |
| `tests/` | vitest; `tests/fixtures/` has fake `claude`, `codex` and `gh` |

## Rules

- **Never edit `flows/*.yaml` directly.** Change `scripts/build-flows.mjs` (or `blocks/`), run
  `npm run flows`, and commit both.
- **Tests never use real services.** They use the fakes in `tests/fixtures/` (fake `claude`, `codex`,
  `gh` on PATH, a bare git repo as the remote). Extend the fakes when a flow needs a new call.
  `tests/setup.ts` gives every test run a temporary data folder — never read or write the real
  `~/.claude-factory`.
- Every change comes with tests, and `npm run build && npm test` passes.
- **Every API route needs a rule** in `src/server/permissions.ts` and an example in
  `tests/permissions.test.ts`.
- **The website is built from the docs.** `npm run website` must pass: it fails on a broken link, anchor or image in `docs/` or `website/content/`. A new user-guide chapter needs a line in `website/content/guide-descriptions.yaml`.
- **Add a line to `docs/CHANGELOG.md`** (under "Unreleased") for every change, and update
  `docs/USER_GUIDE.md` when behaviour users see changes. If the flow format changes, update
  `docs/FLOW_AUTHORING.md` too — `tests/guide.test.ts` checks its examples.
- No new dependencies unless the issue asks for one.
- **Keep the test suite fast.** Every story runs it, so its length is the speed of the Foundry. Write
  unit tests (call the function, no server, no git repository, no child process) unless the issue is
  about a flow, the watcher or the server as a whole. Wait for the event you expect, never for a fixed
  time. One test file should finish in a few seconds on a quiet machine; when an end-to-end file grows
  past that, split it or move cases down to unit tests instead of adding to it.
  A decision made by one shell step of a flow (a gate, a check) is tested with `runShellStepAlone()`
  (`src/flow/step-harness.ts`; see `tests/review-gates.test.ts` and `tests/size-gate.test.ts`), about 0.1 s a case:
  never start a story or release run for it. `tests/gitflow.test.ts` keeps one end-to-end case per gate, for its wiring.
- **Code rules** (from the SonarQube scan, #1194), in `src/`, `ui/`, `tools/`, `scripts/` and `website/`:
  - Every promise is awaited, returned or caught. In `ui/`, show the error the way that screen already does.
  - `sort()` gets a compare function. Keep the plain `<` / `>` order where a list is stored, hashed or compared.
  - `reduce()` gets a start value; `map` and `filter` get an arrow function, not a function with other parameters.
  - `Number.parseInt` / `Number.parseFloat` / `Number.isNaN`, not the globals. No `return` or `throw` in `finally`.
  - Regular expressions stay fast on long input (issue text, logs): no nested or overlapping quantifiers; group
    alternatives before anchoring them.
  - Every test has an assertion that can fail, written in the test itself, not only inside a helper. A `*.test.ts`
    file declares at least one test of its own. Write invisible or text-direction characters as escapes, also in
    regular expressions (no raw control characters).
  - A `try` only catches a promise that is awaited inside it. No async work in a constructor.
  - Pass a function only the arguments it takes. Do not export a `let`: export a function that reads the value.
  - A loop's condition changes where the reader can see it, and a loop runs more than once or is not a loop.
    A function does not return the same value on every path.
  - `Math.trunc`, not `| 0` or `~~`. Use `in` only on a value checked to be an object. No object literal as a
    default parameter value. No number literal that loses precision.
  - New hashes use SHA-256, not MD5 or SHA-1. Anything secret or hard to guess uses `node:crypto`, not `Math.random`.
    Only this computer is reached with plain `http`.
  - In HTML and UI code: every input, select and textarea has a label, and no `autofocus` attribute.
  - When you fix a finding of a rule that is not listed here, add the rule here (and to the `typescript` or `nodejs`
    skill when it fits other repositories) in the same change. The SonarQube fix loop does this itself for the rules it learns: the
    Foundry-kept section of this file, and a pull request to the `typescript` or `nodejs` skill (#1484).
- Security rules: enforce permissions on the server; never put untrusted text (issue text, step
  output, task) into shell commands — use the `$FACTORY_…` environment variables; secrets never
  appear in API responses, logs or agent environments.
- Keep backward compatibility for existing installs (config, runs, flows, watchers, the markers in
  GitHub comments such as `<!-- claude-factory run=… -->`).
- Plain, short English in user-facing text and docs.

<!-- spaghetti-code-foundry:review-rules:begin -->
## Review rules (kept by the Foundry)

- Never let a failed write or recovery step fall through to a destructive overwrite; stop and report so the earlier record survives. (review finding error-handling, seen in 16 stories, since 2026-12-26)
- When data formats change, block newer writers from producing fields that older readers reject, and test the mixed-version case. (review finding compatibility, seen in 9 stories, since 2026-12-26)
- Make replay and retry idempotent with a stable event ID, and give every spawned process a bounded timeout and a cleanup step. (review finding resource-cleanup, seen in 8 stories, since 2026-12-26)
- Handle every exit path, including unchanged and failed ones, and release locks only after the protected change is finished. (review finding concurrency, seen in 7 stories, since 2026-12-26)
- Write tests that fail if the real behavior breaks, by exercising the actual code path and cleaning up in a finally block. (review finding test-coverage, seen in 6 stories, since 2026-12-26)
<!-- spaghetti-code-foundry:review-rules:end -->
