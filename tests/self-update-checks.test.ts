// The self-update with no release record: GitHub's checks on the code, or a short check, instead of the whole suite (`self_update.tests`).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ChecksVerdict, type CheckRun, ghChannel, judgeChecks } from "../src/self-update-channel.js";
import { SMOKE_TESTS, smokeStep } from "../src/self-update-tests.js";
import { ConfigSchema } from "../src/config.js";
import { fakeChannelGh, fixture, removeFixtures, STEPS, updater, type Fx } from "./helpers/self-update.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(removeFixtures);

const ok = (name: string): CheckRun => ({ name, status: "completed", conclusion: "success" });

describe("the setting", () => {
  it("defaults to github and takes full and smoke", () => {
    expect(ConfigSchema.parse({}).self_update.tests).toBe("github");
    for (const t of ["full", "smoke"]) expect(ConfigSchema.safeParse({ self_update: { tests: t } }).success).toBe(true);
    expect(ConfigSchema.safeParse({ self_update: { tests: "none" } }).success).toBe(false);
  });
});

describe("judgeChecks", () => {
  it("accepts finished checks that all passed, at least one about tests; skipped and neutral count as passed", () => {
    expect(judgeChecks([ok("build"), ok("tests 1 of 8"), { name: "deploy", status: "completed", conclusion: "skipped" }, { name: "x", status: "completed", conclusion: "neutral" }])).toEqual({ ok: true, by: "4 checks" });
  });
  const bad: [string, CheckRun[], RegExp][] = [
    ["no checks", [], /no checks/],
    ["none about tests", [ok("build"), ok("lint")], /about tests/],
    ["one still running", [ok("tests"), { name: "build", status: "in_progress", conclusion: null }], /not finished/],
    ["one failed", [ok("tests"), { name: "build", status: "completed", conclusion: "failure" }], /did not pass/],
    ["one cancelled", [ok("tests"), { name: "build", status: "completed", conclusion: "cancelled" }], /did not pass/],
    ["one timed out", [ok("tests"), { name: "build", status: "completed", conclusion: "timed_out" }], /did not pass/],
  ];
  it.each(bad)("refuses %s", (_n, runs, why) => {
    const v = judgeChecks(runs);
    expect(v.ok).toBe(false);
    expect((v as { why: string }).why).toMatch(why);
  });
});

