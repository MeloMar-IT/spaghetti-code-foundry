// The environment of a test process: a temporary data folder, a fake Keychain, no real services.
// No imports from vitest: tests/setup.ts and the seeded server of the browser tests (tests/browser/server.ts) both use this.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { useDefaultKeychain } from "./default-keychain.js";
import { testTempFolder, useTestTempRoot } from "./test-temp.js";

/**
 * Cleans `process.env` and points it at temporary folders and fakes. Call it before anything of the app is loaded.
 * All folders go inside the run folder `root` (made by tests/global-setup.ts); without one, this process makes its own.
 */
export function isolateTestEnv(root?: string): void {
  if (root) useTestTempRoot(root);
  // Tests must behave the same everywhere — also inside a factory run, which sets FACTORY_* variables
  // and a git pre-push hook (through GIT_CONFIG_*) that blocks pushes to "main". The tests push to
  // fake remotes and set their own FACTORY_* values, so drop the inherited ones
  // (also SCF_*: an inherited SCF_HOME would beat the test home) and a developer's own Codex key and folder.
  for (const k of Object.keys(process.env)) {
    if (/^(FACTORY_|SCF_|GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$|GH_TOKEN$|GH_CONFIG_DIR$|GITHUB_TOKEN$|CODEX_API_KEY$|CODEX_HOME$)/.test(k)) delete process.env[k];
  }
  // A run container also sends everything through the run's proxy and replaces the git settings of the machine: tests
  // talk to local fakes only and set these themselves where they look at them.
  for (const k of Object.keys(process.env)) {
    if (/^((https?|all|no)_proxy|npm_config_(https_)?proxy|NODE_USE_ENV_PROXY|GIT_CONFIG_(GLOBAL|NOSYSTEM|PARAMETERS))$/i.test(k)) delete process.env[k];
  }
  // Tests commit in temporary repositories. A machine with no git settings of its own (a run container) gets the ones the
  // tests on GitHub use.
  if (![join(homedir(), ".gitconfig"), join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "git", "config")].some((f) => existsSync(f))) {
    const xdg = testTempFolder("git-");
    mkdirSync(join(xdg, "git"));
    writeFileSync(join(xdg, "git", "config"), "[user]\n\tname = CI\n\temail = ci@example.invalid\n[init]\n\tdefaultBranch = main\n");
    process.env.XDG_CONFIG_HOME = xdg;
  }
  // No test finds a credential key of this computer: no systemd credentials folder, and the Docker secrets folder is an empty one.
  delete process.env.CREDENTIALS_DIRECTORY;
  process.env.SCF_DOCKER_SECRETS_DIR = testTempFolder("secrets-");
  // No test may reach the real Keychain: a default fake `security` with its own, empty items file (`fakeKeychain()` replaces it
  // where a test looks at the items).
  useDefaultKeychain();
  // No test looks at the real home folder: the home folder check of a test step gets an empty one (see tools/home-watch.mjs).
  process.env.SCF_WATCH_HOME = testTempFolder("watch-");
  // Keep tests away from the real ~/.claude-factory (config, hooks, learnings, locks) and notifications.
  process.env.FACTORY_HOME = testTempFolder("h-");
  process.env.FACTORY_LOCK_DIR = join(process.env.FACTORY_HOME, "locks");
  process.env.FACTORY_NO_NOTIFY = "1";
  // No server of a test starts the built-in monitor (config.yaml without a monitor); tests/monitor-builtin-server.test.ts drives it.
  process.env.FACTORY_NO_BUILTIN_MONITOR = "1";
  // No server of a test pushes shared metrics; the pusher tests drive their own pusher against a fake receiver.
  process.env.FACTORY_NO_METRICS_PUSH = "1";
  // No server of a test looks at the real disk or removes workspaces of old runs; the tests for these pass their own free space and clock.
  process.env.FACTORY_NO_DISK_CHECK = "1";
  process.env.FACTORY_NO_WORKSPACE_CLEANUP = "1";
  // Servers of tests check the run files on every read (no background run index): many tests write run.json directly.
  process.env.FACTORY_RUN_INDEX_SYNC = "1";
  // Suites that start failing runs without a fake `claude` must never reach a real one for the failure summary.
  process.env.FACTORY_NO_FAILURE_MODEL = "1";
  // No monitor of a test asks a `claude` about a finding; the investigation tests delete this or pass their own investigator.
  process.env.FACTORY_NO_MONITOR_MODEL = "1";
  // No test looks at the tools, sign-ins or login agents of this computer for a redo list; the redo tests pass their own fake computer.
  process.env.FACTORY_NO_MACHINE_PROBE = "1";
  // No server of a test asks a `claude` whether it is signed in (the real one, without `claudeBin`); the sign-in tests drive the probe.
  process.env.FACTORY_NO_SIGN_IN_PROBE = "1";
  // No server of a test starts claude, codex or gh for the health report (#1598); its tests pass fakes.
  process.env.FACTORY_NO_DEPENDENCY_PROBE = "1";
  // No run of a test asks the real claude, codex or git for its version for `run.provenance` (#2108); its tests inject their probes.
  process.env.FACTORY_NO_VERSION_PROBE = "1";
  // No server of a test starts a real system service or stops containers (#1599); the repair tests pass a fake service control.
  process.env.FACTORY_NO_SELF_REPAIR = "1";
  process.env.FACTORY_TRANSIENT_RETRY_MS = "20,20"; // retries of a briefly unavailable service: quick in tests
  process.env.FACTORY_SHELL_FAILURE_RETRIES = "0"; // a plain shell failure is not tried again here: other suites keep their speed; the retry tests set it
  process.env.FACTORY_AGENT_FAILURE_RETRIES = "0"; // a crashed agent step is not tried again here: other suites keep their speed; the retry tests set it
  process.env.FACTORY_GH_RETRY_MS = "10,10"; // retries of a gh read that failed with a temporary error
  // A user's shell steps are held in an OS sandbox on macOS (and refused where that is not possible). Suites run as before on every
  // system; the macOS sandbox tests delete this variable themselves.
  process.env.SCF_USER_SANDBOX = "off";
  // Steps of a user's run get a short environment; the tests' own FAKE_* switches and the area-lock poll must still reach them.
  process.env.FACTORY_STEP_ENV_PASS = "FAKE_*,AREA_LOCK_POLL_MS";
  // No test may reach the real ~/.codex: the personal Codex folder is a temporary one with a fake login file.
  const codexHome = testTempFolder("codex-");
  writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "fake-test-token" } }));
  process.env.CODEX_HOME = codexHome;
}
