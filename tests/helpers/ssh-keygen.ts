import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const FAKE = resolve("tests/fixtures/fake-ssh-keygen.mjs");

export interface KeygenCall {
  args: string[];
  dir: string;
  dirMode: number;
}
export interface FakeKeygen {
  /** The calls so far. */
  calls(): KeygenCall[];
  /** The pairs the fake made, in order. */
  pairs(): { privateKey: string; publicKey: string }[];
  /** Sets or clears FAKE_KEYGEN_FAIL. */
  fail(mode?: "exit" | "private" | "public" | "no-private" | "no-public" | "stuck"): void;
  remove(): void;
}

const lines = <T>(file: string): T[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as T)
    : [];

/** Points the key maker at a fake `ssh-keygen`. Call `remove()` when done. */
export function fakeKeygen(): FakeKeygen {
  const dir = mkdtempSync(join(tmpdir(), "fake-keygen-"));
  const bin = join(dir, "ssh-keygen");
  const log = join(dir, "calls.log");
  const keys = join(dir, "keys.log");
  const failFile = join(dir, "fail");
  // The wrapper gives the fake its settings itself: on Linux CI a child sometimes got none of the variables set here after a
  // helper had replaced `process.env`, so the keys it made were not logged.
  writeFileSync(bin, `#!/bin/sh\nexport FAKE_KEYGEN_LOG='${log}' FAKE_KEYGEN_KEYS='${keys}'\nFAKE_KEYGEN_FAIL=\nif [ -f '${failFile}' ]; then FAKE_KEYGEN_FAIL=$(cat '${failFile}'); fi\nexport FAKE_KEYGEN_FAIL\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(bin, 0o755);
  process.env.SCF_SSH_KEYGEN_BIN = bin;
  return {
    calls: () => lines<KeygenCall>(log),
    pairs: () => lines<{ privateKey: string; publicKey: string }>(keys),
    fail: (mode) => {
      if (mode) writeFileSync(failFile, mode);
      else rmSync(failFile, { force: true });
    },
    remove: () => {
      delete process.env.SCF_SSH_KEYGEN_BIN;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
