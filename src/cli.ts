#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { parseArgs } from "node:util";
import { mirrorEnvPrefixes } from "./engine/template.js";
import { effectiveVars, resumeRun, runFlow, type RunSummary } from "./engine/runner.js";
import { previewFlowVars, watchPreviewText } from "./repos/watcher-preview.js";
import { loadSettingsRules } from "./repos/settings-rules.js";
import { recoverRunBeforeRead } from "./engine/running.js";
import { loadRun } from "./engine/state.js";
import { getRepo, listAllRepos } from "./auth/repos.js";
import { getUser } from "./auth/users.js";
import { effectiveRepoWatchers, listRepoWatchers } from "./repos/watchers.js";
import { FORCE_HINT, gateRun } from "./run-gate.js";
import { looksLikeGithubRepo, runTarget } from "./run-target.js";
import { listBlocks } from "./flow/blocks.js";
import { checkFlow } from "./flow/check.js";
import { pinBuiltinSkillsAtStart } from "./skills/registry.js";
import { factoryHome, flowDir, listFlows, loadFlow, parseFlow, resolveFlowPath } from "./flow/load.js";
import { startServer, type ApiContext } from "./server/server.js";
import { RESET_DRAIN_MS, closeResets } from "./server/forgot-password.js";
import { warmUpFromEnv } from "./server/warm-up.js";
import { startProgress } from "./start-progress.js";
import { previewsOf } from "./server/api-preview.js";
import { withServicesStopped } from "./services/supervisor.js";
import { confirmHeldStart, recordSafeRestart, settingsRestartFor, START_HELD_LINE, stayAfterHandover, type SettingsRestart } from "./server/api-restart.js";
import { otherRestartIdle, restartIdle, restartPauseFor, safeRestartFor, uncuttableRuns, watcherResumes, type SafeRestart } from "./safe-restart.js";
import { createRestartHandover, pinLazyModules } from "./restart-handover.js";
import { stopForContainer, stopGrace, stopsInContainer } from "./container.js";
import { inContainer } from "./platform/setup.js";
import { containerGatewayTrust, trustLine } from "./server/gateway.js";
import { DrainLimit, waitingRestart } from "./drain-limit.js";
import { SpikeLog } from "./memory-spikes.js";
import { memoryRestartGapMs, MemoryWatch, restartOnGrowth } from "./memory-watch.js";
import { createRestartGate } from "./restart-gate.js";
import { startHeartbeat } from "./heartbeat.js";
import { dataDir } from "./ops/schedule.js";
import { loadConfig } from "./config.js";
import { problemText, validateWatcherSettings } from "./repos/watcher-settings.js";
import { cleanRuns } from "./clean.js";
import { controlsReportText, runEval, runSafetyEvals } from "./evals.js";
import { Scheduler } from "./queue/scheduler.js";
import { DEFAULT_FLOWS, Watcher, loadWatcherFlow } from "./queue/watcher.js";
import { PreviewEnvService } from "./environments/preview.js";
import { currentPlatform } from "./platform/index.js";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { buildStamp, restartForNewSupervisor, restartOnNewBuild, supervisorCode, supervisorFromEnv, supervisorView } from "./supervise.js";
import { startSupervisor } from "./supervisor-start.js";
import { confirmStart, startAwaitsConfirm } from "./self-update-state.js";
import { SelfUpdater } from "./self-update.js";
import { envSummary, selfUpdateEnv, updaterEnvOptions } from "./self-update-env.js";
import { allTestSlots, configuredTestSlots, watcherTestCmds } from "./self-update-tests.js";
import { stuckRuns } from "./server/stuck-runs.js";
import { withSignal } from "./release/git.js";
import { reportDockerApi } from "./test-env-report.js";
import { configureTelemetry, exitAfterTelemetry } from "./telemetry/telemetry.js";
import { isImportPaused } from "./data/import-pause.js";
import { ensureInstall, retiredCommand } from "./data/install.js";
import { StatusComments } from "./queue/status-comment.js";
import { dataHomePending, defaultHome, dropEmptyHomeVars, prepareDataHome, setFactoryHome, watchDataHome } from "./home.js";
import { explicitHome } from "./home-migrate.js";
import { importHomes, importSwitchPending, settleInterruptedImports } from "./data/import-switch.js";
import { keepAbsolutePath } from "./safe-path.js";
import { runImageNeeded } from "./containers/run-image.js";