describe("ghChannel().checksPassed", () => {
  const C = "c".repeat(40);
  const P1 = "b".repeat(40); // the first parent: the earlier main
  const H = "d".repeat(40); // the second parent: the merged branch
  const T = "e".repeat(40);
  /** A fake gh and a fake check reader: the gh answers `{tree, parents}` by commit, the reader gives the check runs by commit. */
  const gh = (answers: { info?: Record<string, { tree: string; parents: string[] }>; checks?: Record<string, CheckRun[]>; fail?: boolean }) => {
    const calls: string[] = [];
    const run = async (args: string[]): Promise<string> => {
      calls.push(args.join(" "));
      if (answers.fail) throw new Error("gh: not signed in");
      const sha = /commits\/([0-9a-f]{40})/.exec(args[1] ?? "")?.[1] ?? "";
      return JSON.stringify(answers.info?.[sha] ?? { tree: T, parents: [] });
    };
    const asked: string[] = [];
    const checks = async (_repo: string, sha: string): Promise<CheckRun[]> => (asked.push(sha), answers.checks?.[sha] ?? []);
    return { channel: ghChannel(run, undefined, checks), calls, asked };
  };

  it("accepts a commit whose own checks passed", async () => {
    const g = gh({ checks: { [C]: [ok("tests 1 of 8"), ok("build")] } });
    expect(await g.channel.checksPassed("o/r", C)).toEqual({ ok: true, by: "2 checks on this commit" });
  });

  it("accepts the checks of the merged branch (the second parent) when it has the same tree: a merge made on GitHub", async () => {
    const g = gh({ info: { [C]: { tree: T, parents: [P1, H] }, [H]: { tree: T, parents: [] } }, checks: { [H]: [ok("all tests"), ok("build")] } });
    expect(await g.channel.checksPassed("o/r", C)).toEqual({ ok: true, by: `2 checks on the merged branch ${H.slice(0, 7)}` });
    expect(g.asked).toEqual([C, H]); // the first parent is never asked: it is the old main
  });

  it("refuses a merged branch with another tree, and a commit whose checks failed", async () => {
    const other = gh({ info: { [C]: { tree: T, parents: [P1, H] }, [H]: { tree: "f".repeat(40), parents: [] } }, checks: { [H]: [ok("tests")] } });
    expect(await other.channel.checksPassed("o/r", C)).toEqual({ ok: false, why: "the merged branch is not the same code" });
    const failed = gh({ checks: { [C]: [ok("tests"), { name: "build", status: "completed", conclusion: "failure" }] } });
    expect((await failed.channel.checksPassed("o/r", C)).ok).toBe(false);
  });

  it("answers no and never throws when GitHub cannot be asked or the answer is not understood, and asks nothing for a bad commit", async () => {
    const down = (await gh({ fail: true }).channel.checksPassed("o/r", C)) as { ok: false; why: string };
    expect(down.ok).toBe(false);
    expect(down.why).toMatch(/GitHub could not be asked/);
    const odd = ghChannel(async () => "not json", undefined, async () => []);
    expect((await odd.checksPassed("o/r", C)).ok).toBe(false);
    const broken = ghChannel(async () => JSON.stringify({ tree: T, parents: [] }), undefined, async () => { throw new Error("no check runs list"); });
    expect(await broken.checksPassed("o/r", C)).toEqual({ ok: false, why: "GitHub could not be asked: no check runs list" });
    const g = gh({});
    expect(await g.channel.checksPassed("o/r", "main; rm -rf")).toEqual({ ok: false, why: "the commit is not known" });
    expect(g.calls).toEqual([]);
  });

  it("only reads: every gh call is an api read of a commit of the repository", async () => {
    const g = gh({ info: { [C]: { tree: T, parents: [P1, H] }, [H]: { tree: T, parents: [] } }, checks: { [H]: [ok("tests")] } });
    await g.channel.checksPassed("o/r", C);
    for (const c of g.calls) expect(c).toMatch(/^api repos\/o\/r\/commits\/[0-9a-f]{40} --jq /);
  });
});

