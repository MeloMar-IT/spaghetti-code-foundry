// The seeded server for layouts-compare.ts. tests/setup.ts needs the Vitest runner, so the same isolation is set here
// before anything of the app is loaded: a temporary data folder, a fake Keychain, no notifications, no real services.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const k of Object.keys(process.env)) {
  if (/^(FACTORY_|SCF_|GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$|GH_TOKEN$|GH_CONFIG_DIR$|GITHUB_TOKEN$|CODEX_API_KEY$|CODEX_HOME$)/.test(k)) delete process.env[k];
}
process.env.NODE_ENV = "test"; // the app refuses the real Keychain tool in a test run
const { useDefaultKeychain } = await import("../helpers/default-keychain.js");
useDefaultKeychain();
process.env.FACTORY_HOME = mkdtempSync(join(tmpdir(), "factory-home-"));
process.env.FACTORY_LOCK_DIR = join(process.env.FACTORY_HOME, "locks");
for (const k of ["FACTORY_NO_NOTIFY", "FACTORY_NO_METRICS_PUSH", "FACTORY_RUN_INDEX_SYNC", "FACTORY_NO_FAILURE_MODEL", "FACTORY_NO_SIGN_IN_PROBE"]) process.env[k] = "1";
const codexHome = mkdtempSync(join(tmpdir(), "codex-home-"));
writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "fake-test-token" } }));
process.env.CODEX_HOME = codexHome;

const { startSeeded } = await import("./seed.js");
const seeded = await startSeeded();
const stop = async () => {
  await seeded.close();
  process.exit(0);
};
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => void stop());
const { close: _close, ...data } = seeded;
process.stdout.write(`UI_TEST_SEED ${JSON.stringify(data)}\n`);