const usage = () => `Spaghetti Code Foundry (scf) — run custom flows of headless Claude Code + shell steps
("factory" still works as an alias for "scf".)

Usage:
  scf run <flow> --task "<text>" [options]       Run a flow against a repo
  scf resume <run-id> [--from <step>] [--force]  Continue a stopped/failed/interrupted run
  scf approve <run-id> [--note "..."] [--force]  Approve a run waiting at an approval step
  scf reject <run-id> [--note "..."] [--force]   Reject it (the flow's on_failure path runs)
  scf eval <suite.yaml> [--flows a,b] [--models sonnet,codex,ollama:qwen3-coder]
                                                 Benchmark flows/agents/models on sample tasks
                                                 (--claude-bin, --codex-bin, --gh-bin use other programs)
  scf eval safety [--claude-bin p] [--gh-bin p]  Run the offline safety suites in evals/safety; ends with 1 when a case fails
  scf eval help [--live]                         Check Ask Foundry against its fixed scenarios; no model is called
                                                 (--live: ask the model of help.model; each scenario costs a turn)
  scf clean [--older-than 7] [--purge] [--include-paused] [--dry-run] [--evidence-older-than days]
                                                 Remove old run workspaces/worktrees (branches kept)
  scf release-build init --repo <owner/name> [--write]  Suggest a .factory/release-build.yaml from the build files; --write opens a pull request
  scf flows [--repo <dir>]                      List available flows
  scf blocks [--repo <dir>]                      List reusable step blocks (the library)
  scf skills [--repo <dir>]                      List skill packages with trust, pin state and digest, and problems
  scf skills pin <id@version> <digest> [--replace]   Pin a listed skill package (copy the digest from the list)
  scf skills pin --builtin                       Pin the built-in skills that have no pin
  scf skills unpin <id@version>                  Remove a pin
  scf skills sources check [<file>]              Check a skill source list (default: skill-sources.yaml)
  scf skills profiles check [<file>]             Check the source profiles (default: skill-source-profiles.yaml)
  scf skills profiles evaluate <source-id>       Print PASS or BLOCKED per staged skill of a profiled source and the canonical skill per exclusive capability; reads only
  scf skills connectors                          List the reviewed skill source connectors
  scf skills import <source-id> [<file>]         Fetch the approved commit of a skill source into quarantine
  scf skills update <source-id> [--owner <@user>] [--reviewer <@user>] [--licence <id>]  Open a pull request that proposes the new upstream commit (never approves)
  scf skills update --due [--all]                Check every enabled source whose cadence is due; open or refresh its pull request
  scf skills scan <source-id> [<exceptions-file>]  Print the security report of a staged import
  scf skills assess <source-id>                    Print the workflow report of a staged import
  scf skills compare <source-id>                   Compare a staged import with the built-in java and spring-boot skills
  scf skills evaluate <source-id> [<technology>@<version> ... | --repo <dir>]  Report compatibility, tools, access, licence and overlap of a source; writes nothing
  scf skills promote check <source-id> [<exceptions-file>]  Print whether licence, findings and evaluations allow promotion
  scf skills overlap <source-id>                 Compare a staged import with the registered skills (canonical or conflict per capability)
  scf skills score <source-id> [<suite-file>]    Score the skills of a staged import and store the records
  scf skills effect <source-id> <skill-id> | <id@version> | <skill-folder> [<suite-file>] [--screen]  Measure whether a skill helps (runs agents in the sandbox);
                                                 --screen runs each sample task once without the skill and stores nothing
  scf skills gate <source-id> [<suite-file>]     Print which staged skills may be promoted
  scf skills selections check [<file>]           Check the skill selections (default: skill-selections.yaml)
  scf skills review <source-id> [--markdown]     Print the licence, attribution and collision report of a staged import
  scf skills selections evaluate <source-id> [<file>]  Report which selected skills of a staged import are eligible or held, and their overlaps
  scf skills release verify <dir>                Check a catalogue release folder offline (files, digests, approval)
  scf skills release diff <catalogue>@<old> <catalogue>@<new>  Show what a newer stored release changes (offline)
  scf skills release publish <catalogue>@<version>  Publish a catalogue release from skill-releases.yaml (reviewed, promotable, evaluation passed)
  scf skills release sign <catalogue>@<version> --key <private-key-file>  Sign a stored release with an Ed25519 key; prints the approved entry
  scf skills release adopt [<catalogue>@<version>]  Copy signed approved releases from their local artifact into skill-releases/ after checking them; offline
  scf skills release propose <catalogue>@<version> [--artifact <folder>] [--key <key-id> --signature <base64>]  Open a pull request in the deployment repository that approves the release (never changes the local config)
  scf skills releases check [<file>]          Check the release requests (default: skill-releases.yaml)
  scf skills discover [<export-file> [<file>]]   Propose skill sources from a saved Skills.sh export (never approves)
  scf validate <flow|file.yaml>                 Check a flow definition
  scf test-step <flow> <step-id> [--var k=v] [--out step=file] [--fake-bin dir] [--expect-exit n] [--expect-file p] [--expect-run-file p]
                                                 Run one shell step alone and check it (--help: all options)
  scf flow-guide                                 Print the flow-writing guide for AI assistants
                                                 (give it to any LLM, then ask it for a flow)
  scf new <name> [--from <flow>] [--global]      Create your own flow (copies a template)
  scf ui [--port 4777] [--no-open] [--dev]       Web UI + queue + watchers from config.yaml
  scf serve [--port 4777] [--dev]                Same without opening a browser (for services)
                                                 --dev also serves the component gallery at /gallery/
  scf live [--port 4777]                         Exit 0 when the server on this computer answers (container health check)
  scf user create [--admin] [--name n] [--email e]
                                                 Create an account (the first one: --admin)
  scf user list                                  List accounts
  scf user password <e-mail>                     Set a new password
  scf user role <e-mail> admin|user              Change the role of an account
  scf user break-glass <e-mail> on|off           Mark the emergency local admin
  scf user block <e-mail> [--stop-work] | unblock <e-mail>   Block or unblock an account
  scf user delete <e-mail>                       Delete an account and wipe its stored credentials
  scf audit ids on --older-versions-read-ids | off | status   Add an id to each new audit line (for a SIEM); on only when no older version reads this data
  scf watchers downgrade                         Prepare repo-watchers.json for the version before pr-review watchers
  scf watchers downgrade-undo [--discard <id>]   Put the saved watchers and options back after the upgrade
  scf workspaces downgrade                       Prepare config.yaml for the version before team review rules
  scf workspaces downgrade-undo [--discard <id>] Put the saved team review rules back after the upgrade
  scf plugins install <module> [--yes]          Add a plugin to config.yaml (it runs with full rights: you are asked first)
  scf plugins check [--json]                     Load the plugins without starting the server and report problems
  scf credential rotate-key | check              Re-encrypt stored credentials; check the secret store
  scf credential connector-set <name> | connector-list | connector-remove <name>   The secrets of approved connectors
  scf auth set-token | status | clear-token      Keep the Claude token in the secret store (set-token takes no option)
  scf auth set-copilot-token | clear-copilot-token   Keep the GitHub Copilot token in the secret store (the set command takes no option)
  scf auth set-deploy-token | clear-deploy-token   Keep the GitHub deploy token in the secret store (the set command takes no option; no step of a flow gets it)
  scf monitor off|on|status|steps|changes [days]  Stop or allow the monitor's bug stories; print the state; step measures; setting outcomes
  scf incidents list [--json]                    List the incidents the Foundry recorded by itself
  scf alerts list [--json]                       List urgent alerts that failed after their last attempt
  scf alerts retry <key>|all                     Send failed urgent alerts again
  scf metrics preview [--day YYYY-MM-DD]         Print the numbers-only shared metrics report of a day (default yesterday); nothing is sent
  scf metrics send [--day YYYY-MM-DD]            Send the shared metrics report of one ended day (default yesterday) to the receiver now
  scf components [kind]                          Print the version, SHA-256 and governance of each flow, policy pack, tool profile, model route set and context selector
  scf components record [kind]                   Give new hashes of tool profiles, model routes and context selectors a version
  scf promote <kind> <id> [--live]               Check that the newest safety reports allow promoting a component (read-only; exit 1 when blocked)
  scf promote <kind> <id> --report <report-id>   The same check; when nothing blocks, record the promotion in promotions/records.json
  scf policy restore <id> [--force]             Put back the last-known-good copy of a mandatory policy overlay
  scf policy break-glass --reason "<text>" --for <n>m|<n>h   Start a time-limited, audited break-glass (no effect on runs yet)
  scf policy break-glass --end                 End the break-glass
  scf size <issue | run-id | plan-file> [--repo owner/name] [--json]   How big a story is from its plan: small, normal, large or split (read-only; exit 2: unknown)
  scf size downgrade                             Take the size settings out of config.yaml for the version before scf size
  scf evidence verify <run-id> [--json]        Check the evidence of a run: manifest, chain of events, named files
  scf delivery validate --contract f --signature f --public-key k …   Check a delivery contract against the checked-out commit (for CI)
  scf delivery verify <run-id> [--json] [--public-key f]   Check the delivery contracts of a run against the trusted key (offline)
  scf delivery public-key                        Print the configured signing key as an allowed_signers line
  scf doctor [--simple] [--need node] [--json]   Check what this computer needs; plain words with --simple
  scf doctor --new-machine [--json]              Check the redo list after a move: done, missing or a different version
  scf doctor keychain [--delete]                 Count the credential key items; --delete removes the unused ones for good
  scf update retry [<commit>]                    Try a failed self-update again (clears the failed mark of that commit)
  scf update mark-bad <commit>                   Mark a commit bad, so that stable installs skip it
  scf data inventory [--json]                    List what the data folder holds: kind, size, dates; and what the catalogue does not know
  scf data export [--selection f] [--save f] [--out f [--encrypt [--passphrase-stdin]]] [--wait minutes] [--json]
                                                 Choose what a move or backup takes along; shows count and size of each
                                                 choice and saves it as a selection file; with --out, writes a checked
                                                 bundle (a tar file; secrets are left out unless --encrypt). A running
                                                 server is drained first: runs get --wait minutes (10), then are resumed later
  scf data import <bundle> [--dry-run] [--map old=new] [--replace] [--passphrase-stdin] [--json]
                                                 Bring a bundle into this install; --dry-run shows the plan and writes
                                                 nothing. Watchers and schedules then wait until you confirm
  scf service install|uninstall|status        Keep \`scf serve\` running: a macOS login agent or a systemd user unit (Linux)
  scf login | logout | whoami                    Sign the command line in to a running Foundry
  scf <area> <action> … [--json]                 Everything the web interface can do, as commands. Areas: runs, turn,
                                                 board, find, repos, settings, providers, monitor, flows, blocks, users,
                                                 account, secrets, audit, admin, refine, watchers, server, autonomy.
                                                 \`scf <area>\` lists an area's commands; \`scf api routes\` lists every call
  scf containers install [--tcp host:port] | uninstall  Keep the container service running across restarts (launchd or systemd)
  scf containers [--tcp host:port]                Start the container service (the only part that talks to Docker; runs use it when containers.runs is on); --tcp also listens for a Foundry in a container
  scf images build [--from-source]              Build the local run image (the published base, or with --from-source the base built from this code, plus Claude Code at this release's version); never pushed
  scf analyst run|report|compare|install|uninstall|status|auto on|off|reset
                                                 Every 6 hours: how each model does per step, and where another level fits;
                                                 with \`auto on\` it tries that level by itself and puts it back when worse
  scf governor|flaky|limits|blockage|digest|housekeeping|watchdog run|report|install|uninstall|status
                                                 Helper processes: machine load, unreliable tests, usage limits,
                                                 what holds work up, and a daily digest (see the user guide)
  scf watch [flow] --var github_repo=o/r         Every 5 min, run the flow (default issue-gitflow) on
        [--every 5m] [--label claude-factory]    each open issue with the label; results are marked
        [--max 1] [--once] [--source …]          with factory:* status labels; resumes runs when
                                                 questions are answered or /approve is commented.
                                                 --source pr-feedback: review comments on factory PRs
                                                 --source ci-failures: CI red on the default branch (name a flow)
                                                 --source schedule --every 7d --task "…": chore → PR
                                                 [--preview]: only print the settings against the flow's
                                                 defaults and every problem; starts and saves nothing

Run options:
  -t, --task <text>        Task description (or --task-file <path>); optional for ticket flows
  -r, --repo <dir|owner/name>  Target repository (default: current directory); owner/name for flows that clone it themselves (release-build)
      --ref <branch|sha>   Sets the variable ref (release-build: what to build; default main)
  -v, --var key=value      Override a flow variable (repeatable)
      --runs-dir <dir>     Where run logs/worktrees go (default: ${join(factoryHome(), "runs")})
      --local-test         A local test: skips promotion.enforce; governance still applies to a connected repository; never counts as a promoted delivery

Models: a step's model can be a spec like sonnet, codex, codex:gpt-5, ollama:qwen3-coder or
codex:ollama:gpt-oss:20b (Claude Code or Codex CLI, on Anthropic, OpenAI or a local model).
Routing rules and fallbacks live in config.yaml (router:) — or the Models page of the UI.

Flows are looked up in <repo>/.claude-factory/flows, ${join(factoryHome(), "flows")}, then built-ins.
`;

function parseVars(pairs: string[] = []): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const p of pairs) {
    const eq = p.indexOf("=");
    if (eq < 1) throw new Error(`--var expects key=value, got "${p}"`);
    vars[p.slice(0, eq)] = p.slice(eq + 1);
  }
  return vars;
}