describe("smokeStep", () => {
  it("is vitest on the smoke files that exist, and nothing without vitest or without files", () => {
    const dir = mkdtempSync(join(tmpdir(), "scf-smoke-"));
    try {
      const step = { name: "test" as const, cmd: "npm", args: ["test"], timeoutMs: 3_600_000 };
      expect(smokeStep(step, dir)).toBeUndefined();
      mkdirSync(join(dir, "tests"), { recursive: true });
      writeFileSync(join(dir, SMOKE_TESTS[0]!), "");
      expect(smokeStep(step, dir)).toBeUndefined(); // no vitest
      mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
      writeFileSync(join(dir, "node_modules", ".bin", "vitest"), "");
      expect(smokeStep(step, dir)).toEqual({ name: "test", cmd: join(dir, "node_modules", ".bin", "vitest"), args: ["run", SMOKE_TESTS[0]!], timeoutMs: 600_000 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the update with no release record", () => {
  const touch = (f: Fx) => `touch "${join(f.root, "ran")}"\n`;
  const ran = (f: Fx) => existsSync(join(f.root, "ran"));
  const publish = (f: Fx) => f.publish({ "test.sh": touch(f), "app.txt": "v2\n" });
  const cfg = (tests?: "full" | "github" | "smoke") => () => ({ enabled: true, repo: "acme/foundry", ...(tests ? { tests } : {}) });
  const green: ChecksVerdict = { ok: true, by: "13 checks on pull request head abc1234" };

  it("github: skips the tests when GitHub's checks passed, builds and installs", async () => {
    const f = fixture();
    const v2 = publish(f);
    const t = updater(f, { config: cfg("github"), channelGh: fakeChannelGh({ checksPassed: async () => green }) });
    await t.u.tick(true);
    expect(t.logs).toContain(`self-update: ${v2.slice(0, 7)} is not tested again: GitHub ran the tests on this code (13 checks on pull request head abc1234)`);
    expect(ran(f)).toBe(false);
    expect(f.state().tested?.commit).toBe(v2);
    expect(t.drained).toBe(1);
  });

  it("github: without green checks it runs the short check, says why, and does not run the whole suite", async () => {
    const f = fixture();
    publish(f);
    const t = updater(f, { config: cfg("github"), channelGh: fakeChannelGh({ checksPassed: async () => ({ ok: false, why: "GitHub has no checks for this code" }) }) });
    await t.u.tick(true);
    const line = t.logs.find((l) => l.includes("runs a short check instead of the full tests")) ?? "";
    expect(line).toMatch(/; GitHub has no checks for this code; the build is the only check$/);
    expect(ran(f)).toBe(false);
    expect(t.drained).toBe(1);
  });

  it("github: a GitHub that cannot be asked falls back to the short check, never to no check", async () => {
    const f = fixture();
    publish(f);
    const t = updater(f, { config: cfg("github"), channelGh: fakeChannelGh({ checksPassed: async () => ({ ok: false, why: "GitHub could not be asked: offline" }) }) });
    await t.u.tick(true);
    expect(t.logs.some((l) => l.includes("GitHub could not be asked: offline"))).toBe(true);
    expect(ran(f)).toBe(false);
  });

  it("smoke: never asks GitHub", async () => {
    const f = fixture();
    publish(f);
    const asked = vi.fn(async () => green);
    const t = updater(f, { config: cfg("smoke"), channelGh: fakeChannelGh({ checksPassed: asked }) });
    await t.u.tick(true);
    expect(asked).not.toHaveBeenCalled();
    expect(t.logs.some((l) => l.includes("self_update.tests is smoke"))).toBe(true);
    expect(ran(f)).toBe(false);
  });

  it("full (and a setting that is not there): runs the whole suite as before and never asks GitHub", async () => {
    for (const mode of ["full", undefined] as const) {
      const f = fixture();
      publish(f);
      const asked = vi.fn(async () => green);
      const t = updater(f, { config: cfg(mode), channelGh: fakeChannelGh({ checksPassed: asked }) });
      await t.u.tick(true);
      expect(asked).not.toHaveBeenCalled();
      expect(ran(f)).toBe(true);
      expect(t.logs.some((l) => l.includes("runs its tests"))).toBe(true);
      removeFixtures();
    }
  });

  it("a short check that fails fails the try: the commit is not installed", async () => {
    const f = fixture();
    // the commit has a vitest that fails and one smoke test file
    mkdirSync(join(f.seed, "node_modules", ".bin"), { recursive: true });
    mkdirSync(join(f.seed, "tests"), { recursive: true });
    writeFileSync(join(f.seed, "node_modules", ".bin", "vitest"), '#!/bin/sh\necho "smoke failed"\nexit 1\n');
    chmodSync(join(f.seed, "node_modules", ".bin", "vitest"), 0o755);
    writeFileSync(join(f.seed, SMOKE_TESTS[0]!), "");
    writeFileSync(join(f.seed, ".gitignore"), "dist/\nbreak-*\n.break-here\n");
    f.publish({ "app.txt": "v2\n" });
    const t = updater(f, { config: cfg("smoke"), steps: STEPS, channelGh: fakeChannelGh() });
    await t.u.tick(true);
    expect(t.logs.some((l) => l.includes("failed at test"))).toBe(true);
    expect(t.drained).toBe(0);
    expect(f.state().tested?.commit).not.toBeDefined();
  });
});
