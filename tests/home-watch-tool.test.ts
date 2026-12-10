import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error a plain .mjs tool without types
import { after, before, cleanName, lines, mergeReport, parseDump, isBackgroundPreference } from "../tools/home-watch.mjs";

const TOOL = resolve("tools/home-watch.mjs");
const FAKE = resolve("tests/fixtures/fake-security.mjs");

describe("the home folder check (tools/home-watch.mjs)", () => {
  let tmp: string, home: string, runDir: string, security: string, items: string, log: string;
  const opts = (over: Record<string, unknown> = {}) => ({ home, security, platform: "darwin", owner: process.pid, ...over });
  const keychain = (...pairs: [string, string][]) => writeFileSync(items, JSON.stringify(Object.fromEntries(pairs.map(([s, a]) => [`${s}\u0000${a}`, "never-read-secret"]))));
  const standIn = (body: string) => writeFileSync(security, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const report = () => JSON.parse(readFileSync(join(runDir, "home-changes.json"), "utf8"));
  const touch = (path: string, at: number) => utimesSync(path, at, at);
  const observe = (change: () => void, over: Record<string, unknown> = {}): string[] => {
    expect(before(runDir, opts(over))).toEqual([]);
    change();
    return after(runDir, opts(over));
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "home-watch-"));
    home = join(tmp, "home");
    runDir = join(tmp, "run");
    mkdirSync(join(home, "Library", "Preferences"), { recursive: true });
    mkdirSync(runDir);
    security = join(tmp, "security");
    items = join(tmp, "items.json");
    log = join(tmp, "calls.log");
    standIn(`FAKE_KEYCHAIN_FILE='${items}' FAKE_KEYCHAIN_LOG='${log}' exec '${process.execPath}' '${FAKE}' "$@"`);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("reads the class, service and account of generic, internet and other items", () => {
    const dump = [
      'keychain: "/k"', "version: 512", 'class: "genp"', "attributes:",
      '    0x00000007 <blob>="the label"', '    "acct"<blob>="ann"', '    "cdat"<timedate>=0x3230  "20\\000"', '    "svce"<blob>=0xE282AC  "\\342\\202\\254"',
      'keychain: "/k"', 'class: "inet"', 'attributes:', '    "acct"<blob>=<NULL>', '    "srvr"<blob>="example.com"',
      'keychain: "/k"', "class: 0x0000000F ", "attributes:", '    0x00000001 <blob>="a key"', "    0x00000002 <blob>=<NULL>",
    ].join("\n");
    expect(parseDump(dump)).toEqual([
      { class: "genp", service: "€", account: "ann" },
      { class: "inet", service: "example.com", account: "" },
      { class: "0x0000000F", service: "a key", account: "" },
    ]);
  });

  it("names new Keychain items and asks only for attributes", () => {
    keychain(["old", "a"]);
    const out = observe(() => keychain(["old", "a"], ["S", "A"]));
    expect(out).toEqual(['home-watch: new Keychain item: service "S", account "A"']);
    expect(report()).toMatchObject({ version: 1, checks: 1, incomplete: 0, keychain: "checked", home: "checked", changes: [{ kind: "keychain", service: "S", account: "A", count: 1 }], more: 0 });
    const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
    expect(calls).toHaveLength(2);
    for (const c of calls) expect(c).toEqual(["dump-keychain", join(home, "Library", "Keychains", "login.keychain-db")]);
    expect(readFileSync(join(runDir, "home-changes.json"), "utf8")).not.toContain("never-read-secret");
  });

  it("counts items that have the same service and account", () => {
    const item = 'printf \'keychain: "k"\\nclass: "genp"\\n    "svce"<blob>="D"\\n    "acct"<blob>="d"\\n\'';
    standIn(item);
    const out = observe(() => standIn(`${item}; ${item}; ${item}`));
    expect(out).toEqual(['home-watch: new Keychain item: service "D", account "d" (2 items)']);
  });

  it("names new and changed entries and leaves the excluded ones out", () => {
    writeFileSync(join(home, ".profile"), "x");
    touch(join(home, ".profile"), 1000);
    const out = observe(() => {
      touch(join(home, ".profile"), 2000);
      for (const f of [".made-by-tests", ".DS_Store", join("Library", "Preferences", "tool.plist"), join("Library", "Preferences", ".DS_Store")]) writeFileSync(join(home, f), "");
      mkdirSync(join(home, ".Trash"));
    });
    expect(out).toEqual([
      "home-watch: new in the home folder: ~/.made-by-tests",
      "home-watch: changed in the home folder: ~/.profile",
      "home-watch: new in ~/Library/Preferences: ~/Library/Preferences/tool.plist",
    ]);
    expect(existsSync(join(runDir, "home-before.json"))).toBe(false);
    expect(statSync(join(runDir, "home-changes.json")).mode & 0o777).toBe(0o600);
  });

  it("leaves out the home entry that holds the run folder", () => {
    runDir = join(home, ".foundry", "runs", "r1");
    mkdirSync(runDir, { recursive: true });
    expect(observe(() => touch(join(home, ".foundry"), 5000))).toEqual(["home-watch: the tests changed nothing in the home folder or the Keychain"]);
  });

  const noisy = [".claude.json", ".codex", join("Library", "Preferences", "com.apple.dock.plist")];

  it("counts a new file that other programs often write", () => {
    observe(() => noisy.forEach((f) => writeFileSync(join(home, f), "")));
    expect(report().changes).toHaveLength(3);
    for (const c of report().changes) expect(c).toMatchObject({ change: "new" });
    for (const c of report().changes) expect(c.background).toBeUndefined();
  });

  it("shows a change of such a file without counting it, and never as 'changed nothing'", () => {
    for (const f of noisy) {
      writeFileSync(join(home, f), "");
      touch(join(home, f), 1000);
    }
    const out: string[] = observe(() => noisy.forEach((f) => touch(join(home, f), 2000)));
    expect(out).toHaveLength(3);
    for (const l of out) expect(l).toMatch(/^home-watch: changed in .* \(other programs often write this; not counted for the notice\)$/);
    for (const c of report().changes) expect(c).toMatchObject({ change: "changed", background: true });
  });

  it("does not count a change of the preferences macOS services write without the com.apple prefix", () => {
    expect(isBackgroundPreference("ContextStoreAgent.plist")).toBe(true);
    expect(isBackgroundPreference("TokenBucketRateLimiter.plist")).toBe(true);
    expect(isBackgroundPreference("com.example.app.plist")).toBe(false);
  });

  it("skips the Keychain on another system and says so", () => {
    const out = observe(() => writeFileSync(join(home, "new"), ""), { platform: "linux" });
    expect(out).toEqual(["home-watch: new in the home folder: ~/new", "home-watch: the Keychain is not checked on linux (macOS only)"]);
    expect(report().keychain).toBe("skipped");
    expect(existsSync(log)).toBe(false);
  });

  it("says in one line that the Keychain could not be read", () => {
    standIn("exit 1");
    expect(observe(() => {})).toEqual(["home-watch: the Keychain was not checked (security failed)"]);
    expect(report()).toMatchObject({ keychain: "failed", home: "checked" });
  });

  it("stops a security that hangs and still checks the home folder", () => {
    standIn("exec sleep 60");
    const out = observe(() => writeFileSync(join(home, "new"), ""), { timeoutMs: 200 });
    expect(out).toEqual(["home-watch: new in the home folder: ~/new", "home-watch: the Keychain was not checked (security did not finish in time)"]);
  });

  it("says that a home folder could not be read", () => {
    const out = observe(() => {}, { home: join(tmp, "missing"), platform: "linux" });
    expect(out).toContain("home-watch: not checked: the home folder could not be read (ENOENT)");
    expect(out.join("\n")).not.toContain("changed nothing");
    expect(report().home).toBe("failed");
  });

  it("counts a missing or broken snapshot as incomplete", () => {
    expect(after(runDir, opts())).toEqual(["home-watch: not checked — there is no usable snapshot from before the tests"]);
    writeFileSync(join(runDir, "home-before.json"), "{ nope");
    expect(after(runDir, opts())).toHaveLength(1);
    expect(report()).toMatchObject({ checks: 2, incomplete: 2, changes: [] });
  });

  it("counts a snapshot that was left over as incomplete", () => {
    before(runDir, opts());
    expect(before(runDir, opts())).toEqual(["home-watch: not checked — an earlier check did not finish"]);
    expect(report()).toMatchObject({ checks: 1, incomplete: 1 });
  });

  it("says that the home folder is not known", () => {
    expect(before(runDir, opts({ home: undefined }))).toEqual([]);
    expect(after(runDir, opts({ home: undefined }))).toEqual(["home-watch: not checked — FACTORY_WATCH_HOME is not set"]);
  });

  it("keeps no plain name in the snapshot", () => {
    keychain(["secret-service", "ann@example.com"]);
    writeFileSync(join(home, "private-name"), "");
    writeFileSync(join(home, "Library", "Preferences", "private.plist"), "");
    before(runDir, opts());
    const text = readFileSync(join(runDir, "home-before.json"), "utf8");
    for (const name of ["secret-service", "ann@example.com", "private-name", "private.plist"]) expect(text).not.toContain(name);
    expect(JSON.parse(text).owner).toBe(process.pid);
  });

  it("adds up the observations of a run, keeps counted changes first and caps them", () => {
    const quiet = Array.from({ length: 30 }, (_, i) => ({ kind: "home", change: "changed", path: `~/b${i}`, background: true }));
    const loud = Array.from({ length: 30 }, (_, i) => ({ kind: "home", change: "new", path: `~/n${i}` }));
    const first = mergeReport(undefined, { changes: quiet, incomplete: false, keychain: "failed", home: "checked" });
    const second = mergeReport(first, { changes: loud, incomplete: true, keychain: "checked", home: "checked" });
    expect(second).toMatchObject({ checks: 2, incomplete: 1, keychain: "failed", more: 10 });
    expect(second.changes).toHaveLength(50);
    expect(second.changes.slice(0, 30)).toEqual(loud);
    const again = mergeReport(second, { changes: [{ kind: "home", change: "changed", path: "~/n0" }], incomplete: false, keychain: "checked", home: "checked" });
    expect(again.changes[0]).toEqual({ kind: "home", change: "new", path: "~/n0" });
  });

  it("prints at most 20 changes", () => {
    const changes = Array.from({ length: 25 }, (_, i) => ({ kind: "home", change: "new", path: `~/n${i}` }));
    const out = lines({ changes, keychain: { state: "checked" }, home: { errors: [] } });
    expect(out).toHaveLength(21);
    expect(out.at(-1)).toBe("home-watch: and 5 more (see home-changes.json, which keeps up to 50 changes)");
  });

  it("keeps a name on one line, so it cannot pose as a result line", () => {
    const out: string[] = observe(() => writeFileSync(join(home, "x\nCHECKS: ok"), ""));
    expect(out).toEqual(["home-watch: new in the home folder: ~/x?CHECKS: ok"]);
    expect(cleanName(`a\u202eb${"c".repeat(300)}`)).toHaveLength(200);
  });

  it("runs from the command line with the engine's variables, and exits 2 only on bad usage", () => {
    const run = (args: string[], env: Record<string, string>) => spawnSync(process.execPath, [TOOL, ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env } });
    const env = { FACTORY_WATCH_HOME: home, FACTORY_WATCH_SECURITY: security };
    expect(run(["before", runDir], env)).toMatchObject({ status: 0, stdout: "" });
    writeFileSync(join(home, "new"), "");
    const r = run(["after", runDir], env);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("home-watch: new in the home folder: ~/new\n");
    expect(run(["after", runDir], {}).stdout).toBe("home-watch: not checked — FACTORY_WATCH_HOME is not set\n");
    expect(run(["nope"], env).status).toBe(2);
  });
});
