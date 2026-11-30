// The default fake `security` tool of a test process, and the report of refused Keychain calls.
// No imports from src or vitest: tests/global-setup.ts and the browser harness load this too.
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface DefaultKeychain {
  bin: string;
  items: string;
}

let made: DefaultKeychain | undefined;

function make(): DefaultKeychain {
  const dir = mkdtempSync(join(tmpdir(), "test-keychain-"));
  const bin = join(dir, "security");
  const items = join(dir, "items.json");
  const fake = fileURLToPath(new URL("../fixtures/fake-security.mjs", import.meta.url));
  // While nothing is stored, a find answers "not found" without starting node.
  writeFileSync(bin, `#!/bin/sh\n[ "$1" = find-generic-password ] && [ ! -f '${items}' ] && exit 44\nFAKE_KEYCHAIN_FILE='${items}' exec '${process.execPath}' '${fake}' "$@"\n`);
  chmodSync(bin, 0o755);
  return { bin, items };
}

/** Points `SCF_SECURITY_BIN` at the default fake, which has its own items file. The first call makes it. */
export function useDefaultKeychain(): DefaultKeychain {
  made ??= make();
  process.env.SCF_SECURITY_BIN = made.bin;
  return made;
}

const LISTED = 20;

/** What to print about the refused calls in `file` (one JSON line each), or undefined when there are none. */
export function refusalReport(file: string): string | undefined {
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  if (!lines.length) return undefined;
  const calls = lines.flatMap((line) => {
    try {
      const { pid, op } = JSON.parse(line) as { pid: number; op: string };
      return [`  pid ${pid}: ${op}`];
    } catch {
      return []; // counted, not listed
    }
  });
  const more = calls.length > LISTED ? [`  … and ${calls.length - LISTED} more`] : [];
  return [`${lines.length} Keychain call(s) were refused during the tests (see SCF_TEST_REAL_KEYCHAIN):`, ...calls.slice(0, LISTED), ...more].join("\n");
}