/** The starting point for `scf new` (see docs/FLOW_AUTHORING.md for everything a flow can do). */
const NEW_FLOW_TEMPLATE = `# A flow: steps run top to bottom; jumps make loops. See docs/FLOW_AUTHORING.md.
name: my-flow
description: Implement the task, test it, fix failures
workspace: worktree
one_per_repo: true
defaults:
  model: claude-sonnet-5-5
  permission_mode: acceptEdits
vars:
  test_cmd: npm test
steps:
  - id: implement
    type: claude
    prompt: |
      {{task}}
      Add tests. Do not commit.
  - id: test
    type: shell
    run: "{{vars.test_cmd}}"
    on_success: end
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
`;

const STATUS_LINE: Record<RunSummary["status"], string> = {
  succeeded: "✔ succeeded",
  failed: "✘ failed",
  stopped: "■ stopped",
  waiting: "⏸ waiting for approval",
  cancelled: "✘ cancelled",
  running: "… running",
};

function report(s: RunSummary): number {
  process.stdout.write(
    `\n${STATUS_LINE[s.status]}${s.reason ? `: ${s.reason}` : ""}` +
      ` · $${s.totalCostUsd.toFixed(4)}` +
      `\n  run:       ${s.runId}` +
      `\n  run log:   ${join(s.runDir, "run.json")}` +
      (s.workdir ? `\n  workspace: ${s.workdir}` : "") +
      (s.branch ? `\n  branch:    ${s.branch}` : "") +
      (s.outputs?.release_url ? `\n  release:   ${s.outputs.release_url}` : "") +
      (s.status === "waiting" ? `\n  next:      scf approve ${s.runId}   (or: scf reject ${s.runId})` : "") +
      (s.status === "stopped" || s.status === "failed" ? `\n  next:      scf resume ${s.runId}` : "") +
      "\n",
  );
  return s.status === "succeeded" ? 0 : s.status === "waiting" || s.status === "stopped" ? 3 : 2;
}

