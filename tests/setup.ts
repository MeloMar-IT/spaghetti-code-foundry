import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inject } from "vitest";
import { useDefaultKeychain } from "./helpers/default-keychain.js";

// Tests must behave the same everywhere — also inside a factory run, which sets FACTORY_* variables
// and a git pre-push hook (through GIT_CONFIG_*) that blocks pushes to "main". The tests push to
// fake remotes and set their own FACTORY_* values, so drop the inherited ones
// (also SCF_*: an inherited SCF_HOME would beat the test home) and a developer's own Codex key and folder.
for (const k of Object.keys(process.env)) {
  if (/^(FACTORY_|SCF_|GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$|GH_TOKEN$|GH_CONFIG_DIR$|GITHUB_TOKEN$|CODEX_API_KEY$|CODEX_HOME$)/.test(k)) delete process.env[k];
}
// No test may reach the real Keychain: a default fake `security` with its own, empty items file (`fakeKeychain()` replaces it
// where a test looks at the items).
useDefaultKeychain();
// src refuses the real tool in a test run and records the call here; tests/global-setup.ts then fails the run.
const refusals = inject("keychainRefusals");
if (refusals) process.env.SCF_TEST_KEYCHAIN_REFUSALS = refusals;
// No test looks at the real home folder: the home folder check of a test step gets an empty one (see tools/home-watch.mjs).
process.env.SCF_WATCH_HOME = mkdtempSync(join(tmpdir(), "watch-home-"));
// Keep tests away from the real ~/.claude-factory (config, hooks, learnings, locks) and notifications.
process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "factory-home-"));
process.env.FACTORY_LOCK_DIR = join(process.env.FACTORY_HOME, "locks");
process.env.FACTORY_NO_NOTIFY = "1";
// No server of a test starts the built-in monitor (config.yaml without a monitor); tests/monitor-builtin-server.test.ts drives it.
process.env.FACTORY_NO_BUILTIN_MONITOR = "1";
// No server of a test pushes shared metrics; the pusher tests drive their own pusher against a fake receiver.
process.env.FACTORY_NO_METRICS_PUSH = "1";
// Servers of tests check the run files on every read (no background run index): many tests write run.json directly.
process.env.FACTORY_RUN_INDEX_SYNC = "1";
// Suites that start failing runs without a fake `claude` must never reach a real one for the failure summary.
process.env.FACTORY_NO_FAILURE_MODEL = "1";
// No test looks at the tools, sign-ins or login agents of this computer for a redo list; the redo tests pass their own fake computer.
process.env.FACTORY_NO_MACHINE_PROBE = "1";
// No server of a test asks a `claude` whether it is signed in (the real one, without `claudeBin`); the sign-in tests drive the probe.
process.env.FACTORY_NO_SIGN_IN_PROBE = "1";
process.env.FACTORY_TRANSIENT_RETRY_MS = "20,20"; // retries of a briefly unavailable service: quick in tests
process.env.FACTORY_GH_RETRY_MS = "10,10"; // retries of a gh read that failed with a temporary error
// A user's shell steps are held in an OS sandbox on macOS (and refused where that is not possible). Suites run as before on every
// system; the macOS sandbox tests delete this variable themselves.
process.env.SCF_USER_SANDBOX = "off";
// Steps of a user's run get a short environment; the tests' own FAKE_* switches and the area-lock poll must still reach them.
process.env.FACTORY_STEP_ENV_PASS = "FAKE_*,AREA_LOCK_POLL_MS";
// No test may reach the real ~/.codex: the personal Codex folder is a temporary one with a fake login file.
const codexHome = mkdtempSync(join(tmpdir(), "codex-home-"));
writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "fake-test-token" } }));
process.env.CODEX_HOME = codexHome;
