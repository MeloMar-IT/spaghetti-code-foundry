// Runs the real macOS `security` tool (find, list, `scf doctor keychain --delete`) against a keychain this test
// creates in the temp folder and deletes again. Only on macOS, and only in `npm run test:large` (never in
// `npm test`: story runs must not touch the Keychain). The login keychain is never used: SCF_SECURITY_BIN points at
// a wrapper script in the temp folder that refuses any call not naming the throw-away keychain, then runs the real
// tool. The production launcher starts the wrapper, and the spawn record shows it.
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { keychainDoctorCommand } from "../src/credentials/doctor.js";
import { KEYCHAIN_SERVICE, addItem, deleteItem, findItem, findKey, listKeyItems } from "../src/credentials/keychain.js";
import { SONAR_TOKEN_ACCOUNT, SONAR_TOKEN_SERVICE, clearSonarToken, hasSonarToken, readSonarToken } from "../src/sonar.js";
import { allowToolBin, takeToolSpawns } from "./helpers/keychain-spawns.js";
import { useDefaultKeychain } from "./helpers/default-keychain.js";

const REAL = "/usr/bin/security";
const KEYCHAIN_LAST = ["find-generic-password", "delete-generic-password", "dump-keychain"];

const sec = (args: string[]) => spawnSync(REAL, args, { encoding: "utf8", timeout: 30_000 });
const sorted = (list: string[]) => [...list].sort();

/** A shell wrapper: logs `<op> <last argument>` per call, refuses a call not naming `keychain`, then runs the real tool. */
function wrapper(dir: string, keychain: string): { bin: string; log: string } {
  const bin = join(dir, "security-wrapper");
  const log = join(dir, "calls.log");
  const script = `#!/bin/sh
last=""
for a in "$@"; do last="$a"; done
case "$1" in ${KEYCHAIN_LAST.join("|")}) ;; *) echo "refused $1" >> '${log}'; exit 97 ;; esac
printf '%s %s\\n' "$1" "$last" >> '${log}'
[ "$last" = '${keychain}' ] || exit 97
exec '${REAL}' "$@"
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  return { bin, log };
}

/** A shell wrapper that allows only add, find and delete naming `service` (`-s`), logs the operation, keeps stdin. */
function serviceWrapper(dir: string, service: string): { bin: string; log: string } {
  const bin = join(dir, "security-service-wrapper");
  const log = join(dir, "service-calls.log");
  const script = `#!/bin/sh
case "$1" in add-generic-password|find-generic-password|delete-generic-password) ;; *) echo "refused $1" >> '${log}'; exit 97 ;; esac
seen=""
prev=""
for a in "$@"; do
  [ "$prev" = "-s" ] && seen="$a"
  prev="$a"
done
[ "$seen" = '${service}' ] || { echo "refused $1" >> '${log}'; exit 97; }
echo "$1" >> '${log}'
exec '${REAL}' "$@"
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  return { bin, log };
}

/**
 * Runs `use` with a new keychain file in a temp folder and a temp data folder, then removes both and restores the
 * environment. `sec` and the wrapper are the only ways to the tool, and both name that file.
 */
