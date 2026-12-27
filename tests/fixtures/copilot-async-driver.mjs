// Run by tests/copilot-token-async.test.ts (with tests/fixtures/kill-copilot-write.mjs as a preload): one
// `setCopilotTokenAsync` of the built code (`npm run build` first) on the encrypted file. The token comes from
// SCF_DRIVER_VALUE, so it never shows in a command line. Never touches the macOS Keychain: the file backend is forced.
delete process.env.SCF_SECURITY_BIN;
Object.defineProperty(process, "platform", { value: "linux" });
const { setCopilotTokenAsync } = await import(new URL("../../dist/auth/copilot-token.js", import.meta.url).href);
await setCopilotTokenAsync(process.env.SCF_DRIVER_VALUE ?? "", "cli");