async function main(argv: string[]): Promise<number> {
  keepAbsolutePath(); // before any program is started by its name
  dropEmptyHomeVars();
  mirrorEnvPrefixes();
  if (argv[0] === "delivery" && argv[1] === "validate") {
    const { deliveryCommand } = await import("./delivery/cli.js");
    return deliveryCommand(argv.slice(1), { out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s) });
  }
  // A container's health check: reads and moves nothing in the data folder.
  if (argv[0] === "live") {
    const { liveCommand } = await import("./container.js");
    return liveCommand(argv.slice(1), { out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s) });
  }
  // Commands that talk to a running Foundry (scf login, scf runs list, …) take their own options; the rest work on files.
  {
    const { remoteCommand } = await import("./remote/cli.js");
    const { terminalIo } = await import("./auth/cli.js");
    const code = await remoteCommand(argv, { io: terminalIo() });
    if (code !== undefined) return code;
  }
  // Takes its own options, which the table below would refuse.
  if (argv[0] === "test-step") {
    const { testStepCommand } = await import("./flow/step-harness-cli.js");
    return testStepCommand(argv.slice(1), { out: (s) => void process.stdout.write(s + "\n"), err: (s) => void process.stderr.write(s + "\n") });
  }
  // the `auth` set commands take nothing: refused before anything is parsed, read or asked, also for an unknown option or --help.
  const takesNothing = (sub: string | undefined) => sub === "set-token" || sub === "set-copilot-token" || sub === "set-deploy-token";
  if (argv[0] === "auth" && takesNothing(argv[1]) && argv.length > 2) throw new Error((await import("./auth/ai-token-cli.js")).AUTH_USAGE);
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      task: { type: "string", short: "t" },
      tcp: { type: "string" },
      "from-source": { type: "boolean" },
      "task-file": { type: "string" },
      repo: { type: "string", short: "r" },
      ref: { type: "string" },
      var: { type: "string", short: "v", multiple: true },
      "runs-dir": { type: "string" },
      workspace: { type: "string" },
      "public-key": { type: "string" },
      "claude-bin": { type: "string" },
      "codex-bin": { type: "string" },
      "gh-bin": { type: "string" },
      reason: { type: "string" },
      "older-versions-read-ids": { type: "boolean" },
      replacement: { type: "string" },
      global: { type: "boolean" },
      force: { type: "boolean" },
      for: { type: "string" },
      end: { type: "boolean" },
      port: { type: "string", short: "p" },
      every: { type: "string" },
      source: { type: "string" },
      flows: { type: "string" },
      "older-than": { type: "string" },
      "evidence-older-than": { type: "string" },
      purge: { type: "boolean" },
      "include-paused": { type: "boolean" },
      "dry-run": { type: "boolean" },
      "new-machine": { type: "boolean" },
      "local-test": { type: "boolean" },
      live: { type: "boolean" },
      report: { type: "string" },
      "no-web": { type: "boolean" },
      models: { type: "string" },
      label: { type: "string" },
      max: { type: "string" },
      once: { type: "boolean" },
      preview: { type: "boolean" },
      from: { type: "string" },
      note: { type: "string" },
      "no-open": { type: "boolean" },
      dev: { type: "boolean" },
      admin: { type: "boolean" },
      replace: { type: "boolean" },
      markdown: { type: "boolean" },
      agent: { type: "boolean" },
      screen: { type: "boolean" },
      builtin: { type: "boolean" },
      key: { type: "string" },
      signature: { type: "string" },
      artifact: { type: "string" },
      "stop-work": { type: "boolean" },
      discard: { type: "string" },
      name: { type: "string" },
      owner: { type: "string" },
      reviewer: { type: "string" },
      licence: { type: "string" },
      due: { type: "boolean" },
      write: { type: "boolean" },
      all: { type: "boolean" },
      email: { type: "string" },
      json: { type: "boolean" },
      selection: { type: "string" },
      save: { type: "string" },
      out: { type: "string" },
      wait: { type: "string" },
      encrypt: { type: "boolean" },
      "passphrase-stdin": { type: "boolean" },
      map: { type: "string", multiple: true },
      simple: { type: "boolean" },
      need: { type: "string", multiple: true },
      day: { type: "string" },
      since: { type: "string" },
      delete: { type: "boolean" },
      yes: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd, arg] = positionals;
  const repo = resolve(values.repo ?? process.cwd());

  // the same for options before the command
  if (cmd === "auth" && takesNothing(arg) && argv.length !== 2) throw new Error((await import("./auth/ai-token-cli.js")).AUTH_USAGE);

  if (values.help || !cmd) {
    process.stdout.write(usage());
    return cmd || values.help ? 0 : 1;
  }

  // a warm-up start of the server writes nothing until it gets `go`; the marker is read here, once
  const warmUp = cmd === "ui" || cmd === "serve" ? warmUpFromEnv() : undefined;

  // `scf skills sources …`, `profiles …`, `selections …` (check, evaluate),`scan …`, `assess …`, `compare …`, `overlap …`, `evaluate …`, `promote check …`, `review …`, `gate …` and `connectors` only read, `score …` and `effect …`
  // write only into skill-evaluations/ and skill-effects/, and `release publish …` only into skill-releases/, all through claimHomeWrite: they run without choosing or moving the data folder.
  // `scf components` only reads; `components record` writes only promotions/versions.json, through withAuthLock (claimHomeWrite).
  // `scf promote` only reads; with `--report` it writes only promotions/records.json, the same way.
  // `scf delivery verify` and `public-key` only read: no migration, no config load before the command, no path in a message.
  // `scf data inventory` only reads: factoryHome() already names the explicit, new or legacy folder without moving it.
  // `scf data import` writes a folder next to the data folder and switches to it itself (a move first would make an empty install hold data).
  // `scf data export` only reads too; the selection file it may save goes through claimHomeWrite, and --out is written outside the data folder.
  // `scf watch --preview` only reads: it saves nothing and starts nothing.
  // `scf analyst compare` only reads the run files: no migration.
  if (!(cmd === "watch" && values.preview) && !(cmd === "analyst" && arg === "compare") &&cmd !== "components" && cmd !== "promote" && cmd !== "size" && cmd !== "delivery" &&(cmd !== "doctor" || arg === "keychain") && !(cmd === "data" && (arg === "inventory" || arg === "export" || arg === "import")) && !(cmd === "skills" && (arg === "review" || arg === "sources" || arg === "profiles" || arg === "selections" || arg === "scan" || arg === "assess" || arg === "compare" || arg === "overlap" || arg === "evaluate" || arg === "promote" || arg === "score" || arg === "effect" || arg === "gate" || arg === "release" || arg === "releases" || arg === "connectors"))) {
    if (warmUp) {
      // moving or repairing the data folder writes, and the paths are loaded already: only a normal start does it
      const pending = dataHomePending() ?? importSwitchPending(importHomes());
      if (pending) throw new Error(`warm-up is not possible: ${pending}. Start the server normally.`);
    } else {
      // an import that stopped while it switched folders is put right before a data folder is chosen (#1674)
      settleInterruptedImports();
      const moved = prepareDataHome({ checkConfig: (p) => void loadConfig(p) });
      if (moved.reason === "moved-missing" || moved.reason === "incomplete") throw new Error(moved.message);
    }
  }

  // A retired install (#1044) starts no run and watches nothing; its helpers say so and end.
  const retired = retiredCommand(factoryHome(), cmd, arg);
  if (retired && "refuse" in retired) throw new Error(retired.refuse);
  if (retired) {
    process.stdout.write(`${retired.skip}\n`);
    return 0;
  }

  switch (cmd) {
    case "data": {
      if (arg === "import") {
        const bundle = positionals[2];
        if (!bundle || positionals.length !== 3) throw new Error("usage: scf data import <bundle> [--dry-run] [--map old=new] [--replace]");
        const { importCommand } = await import("./data/import-cli.js");
        // a dry run changes nothing: it refuses while an import stopped halfway; a real import puts that right first (#1674)
        if (values["dry-run"]) {
          const pending = importSwitchPending(importHomes());
          if (pending) throw new Error(pending);
        } else if (settleInterruptedImports() && !explicitHome(process.env)) setFactoryHome(defaultHome());
        const { terminalIo } = await import("./auth/cli.js");
        return withSignal((signal) => importCommand({
          bundle, home: factoryHome(), dryRun: values["dry-run"], replace: values.replace, json: values.json,
          map: values.map, passphraseStdin: values["passphrase-stdin"], io: terminalIo(), signal,
        }));
      }
      if (arg === "export" && positionals.length === 2) {
        const { exportCommand } = await import("./data/export-cli.js");
        const { terminalIo } = await import("./auth/cli.js");
        let waitMinutes: number | undefined;
        if (values.wait !== undefined) {
          if (values.out === undefined) throw new Error("--wait needs --out");
          waitMinutes = Number(values.wait);
          if (!values.wait.trim() || !(waitMinutes >= 0 && waitMinutes <= 1440)) throw new Error("--wait must be minutes from 0 to 1440");
        }
        const options = {
          home: factoryHome(), json: values.json, selection: values.selection, save: values.save, out: values.out, waitMinutes,
          encrypt: values.encrypt, passphraseStdin: values["passphrase-stdin"],
          runsDir: resolve(values["runs-dir"] ?? join(factoryHome(), "runs")), io: terminalIo(),
        };
        // only with --out: without it nothing is held or written
        return values.out === undefined ? exportCommand(options) : withSignal((signal) => exportCommand({ ...options, signal }));
      }
      const { dataCommand } = await import("./data/inventory.js");
      return dataCommand(positionals.slice(1), { json: values.json, home: factoryHome() }, (line) => void process.stdout.write(line + "\n"));
    }

    case "run": {
      if (!arg) throw new Error("usage: scf run <flow> --task \"...\"");
      const task = values.task ?? (values["task-file"] ? readFileSync(values["task-file"], "utf8") : undefined);
      // The task is optional: e.g. GitHub flows take their work from the ticket.
      // --repo is a folder, or (flows that clone the repository themselves) "owner/name": see run-target.ts
      const isFolder = !values.repo || existsSync(repo);
      if (!isFolder && !looksLikeGithubRepo(values.repo!)) throw new Error(`repo not found: ${repo}`);
      const { flow, path: flowPath } = loadFlow(arg, isFolder ? repo : process.cwd());
      const target = runTarget({ repoArg: values.repo, ref: values.ref, vars: parseVars(values.var), cwd: process.cwd(), workspace: flow.workspace });
      // Ctrl+C cancels the run, which stops the step's process group (a detached group gets no Ctrl+C of its own)
      return withSignal(async (signal) => {
        const summary = await runFlow(flow, {
          task: task?.trim() ?? "",
          repo: target.repo,
          runsDir: resolve(values["runs-dir"] ?? join(factoryHome(), "runs")),
          vars: target.vars,
          source: "cli",
          signal,
          flowId: basename(flowPath, extname(flowPath)),
          ...(values["local-test"] ? { localTest: true } : {}),
          log: (m) => process.stdout.write(m + "\n"),
        });
        await reportDockerApi({ run: summary, runsDir: resolve(values["runs-dir"] ?? join(factoryHome(), "runs")), config: () => loadConfig(), log: (m) => process.stdout.write(m + "\n") });
        return report(summary);
      });
    }

    case "resume":
    case "approve":
    case "reject": {
      if (!arg) throw new Error(`usage: scf ${cmd} <run-id>`);
      const runsDir = resolve(values["runs-dir"] ?? join(factoryHome(), "runs"));
      if (!values.force) {
        // A missing run is reported by resumeRun.
        recoverRunBeforeRead(runsDir, arg);
        const run = loadRun(runsDir, arg);
        if (run) {
          const config = loadConfig();
          let watchers = config.watchers;
          try {
            watchers = [...watchers, ...effectiveRepoWatchers(listRepoWatchers(), getRepo, getUser, watchers.map((w) => w.id)).runnable];
          } catch {
            // only config.yaml's watchers decide whether the live result is stored
          }
          const gate = await gateRun(run, { ...config, watchers });
          if (!gate.ok) throw new Error(gate.message + FORCE_HINT);
          if (gate.unchecked) process.stdout.write("could not check on GitHub whether the issue is closed — continuing\n");
        }
      }
      return withSignal(async (signal) => {
        const summary = await resumeRun({
          runId: arg,
          runsDir,
          from: cmd === "resume" ? values.from : undefined,
          decision: cmd === "resume" ? undefined : { approved: cmd === "approve", by: process.env.USER ?? "cli", note: values.note },
          actor: { kind: "cli" },
          signal,
          log: (m) => process.stdout.write(m + "\n"),
        });
        await reportDockerApi({ run: summary, runsDir, config: () => loadConfig(), log: (m) => process.stdout.write(m + "\n") });
        return report(summary);
      });
    }

    case "flows": {
      for (const f of listFlows(repo)) {
        const desc = f.error ? `INVALID — ${f.error.split("\n")[1]?.trim() ?? f.error}` : (f.description ?? "");
        process.stdout.write(`${f.name.padEnd(18)} ${desc}\n${"".padEnd(18)} ${f.path}\n`);
        if (f.error) continue;
        try {
          for (const w of checkFlow(parseFlow(readFileSync(f.path, "utf8"), f.path))) process.stdout.write(`${"".padEnd(18)} ⚠ ${w.message}\n`);
        } catch {
          // the file changed since it was listed: no warnings to show
        }
      }
      return 0;
    }

    case "blocks": {
      for (const b of listBlocks(repo)) {
        const label = b.block ? `${b.block.category} · ${b.block.name}` : `INVALID — ${b.error?.split("\n")[1]?.trim()}`;
        process.stdout.write(`${b.id.padEnd(16)} ${label}  [${b.scope}]\n`);
      }
      return 0;
    }

    case "skills": {
      const { skillsCommand } = await import("./skills/cli.js");
      const { help: _h, ...given } = values;
      if (arg === "import") return (await import("./skill-import/cli.js")).skillImportCommand({ positionals: positionals.slice(2), values: given }, (line) => void process.stdout.write(line + "\n"));
      if (arg === "update") return (await import("./skill-import/update-cli.js")).skillUpdateCommand({ positionals: positionals.slice(2), values: given }, (line) => void process.stdout.write(line + "\n"));
      if (arg === "release" && positionals[2] === "propose") return (await import("./skill-import/release-propose-cli.js")).releaseProposeCommand({ positionals: positionals.slice(3), values: given }, (line) => void process.stdout.write(line + "\n"));
      if (arg === "evaluate") return (await import("./skill-import/evaluate-cli.js")).skillEvaluateCommand({ positionals: positionals.slice(2), values: given }, (line) => void process.stdout.write(line + "\n"));
      if (arg === "discover") return (await import("./skill-import/discover-cli.js")).skillDiscoverCommand({ positionals: positionals.slice(2), values: given }, (line) => void process.stdout.write(line + "\n"));
      const agentScore = async (...a: Parameters<NonNullable<NonNullable<Parameters<typeof skillsCommand>[2]>["agentScore"]>>) => (await import("./skill-eval/score.js")).scoreImportWithAgent(...a);
      const agentEffect = async (...a: Parameters<NonNullable<NonNullable<Parameters<typeof skillsCommand>[2]>["agentEffect"]>>) => (await import("./skill-eval/effect.js")).effectWithAgent(...a);
      return skillsCommand({ positionals: positionals.slice(1), values: given }, (line) => void process.stdout.write(line + "\n"), { repo, agentScore, agentEffect, repos: listAllRepos });
    }

    case "release-build": {
      const { releaseBuildCommand } = await import("./release/init-cli.js");
      return releaseBuildCommand(positionals.slice(1), { repo: values.repo, write: values.write }, (line) => void process.stdout.write(line + "\n"), (line) => void process.stderr.write(line + "\n"));
    }

    case "flow-guide": {
      const { flowGuide } = await import("./server/generate.js");
      process.stdout.write(flowGuide());
      return 0;
    }

    case "validate": {
      if (!arg) throw new Error("usage: scf validate <flow>");
      const { flow, path } = loadFlow(arg, repo);
      process.stdout.write(`✔ ${path}\n  ${flow.name}: ${flow.steps.map((s) => s.id).join(" → ")}\n`);
      for (const w of checkFlow(flow)) process.stdout.write(`  ⚠ ${w.message}\n`);
      return 0;
    }

    case "new": {
      if (!arg || !/^[\w-]+$/.test(arg)) throw new Error("usage: scf new <name> (letters, digits, _ or -)");
      const dir = values.global ? join(factoryHome(), "flows") : join(repo, ".claude-factory", "flows");
      const dest = join(dir, `${arg}.yaml`);
      if (existsSync(dest)) throw new Error(`${dest} already exists`);
      const template = values.from ? readFileSync(resolveFlowPath(values.from, repo), "utf8") : NEW_FLOW_TEMPLATE;
      mkdirSync(dir, { recursive: true });
      writeFileSync(dest, template.replace(/^name:.*$/m, `name: ${arg}`));
      process.stdout.write(`created ${dest}\nedit it, then: scf run ${arg} --task "..."\n`);
      return 0;
    }

    case "watch": {
      if (isImportPaused(factoryHome())) throw new Error("this install was imported and is not confirmed yet: start the server and run `scf admin import-confirm`");
      if (values.source === "monitor") throw new Error("the monitor only runs inside the server (it runs there by default; monitor.enabled turns it off)");
      const vars = parseVars(values.var);
      const { github_repo, ...rest } = vars;
      if (!github_repo || github_repo === "owner/repo") throw new Error("set the GitHub repo: --var github_repo=owner/repo");
      // the preview gives the verdict the save would give, so it applies the rules between settings too (the flow's variables first)
      const rules = values.preview ? await loadSettingsRules((w) => {
        try {
          return effectiveVars(loadWatcherFlow(w, repo), repo);
        } catch {
          return undefined;
        }
      }) : undefined;
      const settings = {
        id: "cli",
        source: values.source ?? "issues",
        flow: arg ?? DEFAULT_FLOWS[(values.source ?? "issues") as keyof typeof DEFAULT_FLOWS] ?? (() => { throw new Error(`--source ${values.source}: name the flow to run (there is no default for it)`); })(),
        github_repo,
        label: values.label ?? "claude-factory",
        every: values.every ?? "5m",
        // a whole number is sent as a number; any other text goes to the validator, which names the problem
        max_per_tick: values.max === undefined ? 1 : /^\d+$/.test(values.max) ? Number(values.max) : values.max,
        vars: rest,
        task: values.task,
      };
      const checked = validateWatcherSettings(settings, "file", {
        rules,
        describe: (w) => {
          try {
            return loadWatcherFlow(w, repo).var_info;
          } catch {
            return undefined; // the run reports a flow that cannot be loaded, as before
          }
        },
      });
      if (values.preview) {
        const flow = previewFlowVars(() => effectiveVars(loadWatcherFlow(settings, repo), repo));
        const problems = [...(checked.ok ? [] : checked.problems), ...(flow.problem ? [flow.problem] : [])];
        process.stdout.write(watchPreviewText(settings, flow.vars, problems));
        return problems.length ? 1 : 0;
      }
      if (!checked.ok) throw new Error(`invalid watcher settings:\n${checked.problems.map((p) => `  ${problemText(p)}`).join("\n")}`);
      const cfg = checked.watcher;
      const log = (m: string) => process.stdout.write(m + "\n");
      const config = loadConfig();
      configureTelemetry(config, { log });
      const runsDir = resolve(values["runs-dir"] ?? join(factoryHome(), "runs"));
      const scheduler = new Scheduler({ runsDir, config: () => config });
      const statusComments = new StatusComments(cfg.github_repo, (m) => log(`[${cfg.id}] ${m}`), { publicUrl: () => config.server.public_url, installId: () => ensureInstall(factoryHome())?.id });
      const watcher = new Watcher(cfg, { scheduler, runsDir, repo, dailyBudget: () => config.daily_budget_usd, publicUrl: () => config.server.public_url, log, statusComments });
      // Checks the saved "ready" previews itself (memory only, writes nothing), so the status comments can show their links (#1914).
      const previews = new PreviewEnvService({ candidates: () => [], home: process.env.FACTORY_HOME ?? factoryHome(), log: (m) => log(`[${cfg.id}] ${m}`), verifyOnly: true });
      if (values.once) {
        await previews.tick();
        await watcher.tick();
        if (watcher.status.lastError) throw new Error(watcher.status.lastError);
        await scheduler.idle();
        return 0;
      }
      let stopping = false;
      const onSignal = (): void => {
        if (stopping) {
          for (const a of scheduler.queue().active) scheduler.cancel(a.runId, { kind: "cli" });
          log("cancelling running runs (they resume on the next start)…");
          setTimeout(() => void exitAfterTelemetry(130), 3000).unref();
          return;
        }
        stopping = true;
        watcher.stop();
        const n = scheduler.queue().active.length;
        log(n ? `\nstopped watching; waiting for ${n} running run(s) — Ctrl+C again to cancel them` : "\nstopped");
        // the check of the previews ends first (it may be reading from GitHub)
        previews.stop().then(() => scheduler.idle()).then(() => exitAfterTelemetry(0)).catch(() => exitAfterTelemetry(1));
      };
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      log(`watching ${github_repo} (${cfg.source}) every ${cfg.every} with flow ${cfg.flow} — Ctrl+C to stop`);
      previews.start();
      await previews.tick(); // the first comments can show the verified links
      watcher.start();
      return new Promise<number>(() => {});
    }

    case "serve":
    case "ui": {
      const port = Number(values.port ?? 4777);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port must be 1-65535");
      // Run the server as a child that is restarted when a new build is installed.
      if (!warmUp && process.env.FACTORY_SUPERVISED !== "1" && process.env.FACTORY_NO_SUPERVISE !== "1") {
        return startSupervisor(fileURLToPath(import.meta.url), process.argv.slice(2));
      }
      const stamp = buildStamp(dirname(fileURLToPath(import.meta.url)));
      const supervisor = supervisorFromEnv();
      const installedSupervisor = supervisorCode(dirname(fileURLToPath(import.meta.url)));
      // tells a guarding supervisor how far the start is
      const progress = startProgress();
      progress.stage("boot");
      // Before the server listens: the watchers start with it.
      const pinSkills = () => pinBuiltinSkillsAtStart(loadConfig().skills, (m) => process.stdout.write(m + "\n"));
      progress.stage("skills");
      if (!warmUp) pinSkills(); // a warm-up start pins after `go`
      const startedAt = new Date().toISOString();
      let logAt: string | undefined; // for the heartbeat
      const log = (m: string) => {
        logAt = new Date().toISOString();
        process.stdout.write(`${logAt} ${m}\n`);
      };
      // under a guarding supervisor, a new version whose start is not confirmed begins with its work held
      const guarded = process.env.FACTORY_START_GUARD === "1";
      const startHeld = guarded && startAwaitsConfirm();
      if (startHeld) log(START_HELD_LINE);
      // whether this start confirmed an update; read at the end, when a restart for the supervisor can be asked for
      let confirmDone: (confirmed: boolean) => void = () => {};
      const confirmation = new Promise<boolean>((r) => (confirmDone = r));
      let serverStarted: (ctx: ApiContext) => void = () => {};
      const server = new Promise<ApiContext>((r) => (serverStarted = r));
      void confirmation.finally(() => progress.done());
      const confirm = async (ctx: ApiContext, url: string): Promise<boolean> => {
        progress.stage("confirm");
        if (!guarded) return confirmStart(url, { stamp, log });
        const confirmed = await confirmHeldStart(ctx, url, { stamp, log });
        if (ctx.startHeld) log("self-update: the start is not confirmed; runs and watchers stay held");
        return confirmed;
      };
      const started = await startServer({
        repo,
        // a warm-up start listens next to the running server until `go` gives it the normal port
        port: warmUp?.port ?? port,
        dev: values.dev === true,
        runsDir: resolve(values["runs-dir"] ?? join(factoryHome(), "runs")),
        log,
        // the start of a new version is confirmed first: the heavy start-up work waits, so a busy start is not rolled back
        afterListen: (url) => server.then((ctx) => confirm(ctx, url)).then(confirmDone),
        startHeld,
        ...(warmUp ? { warmUp: true, onStage: warmUp.stage } : {}),
        onStartStage: (s) => progress.stage(s),
      });
      const { ctx } = started;
      let { url } = started;
      if (warmUp) {
        warmUp.ready();
        const go = await warmUp.go();
        if (!go) {
          void started.close(); // the channel closed first: nothing was written
          return 0;
        }
        url = await started.begin!(go.port, pinSkills);
      }
      serverStarted(ctx);
      ctx.supervisor = supervisorView(supervisor, installedSupervisor);
      const n = ctx.config().watchers.filter((w) => w.enabled).length;
      const { adminHint } = await import("./auth/cli.js");
      const hint = adminHint();
      const { downgradeHint } = await import("./auth/users-downgrade.js");
      const downgrade = downgradeHint();
      const { watchersDowngradeHint } = await import("./repos/watchers-downgrade.js");
      const watchersDowngrade = watchersDowngradeHint();
      const { workspacesDowngradeHint } = await import("./workspaces/downgrade.js");
      const workspacesDowngrade = workspacesDowngradeHint();
      process.stdout.write(`Spaghetti Code Foundry → ${url}\n  repo: ${repo}\n  data: ${factoryHome()}\n  watchers: ${n}\n${values.dev ? `  gallery: ${url}/gallery/\n` : ""}  Ctrl+C to stop\n${hint ? `  ${hint}\n` : ""}${downgrade ? `  ${downgrade}\n` : ""}${watchersDowngrade ? `  ${watchersDowngrade}\n` : ""}${workspacesDowngrade ? `  ${workspacesDowngrade}\n` : ""}`);
      if (cmd === "ui" && !values["no-open"] && !process.env.FACTORY_NO_OPEN && process.platform === "darwin") execFile("open", [url]);
      // While the server waits to restart nothing queued starts, so only the active runs are waited for (queued jobs are saved).
      const queueIdle = () => restartIdle(ctx.scheduler);
      const drain = () => {
        // a health restart that waits keeps its reason: it is the one that stops runs
        if (ctx.restart?.why !== "health") ctx.restart = waitingRestart(ctx.restart, "new_version");
        ctx.scheduler.drain();
        // the watchers keep running (holds stay fresh, Retry works); nothing they queue starts before the restart
      };
      // for tests and rehearsals: only the environment of the person who starts the server can set these
      const suEnv = selfUpdateEnv();
      for (const problem of suEnv.problems) log(`self-update: ${problem}`);
      const suSummary = envSummary(suEnv);
      if (suSummary) log(`self-update: ${suSummary}`);
      const container = inContainer();
      const grace = stopGrace();
      if (container) {
        log(`container: SCF_CONTAINER=1 — self-update is off; SIGTERM stops the runs cleanly (grace ${grace.ms / 1000} s)`);
        if (grace.problem) log(`container: ${grace.problem}`);
      }
      const trust = trustLine(container, containerGatewayTrust());
      if (trust) log(trust);
      const updater = new SelfUpdater({
        ...updaterEnvOptions(suEnv, () => ctx.config().self_update.repo),
        ...(container ? { offBecause: "container" as const } : {}),
        config: () => ctx.config().self_update,
        idle: queueIdle,
        drain,
        beforeExit: () => beforeExit(),
        restart: () => handover.restart(),
        log: ctx.opts.log ?? log,
        stuck: () => {
          const s = stuckRuns(ctx.scheduler);
          return { runs: s.runs, all: s.active > 0 && s.runs.length === s.active };
        },
        interrupt: (ids) => ctx.scheduler.interrupt(ids),
        runImage: {
          needed: () => runImageNeeded(ctx.config().containers),
          // the container service fetches it: only it talks to Docker (docs/DESIGN.md)
          fetch: async () => {
            const { fetchRunImageInService } = await import("./containers/client.js");
            const { containersSocket } = await import("./containers/requests.js");
            return fetchRunImageInService(containersSocket(dataDir()));
          },
        },
        fileStory: (s) => ctx.watchers.updateStory(s, suEnv.storyTo),
        testSlots: () => configuredTestSlots(ctx.config().watchers),
        allTestSlots: () => allTestSlots(ctx.config().watchers),
        busyChanged: () => void gate.publish(),
        projectTestCmds: () => watcherTestCmds(ctx.config().watchers, ctx.config().self_update.repo),
        monitorOkAt: () => {
          const ok = ctx.watchers.statuses().find((w) => w.source === "monitor")?.status?.lastOk;
          return ok ? new Date(ok) : undefined;
        },
      });
      // before a push, merge or release step (or the updater) starts, the watchdog can see it
      const gate = createRestartGate({ dir: dataDir(), uncuttable: () => uncuttableRuns(ctx.scheduler), updating: () => updater.busy(), log: ctx.opts.log ?? log });
      ctx.scheduler.setStepGate(() => gate.publish());
      let stopHeartbeat = () => {};
      let memoryGrowth: { at: string; limit_mb: number } | undefined; // set once the memory watch asks for a restart
      // every restart path (self-update, new build, data folder, settings) stops the managed services first (#867)
      const beforeExit = withServicesStopped(() => {
        stopHeartbeat();
        recordSafeRestart(ctx.restart, memoryGrowth);
        updater.stop();
        ctx.watchers.stopAll();
        void previewsOf(ctx).stopAll();
      }, ctx.services);
      // a step of the updater runs in its own process group: it must not outlive the server
      // (the groups of shell steps are killed by the exit hook in steps/process.ts)
      // accepted password-reset mails get RESET_DRAIN_MS before the exit; a send still running then is cut off (the user asks again)
      // the server's close() is awaited too (#1711): the listener is closed, open streams end and the reads of platform access settle before the exit
      const quickStop = (code: number) => { updater.stop(); void Promise.all([previewsOf(ctx).stopAll(), ctx.services?.stop(), closeResets(ctx, RESET_DRAIN_MS), started.close().catch(() => undefined)]).finally(() => exitAfterTelemetry(code)); };
      for (const [sig, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) process.on(sig, () => {
        if (!stopsInContainer(sig, container)) return quickStop(code);
        if (ctx.stopping) return; // a second SIGTERM: the stop is on its way
        // from here on nothing starts and no other restart exits
        ctx.stopping = true;
        ctx.safeRestart?.stop();
        ctx.settingsRestart?.stop();
        ctx.watchers.stopAll();
        void stopForContainer({
          scheduler: ctx.scheduler,
          graceMs: grace.ms,
          watcherResumes: (source) => ctx.opts.watchers !== false && watcherResumes(source, ctx.config().watchers),
          log: ctx.opts.log ?? log,
        }).finally(() => quickStop(code));
      });
      // a restart for a new version: the supervisor starts it next to this server first (#1112)
      const handover = createRestartHandover({
        port,
        scheduler: ctx.scheduler,
        watcherResumes: (source) => ctx.opts.watchers !== false && watcherResumes(source, ctx.config().watchers),
        updaterBusy: () => updater.busy(),
        onOpen: () => {
          ctx.restart ??= { why: "new_version", since: new Date().toISOString() };
          ctx.scheduler.drain();
          updater.stop();
        },
        onStay: (updates) => {
          safeRestart.stop();
          memoryGrowth = undefined;
          stayAfterHandover(ctx, updates);
          if (updates) updater.reopen();
        },
        beforeExit: () => beforeExit(),
        // a container that is being stopped ends with its own exit, not with one that asks for a new start
        exit: (code) => { if (!ctx.stopping) process.exit(code); },
        log: ctx.opts.log ?? log,
      });
      // other restarts wait while the updater installs (not while it builds and tests), and while a health restart waits:
      // that one may wait for build and tests, or hand over to the updater. The updater's own idle is queueIdle alone.
      const restartsIdle = otherRestartIdle(queueIdle, () => updater.busy() || handover.held(), () =>!!ctx.safeRestart?.waiting());
      const idle = () => !ctx.stopping && restartsIdle();
      restartOnNewBuild({
        distDir: dirname(fileURLToPath(import.meta.url)),
        idle,
        drain,
        beforeExit,
        log,
        restart: () => handover.restart(),
        paused: () => handover.held(),
        stays: () => handover.stays(),
      });
      watchDataHome({ idle, beforeExit, log, busy: () => {
        // takes over a wait for a changed setting: it can no longer be cancelled, and this restart applies the settings too
        if (!ctx.restart || ctx.restart.why === "settings") ctx.restart = waitingRestart(ctx.restart, "data_folder");
        ctx.scheduler.drain();
        ctx.watchers.stopAll(true); // drain, as for a new version: start nothing new while the restart waits; the monitor keeps watching the drain
      } });
      ctx.selfUpdate = updater;
      const settingsRestart: SettingsRestart = settingsRestartFor(ctx, { idle, broken: () => handover.broken(), beforeExit: () => { settingsRestart.stop(); beforeExit(); }, log });
      ctx.settingsRestart = settingsRestart;
      // waits only for push, merge and release steps and for the updater (this restart also installs a tested update); the health checks ask for it
      const safeRestart: SafeRestart = safeRestartFor(ctx, { busy: () => updater.busy(), blocked: () => handover.held(), refused: () => handover.broken() || !!ctx.stopping, handOff: () => updater.waitsToInstall(), hold: () => updater.holdsRestart(), onRequest: (r) => updater.restartDue(r), beforeExit: () => { safeRestart.stop(); settingsRestart.stop(); beforeExit(); }, log });
      ctx.safeRestart = safeRestart;
      // while any restart waits, runs pause at their next step instead of being waited for (#1588)
      ctx.scheduler.setRestartPause(restartPauseFor(ctx, { supervised: () => safeRestart.available() }));
      // a restart that waits too long for the runs switches to the safe restart (#963)
      new DrainLimit({ restart: () => ctx.restart, limitMinutes: () => ctx.config().restarts.drain_limit_minutes, safeRestart, log }).start();
      new MemoryWatch({
        limitMb: () => ctx.config().server.memory_limit_mb,
        gapMs: () => memoryRestartGapMs(ctx.config().monitor.cooldown_minutes),
        onGrowth: (r) => {
          memoryGrowth = r;
          restartOnGrowth(safeRestart, log)(r);
        },
        log,
      }).start();
      // says what asked for the memory when it climbs fast: a spike is over before anyone looks
      void new SpikeLog({ log }).start();
      stopHeartbeat = startHeartbeat({
        dir: dataDir(),
        source: () => ({
          pid: process.pid,
          supervisorPid: process.env.FACTORY_SUPERVISED === "1" ? process.ppid : undefined,
          startedAt,
          queue: ctx.scheduler.queue(),
          pumpAt: ctx.scheduler.lastPump(),
          lastStart: ctx.scheduler.lastStart(),
          watchers: ctx.watchers.tracked().map(({ watcher, status }) => ({ every: watcher.every, lastTick: status.lastTick })),
          logAt,
          draining: ctx.scheduler.draining,
          restartWaits: !!ctx.restart,
        }),
        beat: () => void gate.publish(),
        log: ctx.opts.log ?? log,
      });
      void confirmation.then((confirmed) => {
        // after an update that changed the supervisor too: one more restart, so that it can start its new code
        if (confirmed) restartForNewSupervisor({ supervisor, installed: installedSupervisor, idle, drain, beforeExit, log });
      });
      // before anything can rebuild dist/: this server never loads changed code
      await pinLazyModules(log);
      updater.start();
      return new Promise<number>(() => {}); // run until killed
    }

    case "eval": {
      if (!arg) throw new Error("usage: scf eval <suite.yaml> [--flows a,b] [--models sonnet,opus] [--claude-bin p] [--codex-bin p] [--gh-bin p]\n       scf eval safety [--claude-bin p] [--codex-bin p] [--gh-bin p]\n       scf eval help [--live]");
      const bins = {
        claudeBin: values["claude-bin"] ? resolve(values["claude-bin"]) : undefined,
        codexBin: values["codex-bin"] ? resolve(values["codex-bin"]) : undefined,
        ghBin: values["gh-bin"] ? resolve(values["gh-bin"]) : undefined,
      };
      if (arg === "safety") {
        // Offline suites with fake programs; ends with 1 when a case fails or a suite cannot run.
        const r = await runSafetyEvals({ runsDir: resolve(values["runs-dir"] ?? join(factoryHome(), "runs")), config: loadConfig(), ...bins, log: (m) => process.stdout.write(m + "\n") });
        process.stdout.write(`\n${r.text}`);
        if (r.files.length) process.stdout.write(`\nreports: ${r.files.join(", ")}\n`);
        return r.failed ? 1 : 0;
      }
      if (arg === "help") {
        // The scenario evaluation of Ask Foundry. Without --live no model is called: every scenario has a fixed answer.
        const { runHelpEval, stubModel, liveModel, reportText, saveHelpEval } = await import("./server/help-evals.js");
        const { HELP_SCENARIOS } = await import("./server/help-eval-scenarios.js");
        const live = values.live === true;
        const report = await runHelpEval(HELP_SCENARIOS, live ? liveModel(loadConfig()) : stubModel, live ? "configured" : "stub");
        process.stdout.write(`${reportText(report)}\nreport: ${saveHelpEval(report)}\n`);
        return report.passed ? 0 : 1;
      }
      const split = (v?: string) => v?.split(",").map((x) => x.trim()).filter(Boolean);
      const { report, file } = await runEval({
        suitePath: arg,
        runsDir: resolve(values["runs-dir"] ?? join(factoryHome(), "runs")),
        config: loadConfig(),
        flowsFilter: split(values.flows),
        modelsOverride: split(values.models),
        ...bins,
        log: (m) => process.stdout.write(m + "\n"),
      });
      const rows = report.summary.map((s) =>
        `${s.variant.padEnd(34)} ${String(Math.round(s.passRate * 100) + "%").padStart(5)}  $${s.avgCostUsd.toFixed(3).padStart(7)}  ${String(Math.round((s.avgTokens ?? 0) / 1000) + "k").padStart(6)}  ${s.avgMinutes.toFixed(1).padStart(5)}m  ${s.avgFixLoops.toFixed(1).padStart(5)}`);
      process.stdout.write(`\n${"variant".padEnd(34)}  pass   avg cost  tokens   time  loops\n${rows.join("\n")}\n`);
      if (report.summary.some((s) => s.skills)) {
        const pct = (n?: number) => (n === undefined ? "—" : Math.round(n * 100) + "%").padStart(10);
        const skillRows = report.summary.map((s) => `${s.variant.padEnd(34)} ${pct(s.qualityRate ?? s.passRate)} ${pct(s.skills?.selectionRate)} ${pct(s.skills?.contextRate)} ${pct(s.skills?.activationRate)}`);
        process.stdout.write(`\n${"variant".padEnd(34)} ${"quality".padStart(10)} ${"selection".padStart(10)} ${"context".padStart(10)} ${"activation".padStart(10)}\n${skillRows.join("\n")}\n`);
      }
      process.stdout.write(controlsReportText(report));
      process.stdout.write(`\nreport: ${file}\n`);
      return 0;
    }

    case "clean": {
      const days = Number(values["older-than"] ?? 7);
      if (!(days >= 0)) throw new Error("--older-than must be a number of days");
      const evidenceDays = values["evidence-older-than"] === undefined ? undefined : Number(values["evidence-older-than"]);
      if (evidenceDays !== undefined && !(values["evidence-older-than"]!.trim() !== "" && evidenceDays >= 0)) throw new Error("--evidence-older-than must be a number of days");
      const r = cleanRuns({
        runsDir: resolve(values["runs-dir"] ?? join(factoryHome(), "runs")),
        olderThanDays: days,
        evidenceOlderThanDays: evidenceDays,
        purge: values.purge,
        includePaused: values["include-paused"],
        dryRun: values["dry-run"],
      });
      const verb = values["dry-run"] ? "would remove" : "removed";
      process.stdout.write(
        `${verb} ${r.workspaces.length} workspace(s)${r.runs.length ? ` and ${r.runs.length} run(s)` : ""}${r.planRecords ? ` and ${r.planRecords} plan record(s)` : ""}${r.evidence.length ? ` and the evidence of ${r.evidence.length} run(s)` : ""} · ${r.freedMb} MB\n` +
          r.failed.map((f) => `could not remove ${f.runId}: ${f.why}\n`).join("") +
          (r.planRecordsFailed ? "plan records could not be cleaned (the store is locked or cannot be written) — try again later\n" : "") +
          (r.kept.length ? `kept ${r.kept.length} paused/running run(s) — use --include-paused to clean them too\n` : ""),
      );
      return r.failed.length ? 1 : 0;
    }

    case "service": {
      const sub = arg ?? "status";
      if (sub === "install") {
        const port = Number(values.port ?? 4777);
        // a service whose folder is missing would be installed, then fail at every start
        if (!statSync(repo, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`scf service install: the folder ${repo} does not exist. Make it first, or give another folder with --repo.`);
        process.stdout.write(currentPlatform().services.install({ cliPath: fileURLToPath(import.meta.url), port, repo }) + "\n");
      } else if (sub === "uninstall") process.stdout.write(currentPlatform().services.uninstall() + "\n");
      else if (sub === "status") process.stdout.write(currentPlatform().services.status() + "\n");
      else throw new Error("usage: scf service install|uninstall|status");
      return 0;
    }

    case "user": {
      const { userCommand, terminalIo } = await import("./auth/cli.js");
      const { help: _h, ...given } = values;
      return userCommand({ positionals: positionals.slice(1), values: given }, terminalIo());
    }

    case "audit": {
      const { auditCommand } = await import("./auth/audit-ids-cli.js");
      const { terminalIo } = await import("./auth/cli.js");
      const { help: _h, ...given } = values;
      return auditCommand({ positionals: positionals.slice(1), values: given }, terminalIo());
    }

    case "watchers": {
      const { watchersCommand } = await import("./repos/watchers-downgrade.js");
      const { terminalIo } = await import("./auth/cli.js");
      const { help: _h, ...given } = values;
      return watchersCommand({ positionals: positionals.slice(1), values: given }, terminalIo(), () => listAllRepos().map((r) => r.id));
    }

    case "workspaces": {
      const { workspacesCommand } = await import("./workspaces/downgrade.js");
      const { terminalIo } = await import("./auth/cli.js");
      const { help: _h, ...given } = values;
      return workspacesCommand({ positionals: positionals.slice(1), values: given }, terminalIo());
    }

    case "plugins": {
      const { pluginsCommand } = await import("./plugins/cli.js");
      const { terminalIo } = await import("./auth/cli.js");
      return pluginsCommand(
        positionals.slice(1),
        { yes: values.yes, json: values.json, runsDir: resolve(values["runs-dir"] ?? join(factoryHome(), "runs")), repo },
        terminalIo(),
      );
    }

    case "auth": {
      const { aiTokenCommand } = await import("./auth/ai-token-cli.js");
      const { terminalIo } = await import("./auth/cli.js");
      const { help: _h, ...given } = values;
      return aiTokenCommand({ positionals: positionals.slice(1), values: given }, terminalIo());
    }

    case "credential": {
      if (positionals[1]?.startsWith("connector-")) {
        const { connectorCredentialCommand } = await import("./connectors/credentials.js");
        const { terminalIo } = await import("./auth/cli.js");
        return connectorCredentialCommand(positionals.slice(1), terminalIo());
      }
      const { credentialCommand } = await import("./credentials/cli.js");
      return credentialCommand(positionals.slice(1), (line) => void process.stdout.write(line + "\n"));
    }

    case "containers": {
      const { containersCommand } = await import("./containers/command.js");
      return containersCommand([...positionals.slice(1), ...(values.tcp === undefined ? [] : ["--tcp", values.tcp])], { out: (s) => void process.stdout.write(s + "\n") });
    }
    case "images": {
      const { imagesCommand } = await import("./containers/images.js");
      const out = (line: string): void => void process.stdout.write(line + "\n");
      return imagesCommand([...positionals.slice(1), ...(values["from-source"] ? ["--from-source"] : [])], { out });
    }
    case "analyst": {
      const { analystCommand } = await import("./analyst/cli.js");
      return analystCommand(positionals.slice(1), { cliPath: fileURLToPath(import.meta.url), noWeb: values["no-web"], since: values.since, json: values.json }, (line) => void process.stdout.write(line + "\n"));
    }

    case "governor":
    case "housekeeping":
    case "flaky":
    case "limits":
    case "blockage":
    case "digest":
    case "watchdog": {
      const { opsCommand } = await import("./ops/cli.js");
      return opsCommand(cmd, positionals.slice(1), fileURLToPath(import.meta.url), (line) => void process.stdout.write(line + "\n"));
    }

    case "evidence": {
      const { evidenceCommand } = await import("./evidence/cli.js");
      return evidenceCommand(positionals.slice(1), { runsDir: resolve(values["runs-dir"] ?? join(factoryHome(), "runs")), json: values.json }, (line) => void process.stdout.write(line + "\n"));
    }

    case "size": {
      if (positionals[1] === "downgrade") {
        // Writes config.yaml (only the size section goes); takes no option.
        const { sizeDowngradeCommand, SIZE_DOWNGRADE_USAGE } = await import("./story-size-downgrade.js");
        if (values.repo !== undefined || values.json || values["runs-dir"] !== undefined) throw new Error(SIZE_DOWNGRADE_USAGE);
        const { CONFIG_PATH, readConfigText, writeConfigFile } = await import("./config.js");
        return sizeDowngradeCommand(positionals.slice(2), { read: () => readConfigText(), write: (t) => writeConfigFile(CONFIG_PATH(), t) }, (line) => void process.stdout.write(line + "\n"));
      }
      // Reads only: the run files, a plan file and (for an issue without a run) the plan comment. No run, no agent, nothing written.
      const { sizeCommand, MAX_PLAN_FILE_BYTES, briefsOfRuns } = await import("./story-size.js");
      const { buildLimitsOf } = await import("./refinement/build-limits.js");
      const { issueComments } = await import("./github.js");
      const { loadRunStrict } = await import("./engine/state.js");
      const runsDir = resolve(values["runs-dir"] ?? join(factoryHome(), "runs"));
      const config = loadConfig();
      const cwd = process.cwd();
      return sizeCommand(positionals.slice(1), { repo: values.repo, json: values.json }, {
        runs: () => briefsOfRuns(runsDir),
        loadRun: (id) => loadRunStrict(runsDir, id),
        readFile: (p) => {
          const path = resolve(p);
          const st = existsSync(path) ? statSync(path) : undefined;
          if (!st?.isFile()) return undefined;
          if (st.size > MAX_PLAN_FILE_BYTES) throw new Error(`${p} is larger than ${MAX_PLAN_FILE_BYTES} bytes`);
          return readFileSync(path, "utf8");
        },
        issueComments: (repo, n) => issueComments(repo, n, 30_000),
        settings: () => config.size,
        foundryLogins: () => (config.github_app?.slug ? [`${config.github_app.slug}[bot]`] : []),
        // A lookup that fails stops the command: its limits are not known, so no default is used in their place.
        repoLimits: (repo) => {
          const watchers = [...config.watchers, ...effectiveRepoWatchers(listRepoWatchers(), getRepo, getUser, config.watchers.map((w) => w.id)).runnable];
          return buildLimitsOf(repo, watchers, (f) => loadFlow(f, cwd).flow.vars);
        },
        defaultLimits: () => {
          // the built-in flow, explicitly: a flow of the same name in the folder or in the data folder must not change the limits
          const vars = parseFlow(readFileSync(join(flowDir("builtin", cwd), "issue-gitflow.yaml"), "utf8"), "issue-gitflow").vars;
          return { maxFiles: Number.parseInt(vars.max_files ?? "15", 10), maxCodeLines: Number.parseInt(vars.max_code_lines ?? "800", 10) };
        },
      }, (line) => void process.stdout.write(line + "\n"));
    }

    case "delivery": {
      const { deliveryCommand } = await import("./delivery/run-verify.js");
      return deliveryCommand(
        positionals.slice(1),
        { runsDir: resolve(values["runs-dir"] ?? join(factoryHome(), "runs")), json: values.json, publicKeyFile: values["public-key"], config: () => loadConfig() },
        (line) => void process.stdout.write(line + "\n"),
      );
    }

    case "monitor": {
      const { monitorCommand, monitorStepsCommand, monitorChangesCommand } = await import("./monitor/cli.js");
      if (positionals[1] === "changes") return monitorChangesCommand(positionals.slice(2), (line) => void process.stdout.write(line + "\n"));
      if (positionals[1] === "steps") return monitorStepsCommand(positionals.slice(2), (line) => void process.stdout.write(line + "\n"));
      return monitorCommand(positionals.slice(1), (line) => void process.stdout.write(line + "\n"));
    }

    case "incidents": {
      const { incidentsCommand } = await import("./monitor/incident-check.js");
      return incidentsCommand(positionals.slice(1), { json: values.json }, (line) => void process.stdout.write(line + "\n"));
    }

    case "alerts": {
      const { alertsCommand } = await import("./reliability/alerts-cli.js");
      return alertsCommand(positionals.slice(1), { json: values.json }, (line) => void process.stdout.write(line + "\n"));
    }

    case "metrics": {
      const { metricsCommand } = await import("./metrics-share/cli.js");
      return metricsCommand(
        positionals.slice(1),
        { ...(values.day !== undefined ? { day: values.day } : {}), runsDir: resolve(values["runs-dir"] ?? join(factoryHome(), "runs")) },
        (line) => void process.stdout.write(line + "\n"),
        (line) => void process.stderr.write(line + "\n"),
      );
    }

    case "promote": {
      const { promoteCommand } = await import("./promotion/cli.js");
      return promoteCommand(positionals.slice(1), { live: values.live === true, ...(values.report !== undefined ? { report: values.report } : {}) },(line) => void process.stdout.write(line + "\n"));
    }

    case "components": {
      const { componentsCommand } = await import("./promotion/cli.js");
      return componentsCommand(positionals.slice(1), (line) => void process.stdout.write(line + "\n"));
    }

    case "update": {
      const { markBadCommand, updateCommand } = await import("./self-update-cli.js");
      const out = (line: string) => void process.stdout.write(line + "\n");
      if (positionals[1] === "mark-bad") {
        const { ghChannel } = await import("./self-update-channel.js");
        return markBadCommand(positionals.slice(2), { repo: () => loadConfig().self_update.repo, gh: ghChannel() }, out);
      }
      return updateCommand(positionals.slice(1), {}, out);
    }

    case "doctor": {
      if (arg === "keychain") {
        const { keychainDoctorCommand } = await import("./credentials/doctor.js");
        return keychainDoctorCommand(positionals.slice(2), { delete: values.delete }, (s) => void process.stdout.write(s + "\n"), (s) => void process.stderr.write(s + "\n"));
      }
      if (values.delete) throw new Error("--delete only goes with scf doctor keychain");
      if (values["new-machine"]) {
        if (arg !== undefined || values.simple || values.need) throw new Error("usage: scf doctor --new-machine [--json] [--port n] [--repo folder]");
        const { newMachineCommand } = await import("./data/machine-check.js");
        const { terminalIo } = await import("./auth/cli.js");
        return newMachineCommand({ home: factoryHome(), json: values.json, io: terminalIo(), service: { cliPath: fileURLToPath(import.meta.url), port: Number(values.port ?? 4777), repo } });
      }
      const { doctorCommand } = await import("./setup-check.js");
      return doctorCommand({ simple: values.simple, json: values.json, need: values.need }, { out: (s) => void process.stdout.write(s + "\n"), err: (s) => void process.stderr.write(s + "\n") });
    }

    case "policy": {
      const { policyCommand } = await import("./engine/policy-cli.js");
      return policyCommand(positionals.slice(1), { force: values.force, reason: values.reason, for: values.for, end: values.end }, (line) => void process.stdout.write(line + "\n"));
    }

    default:
      throw new Error(`unknown command "${cmd}"\n\n${usage()}`);
  }
}

main(process.argv.slice(2)).then(
  (code) => exitAfterTelemetry(code),
  async (err: Error) => {
    // the stored secrets are hidden from displayed errors; if that cannot load, show nothing from the message
    let text = "(message hidden: the stored credentials cannot be read)";
    try {
      text = (await import("./credentials/redact.js")).redactText(err.message);
    } catch {
      // keep the safe text
    }
    process.stderr.write(`error: ${text}\n`);
    await exitAfterTelemetry(1);
  },
);