async function withThrowAwayKeychain(use: (ctx: { dir: string; home: string; keychain: string }) => void | Promise<void>): Promise<void> {
  const saved = {
    FACTORY_HOME: process.env.FACTORY_HOME,
    SCF_KEYCHAIN: process.env.SCF_KEYCHAIN,
    SCF_TEST_REAL_KEYCHAIN: process.env.SCF_TEST_REAL_KEYCHAIN,
  };
  let dir: string | undefined;
  let home: string | undefined;
  let path: string | undefined;
  let file: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "scf-real-keychain-"));
    home = mkdtempSync(join(tmpdir(), "scf-real-keychain-home-"));
    path = join(dir, "scf-test.keychain");
    const made = sec(["create-keychain", "-p", randomBytes(16).toString("hex"), path]);
    expect(made.status, made.stderr).toBe(0);
    file = existsSync(`${path}-db`) ? `${path}-db` : path;
    expect(existsSync(file)).toBe(true);
    await use({ dir, home, keychain: file });
  } finally {
    const problems: string[] = [];
    try {
      if (path) {
        const gone = sec(["delete-keychain", path]);
        if (gone.status !== 0) problems.push(`delete-keychain exited ${gone.status}: ${gone.stderr}`);
      }
      for (const folder of [dir, home]) {
        if (!folder) continue;
        try {
          rmSync(folder, { recursive: true, force: true });
        } catch (e) {
          problems.push(`could not remove ${folder}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } finally {
      useDefaultKeychain();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    if (path && dir) {
      const listed = sec(["list-keychains", "-d", "user"]);
      if (listed.status !== 0) problems.push(`list-keychains exited ${listed.status}`);
      else if (listed.stdout.includes(basename(dir))) problems.push("the throw-away keychain is still in the user search list");
      if (existsSync(dir)) problems.push("the temp folder is still there");
      if (file && existsSync(file)) problems.push("the keychain file is still there");
    }
    if (problems.length) throw new Error(`cleanup failed: ${problems.join("; ")}`);
  }
}

/** Points the production code at the throw-away keychain, through the wrapper. */
function useWrapper(dir: string, home: string, keychain: string): { bin: string; log: string } {
  const w = wrapper(dir, keychain);
  allowToolBin(w.bin);
  takeToolSpawns();
  process.env.SCF_TEST_REAL_KEYCHAIN = "1";
  process.env.SCF_KEYCHAIN = keychain;
  process.env.SCF_SECURITY_BIN = w.bin;
  process.env.FACTORY_HOME = home;
  return w;
}

describe.skipIf(process.platform !== "darwin")("the real security tool on a throw-away keychain", () => {
  it("finds, lists and removes items, and never uses another keychain", async () => {
    await withThrowAwayKeychain(({ dir, home, keychain }) => {
      const items = [0, 1, 2].map(() => ({ id: randomUUID(), value: randomBytes(32).toString("hex") }));
      for (const { id, value } of items) {
        const added = sec(["add-generic-password", "-s", KEYCHAIN_SERVICE, "-a", id, "-w", value, keychain]);
        expect(added.status, added.stderr).toBe(0);
      }
      const [a, b, c] = items as [(typeof items)[0], (typeof items)[0], (typeof items)[0]];

      const w = useWrapper(dir, home, keychain);
      process.env.SCF_KEYCHAIN = keychain;

      expect(findKey(a.id)).toBe(a.value);
      expect(sorted(listKeyItems())).toEqual(sorted(items.map((i) => i.id)));

      writeFileSync(join(home, "credentials.json"), JSON.stringify({ version: 1, keyId: a.id, retiredKeyIds: [b.id], credentials: [] }));
      const out: string[] = [];
      const err: string[] = [];
      const code = keychainDoctorCommand([], { delete: true }, (l) => out.push(l), (l) => err.push(l));
      expect(code, err.join("\n")).toBe(0);
      expect(err).toEqual([]);
      const text = out.join("\n");
      expect(text).toContain("credential key items: 3");
      expect(text).toContain("in use: 2");
      expect(text).toContain("unused: 1");
      expect(text).toContain("removed 1, kept 0 (in use now), failed 0, left 0");
      for (const { value } of items) expect(text).not.toContain(value);

      expect(sorted(listKeyItems())).toEqual(sorted([a.id, b.id]));
      expect(findKey(c.id)).toBeUndefined();
      expect(findKey(a.id)).toBe(a.value);
      expect(findKey(b.id)).toBe(b.value);
      expect(sec(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", c.id, keychain]).status).toBe(44);

      // find, list, doctor (list, delete, list), list, then three finds: every call named the throw-away keychain
      const ops = ["find-generic-password", "dump-keychain", "dump-keychain", "delete-generic-password", "dump-keychain", "dump-keychain", "find-generic-password", "find-generic-password", "find-generic-password"];
      expect(readFileSync(w.log, "utf8").split("\n").filter(Boolean)).toEqual(ops.map((op) => `${op} ${keychain}`));
      expect(takeToolSpawns()).toEqual(ops.map(() => w.bin));

      const refusals = process.env.SCF_TEST_KEYCHAIN_REFUSALS;
      if (refusals && existsSync(refusals)) {
        const mine = readFileSync(refusals, "utf8").split("\n").filter((l) => l.includes(`"pid":${process.pid},`));
        expect(mine).toEqual([]);
      }
    });
  });

  // Opt-in, and only for a person who has set up a disposable macOS account (or similar) with its own default keychain.
  // SCF_TEST_DISPOSABLE_KEYCHAIN=1 is that person's statement that the account is disposable: this case writes to the
  // account's default keychain, because the tool cannot take a keychain path in front of a password read from stdin.
  // The wrapper allows only the test's own random service, and the finally block removes it again.
  it.runIf(process.env.SCF_TEST_DISPOSABLE_KEYCHAIN === "1")("stores, replaces, reads and removes one temporary item on stdin", () => {
    const dir = mkdtempSync(join(tmpdir(), "scf-real-service-"));
    const service = `scf-test-${randomUUID()}`;
    const account = "scf-test-account";
    const saved = { SCF_KEYCHAIN: process.env.SCF_KEYCHAIN, SCF_SECURITY_BIN: process.env.SCF_SECURITY_BIN, SCF_TEST_REAL_KEYCHAIN: process.env.SCF_TEST_REAL_KEYCHAIN };
    try {
      expect(sec(["default-keychain"]).status).toBe(0);
      const w = serviceWrapper(dir, service);
      allowToolBin(w.bin);
      takeToolSpawns();
      delete process.env.SCF_KEYCHAIN;
      delete process.env.SCF_TEST_REAL_KEYCHAIN;
      process.env.SCF_SECURITY_BIN = w.bin;
      const first = randomBytes(20).toString("hex");
      const second = randomBytes(20).toString("hex");

      addItem(service, account, first);
      expect(findItem(service, account)).toBe(first);
      expect(sec(["find-generic-password", "-s", service, "-a", account, "-w"]).stdout.trim()).toBe(first);
      addItem(service, account, second);
      expect(findItem(service, account)).toBe(second);
      expect(sec(["find-generic-password", "-s", service, "-a", account, "-w"]).stdout.trim()).toBe(second);
      expect(deleteItem(service, account)).toBe(true);
      expect(findItem(service, account)).toBeUndefined();
      expect(deleteItem(service, account)).toBe(false);

      const ops = ["add", "find", "find", "add", "find", "find", "delete", "find", "delete"].map((op) => `${op}-generic-password`);
      expect(readFileSync(w.log, "utf8").split("\n").filter(Boolean)).toEqual(ops);
      expect(takeToolSpawns()).toEqual(ops.map(() => w.bin));
      const refusals = process.env.SCF_TEST_KEYCHAIN_REFUSALS;
      if (refusals && existsSync(refusals)) {
        const mine = readFileSync(refusals, "utf8").split("\n").filter((l) => l.includes(`"pid":${process.pid},`));
        expect(mine).toEqual([]);
      }
    } finally {
      sec(["delete-generic-password", "-s", service, "-a", account]);
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      useDefaultKeychain();
      rmSync(dir, { recursive: true, force: true });
      expect(sec(["find-generic-password", "-s", service]).status).toBe(44);
    }
  });

  // The seed and the replace use the tool with the password as an argument: the tool cannot take the keychain path
  // in front of a password read from stdin (it prints its usage), and a keychain after `-w` would be the password.
  // The production store on stdin is run by the opt-in case above; the fake tool chain in tests/sonar-api.test.ts covers it too.
  it("reads, sees a replace of and removes the SonarQube token item", async () => {
    await withThrowAwayKeychain(async ({ dir, home, keychain }) => {
      // built at run time, so this file holds no token-shaped string
      const first = randomBytes(20).toString("hex");
      const second = randomBytes(20).toString("hex");
      const put = (value: string) => {
        const added = sec(["add-generic-password", "-U", "-s", SONAR_TOKEN_SERVICE, "-a", SONAR_TOKEN_ACCOUNT, "-w", value, keychain]);
        expect(added.status, added.stderr).toBe(0);
      };
      put(first);
      const w = useWrapper(dir, home, keychain);

      expect(await readSonarToken()).toBe(first);
      expect(hasSonarToken()).toBe(true);
      put(second);
      expect(await readSonarToken()).toBe(second);
      expect(clearSonarToken()).toBe(true);
      expect(hasSonarToken()).toBe(false);
      expect(clearSonarToken()).toBe(false);

      const ops = ["find", "find", "find", "delete", "find", "delete"].map((op) => `${op}-generic-password`);
      expect(readFileSync(w.log, "utf8").split("\n").filter(Boolean)).toEqual(ops.map((op) => `${op} ${keychain}`));
      expect(takeToolSpawns()).toEqual(ops.map(() => w.bin));
    });
  });
});
