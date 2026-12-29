// Run by tests/copilot-token-async.test.ts (with tests/fixtures/kill-copilot-write.mjs as a preload) and by
// tests/copilot-token-tool-lifetime.test.ts: one `setCopilotTokenAsync` (or `clearCopilotTokenAsync`, SCF_DRIVER_OP=clear)
// of the built code (`npm run build` first). The token comes from SCF_DRIVER_VALUE, so it never shows in a command line.
// By default the file backend is forced. With SCF_DRIVER_BACKEND=keychain it uses SCF_SECURITY_BIN, the fake `security`
// that the test sets. The real tool is still refused, because the VITEST env of the test run is inherited.
// SCF_DRIVER_PAUSE_BEFORE_RECORD=<gate>: before each tool call writes its record, the driver writes the pid of its shell to
// `<gate>.paused` and waits (at most 30 s) until the file <gate> exists.
import { existsSync, writeFileSync } from "node:fs";

if (process.env.SCF_DRIVER_BACKEND !== "keychain") {
  delete process.env.SCF_SECURITY_BIN;
  Object.defineProperty(process, "platform", { value: "linux" });
}
const { setCopilotTokenAsync, clearCopilotTokenAsync } = await import(new URL("../../dist/auth/copilot-token.js", import.meta.url).href);
const pause = process.env.SCF_DRIVER_PAUSE_BEFORE_RECORD;
if (pause) {
  const { setBeforeRecordHookForTests } = await import(new URL("../../dist/credentials/keychain.js", import.meta.url).href);
  setBeforeRecordHookForTests((shellPid) => {
    writeFileSync(`${pause}.paused`, String(shellPid));
    const nap = new Int32Array(new SharedArrayBuffer(4));
    const end = Date.now() + 30_000;
    while (!existsSync(pause) && Date.now() < end) Atomics.wait(nap, 0, 0, 20);
  });
}
if (process.env.SCF_DRIVER_OP === "clear") await clearCopilotTokenAsync("cli");
else await setCopilotTokenAsync(process.env.SCF_DRIVER_VALUE ?? "", "cli");
