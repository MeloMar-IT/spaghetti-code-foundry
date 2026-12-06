import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readLoadSensitive, readTestRuns } from "../src/self-tests.js";

// tools/test-env silence around a full run of a package with the Foundry's name, with a fake npm. It uses the built dist/.
const TOOL = resolve("tools/test-env");
const SLOT = resolve("tools/test-slot");
const NAME = (JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { name: string }).name;

let tmp: string;
let repo: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "self-watch-")));
  repo = join(tmp, "repo");
  mkdirSync(join(repo, "tests"), { recursive: true });
  mkdirSync(join(tmp, "bin"));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: NAME }));
  writeFileSync(join(repo, "tests/a.test.ts"), "v1\n");
  const g = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, stdio: "ignore" });
  g("init", "-b", "main");
  g("add", "-A");
  g("commit", "-m", "v1");
  g("update-ref", "refs/remotes/origin/main", "HEAD");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** `full`: what `npm test` does. `alone`: what `npm test -- <file>` does. Both are shell text; files outside the repository keep the tree clean. */
function fakeNpm(full: string, alone = "exit 0") {
  const npm = join(tmp, "bin", "npm");
  writeFileSync(npm, `#!/bin/sh\nif [ "$#" -gt 1 ]; then echo "$3" >> "${tmp}/alone"; ${alone}; fi\necho x >> "${tmp}/runs"\n${full}\n`);
  chmodSync(npm, 0o755);
}
const passing = (ms: number) => `echo " ✓ tests/a.test.ts (2 tests) ${ms}ms"; echo " Test Files  1 passed (1)"; exit 0`;
const FAILING = 'echo " FAIL  tests/a.test.ts > adds numbers"; echo " Test Files  1 failed (1)"; exit 1';
const hangFirst = (then: string) => `if [ ! -f "${tmp}/again" ]; then touch "${tmp}/again"; echo " ✓ tests/hung.test.ts (1 test) 5ms"; echo " Test Files  1 passed (1)"; sleep 60; fi\n${then}`;

const start = (cmd: string, extra: Record<string, string> = {}) => {
  const child = spawn(process.execPath, [TOOL, "silence", SLOT, join(tmp, "data", "test-slots"), "sh", "-c", cmd], {
    cwd: repo,
    env: {
      PATH: `${join(tmp, "bin")}${delimiter}${process.env.PATH ?? ""}`, TMPDIR: tmpdir(), FACTORY_VAR_TEST_SLOTS: "1", FACTORY_TEST_NICE: "0",
      FACTORY_TEST_SILENCE_SEC: "1", FACTORY_TEST_SILENCE_GRACE_MS: "300", FACTORY_TEST_SLOT_TRACK_MS: "100", ...extra,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const done = new Promise<{ status: number | null; out: string }>((r) => child.on("close", (status) => r({ status, out })));
  return { child, done };
};
const runs = () => readTestRuns(join(tmp, "data"));
const marks = () => readLoadSensitive(join(tmp, "data")).map((m) => m.file);
const lines = (name: string) => (existsSync(join(tmp, name)) ? readFileSync(join(tmp, name), "utf8").trim().split("\n") : []);

describe("the watchdog on a full run of the Foundry's own suite", () => {
  it("records the run and passes the output through", async () => {
    fakeNpm(passing(42));
    const r = await start("npm test").done;
    expect(r.status).toBe(0);
    expect(r.out).toContain("tests/a.test.ts (2 tests) 42ms");
    expect(runs()).toMatchObject([{ cmd: "npm test", ok: true, slowest: [{ file: "tests/a.test.ts", ms: 42 }] }]);
  });

  it("after a hang, records the replacement run only", async () => {
    fakeNpm(hangFirst(passing(42)));
    expect((await start("npm test").done).status).toBe(0);
    expect(lines("runs")).toHaveLength(2);
    expect(runs()).toHaveLength(1);
    expect(runs()[0]?.slowest).toEqual([{ file: "tests/a.test.ts", ms: 42 }]);
    expect(runs()[0]!.ms).toBeLessThan(1000);
  });

  it("records nothing and runs nothing alone after two hangs", async () => {
    fakeNpm(`echo " FAIL  tests/a.test.ts > adds"; echo " Test Files  1 failed (1)"; sleep 60`);
    expect((await start("npm test").done).status).toBe(125);
    expect(runs()).toEqual([]);
    expect(lines("alone")).toEqual([]);
  });

  it("diagnoses a failed run and keeps its exit code", async () => {
    fakeNpm(FAILING);
    expect((await start("npm test").done).status).toBe(1);
    expect(lines("alone")).toEqual(["tests/a.test.ts", "tests/a.test.ts"]);
    expect(marks()).toEqual(["tests/a.test.ts"]);
    expect(runs()).toMatchObject([{ ok: false }]);
  });

  it("does not diagnose when the caller does that itself", async () => {
    fakeNpm(FAILING);
    expect((await start("npm test", { FACTORY_SELF_TEST_DIAGNOSE: "no" }).done).status).toBe(1);
    expect(lines("alone")).toEqual([]);
    expect(runs()).toHaveLength(1);
  });

  it("ignores a quick test", async () => {
    fakeNpm(FAILING);
    expect((await start("true; npm test").done).status).toBe(1);
    expect(runs()).toEqual([]);
    expect(lines("alone")).toEqual([]);
  });

  it("a cancel during an alone run ends it, starts no other and leaves no mark", async () => {
    fakeNpm(FAILING, `touch "${tmp}/in-alone"; sleep 60`);
    const { child, done } = start("npm test", { FACTORY_TEST_SILENCE_SEC: "600" });
    await new Promise<void>((ready) => {
      // the watch event can be missed on some systems: the file is also looked for at a short interval
      const done = () => (w.close(), clearInterval(poll), ready());
      const w = watch(tmp, () => existsSync(join(tmp, "in-alone")) && done());
      const poll = setInterval(() => existsSync(join(tmp, "in-alone")) && done(), 50);
      if (existsSync(join(tmp, "in-alone"))) done();
    });
    child.kill("SIGTERM");
    expect((await done).status).toBe(143);
    expect(lines("alone")).toHaveLength(1);
    expect(marks()).toEqual([]);
  });
});
