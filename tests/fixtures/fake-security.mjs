#!/usr/bin/env node
// A fake of /usr/bin/security for the three calls the credential store makes.
// The logic and its FAKE_KEYCHAIN_* switches are in fake-keychain-core.mjs.
// FAKE_KEYCHAIN_HOLD_ADD=<gate>: an add writes its pid to `<gate>.started` after it read its input, then waits (at most
// 30 s) until the file <gate> exists, before it stores the item. Only this process fake holds: the in-process fake never does.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fakeSecurity } from "./fake-keychain-core.mjs";

const args = process.argv.slice(2);
const input = args[0] === "add-generic-password" ? readFileSync(0, "utf8") : "";
const gate = process.env.FAKE_KEYCHAIN_HOLD_ADD;
if (gate && args[0] === "add-generic-password") {
  writeFileSync(`${gate}.started`, String(process.pid));
  const nap = new Int32Array(new SharedArrayBuffer(4));
  const end = Date.now() + 30_000;
  while (!existsSync(gate) && Date.now() < end) Atomics.wait(nap, 0, 0, 20);
}
const r = fakeSecurity(args, input);
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
process.exitCode = r.status;
