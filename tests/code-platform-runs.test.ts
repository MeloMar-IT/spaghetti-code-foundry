// A repository whose code platform no plugin supplies (#1875): a run fails before any step, also on resume.
// test-budget: one fake remote and one user per file; each case runs a flow of one or two steps.
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { disposeCodePlatforms, readCodePlatform, supplyCodePlatform } from "../src/code-platforms/contract.js";
import { missingPlatformText } from "../src/code-platforms/project.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import { fakeCodePlatform } from "./fixtures/fake-code-platform.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

let gh: ReturnType<typeof fakeGithub>;
let kc: FakeKeychain;
let ann: { id: string };
let admin: { id: string };
let savedHome: string | undefined;

const marker = () => join(gh.tmp, "marker");
const config = (platform?: string) => ConfigSchema.parse({ protected_branches: [], ...(platform ? { code_platform: { repositories: { "acme/app": platform } } } : {}) });
const runsDir = () => join(gh.tmp, "runs");
const header = "name: t\nworkspace: empty\nvars: { github_repo: acme/app }\nsteps:\n";
const plain = () => `${header}  - { id: a, type: shell, run: "touch ${marker()}" }\n`;
const gated = () => `${header}  - { id: gate, type: approval, message: ok }\n  - { id: a, type: shell, run: "touch ${marker()}" }\n`;
const go = (platform: string | undefined, flow = plain()) => runFlow(parseFlow(flow), { task: "idea", repo: gh.tmp, runsDir: runsDir(), claudeBin, config: config(platform), owner: ann.id, vars: { github_repo: "acme/app" } });

beforeAll(async () => {
  savedHome = process.env.FACTORY_HOME;
  gh = fakeGithub();
  process.env.FACTORY_HOME = join(gh.tmp, "home");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  kc = fakeKeychain();
  admin = await createUser({ name: "Admin", email: "admin@example.com", password: TEST_PASSWORD, role: "admin" });
  ann = await createUser({ name: "Ann", email: "ann@example.com", password: TEST_PASSWORD, role: "user" });
});
afterEach(() => {
  rmSync(marker(), { force: true });
  disposeCodePlatforms("test");
});
afterAll(() => {
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  kc.remove();
  gh.restore();
});

describe("runs on a repository with a code platform", () => {
  it("fails a new run before any step when no plugin supplies the platform", async () => {
    const s = await go("nowhere");
    expect(s.status).toBe("failed");
    expect(s.reason).toBe(missingPlatformText("nowhere"));
    expect(s.history).toEqual([]);
    expect(existsSync(marker())).toBe(false);
  });

  it("fails a resumed run before the next step when the platform went missing", async () => {
    const first = await go(undefined, gated());
    expect(first.status).toBe("waiting");
    const again = await resumeRun({ runsDir: runsDir(), runId: first.runId, claudeBin, config: config("nowhere"), decision: { approved: true, by: "x" } });
    expect(again.status).toBe("failed");
    expect(again.reason).toBe(missingPlatformText("nowhere"));
    expect(existsSync(marker())).toBe(false);
  });

  it("runs as before with the default, with github, and with a supplied platform", async () => {
    const read = readCodePlatform(fakeCodePlatform().platform);
    if ("problem" in read) throw new Error(read.problem);
    expect(supplyCodePlatform({ owner: "test", plugin: "p1", platform: read.platform, report: () => undefined })).toBe("ok");
    for (const platform of [undefined, "github", "fake"]) {
      const s = await go(platform);
      expect(s.status, String(platform)).toBe("succeeded");
      expect(existsSync(marker()), String(platform)).toBe(true);
      rmSync(marker(), { force: true });
    }
  });
});

describe("story pr-open and pr-merge in shell steps on a plugin platform (#1876)", () => {
  const STORY = 'node "$FACTORY_TOOLS/story"';
  const step = (id: string, run: string, access = true) => `  - { id: ${id}, type: shell, ${access ? "repo_access: true, " : ""}run: ${JSON.stringify(run)} }\n`;
  const supplyFake = () => {
    const fake = fakeCodePlatform();
    const read = readCodePlatform(fake.platform);
    if ("problem" in read) throw new Error(read.problem);
    expect(supplyCodePlatform({ owner: "test", plugin: "p1", platform: read.platform, report: () => undefined })).toBe("ok");
    return fake;
  };
  const repoEvents = (runDir: string) =>
    readFileSync(join(runDir, "evidence.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.type === "repo.operation");
  const asAdmin = (flow: string) => runFlow(parseFlow(flow), { task: "idea", repo: gh.tmp, runsDir: runsDir(), claudeBin, config: config("fake"), owner: admin.id, vars: { github_repo: "acme/app" } });

  it("opens and merges the pull request through the server, with no gh call", async () => {
    const fake = supplyFake();
    const s = await asAdmin(header + step("init", "git init -q", false) + step("open", `${STORY} pr-open --head feat/x --base main --title T < /dev/null`) + step("merge", `${STORY} pr-merge feat/x`));
    expect(s.history.map((h) => [h.id, h.ok, h.output.trim().split("\n").pop()])).toEqual([
      ["init", true, ""],
      ["open", true, "https://code.example/acme/app/changes/1"],
      ["merge", true, expect.stringMatching(/^merged pull request 1 as [0-9a-f]{40}$/)],
    ]);
    expect(s.status).toBe("succeeded");
    expect(fake.calls).toEqual(["openChange acme/app feat/x", "mergeChange acme/app 1"]);
    expect([...fake.changes.values()].map((c) => c.state)).toEqual(["merged"]);
    expect(readFileSync(join(gh.tmp, "gh.log"), "utf8")).toBe("");
    expect(repoEvents(s.runDir).map((e) => [e.operation, e.outcome, e.credential])).toEqual([["pull-request", "done", "machine"], ["merge", "done", "machine"]]);
  });

  it("reads the checks and the reviews and posts a comment through the server, with no gh call (#1968)", async () => {
    const fake = supplyFake();
    fake.setChecks("acme/app", "feat/x", [{ name: "build", state: "success" }]);
    const s = await asAdmin(
      header +
        step("open", `${STORY} pr-open --head feat/x --base main --title T < /dev/null`) +
        step("checks", `${STORY} pr-checks feat/x`) +
        step("reviews", `${STORY} pr-reviews 1`) +
        step("comment", `echo hi | ${STORY} pr-comment 1`),
    );
    expect(s.history.map((h) => [h.id, h.ok])).toEqual([["open", true], ["checks", true], ["reviews", true], ["comment", true]]);
    expect(s.history[1]?.output).toContain("build\tpass");
    expect(s.history[3]?.output.trim().split("\n").pop()).toBe("n1");
    expect(s.status).toBe("succeeded");
    expect(fake.calls).toEqual(["openChange acme/app feat/x", "checks acme/app feat/x", "reviews acme/app 1", "comment acme/app 1"]);
    expect(fake.changes.get(1)?.comments).toEqual([{ id: "n1", body: "hi\n" }]);
    expect(readFileSync(join(gh.tmp, "gh.log"), "utf8")).toBe("");
  });

  it("refuses a step with repo_access on a platform no plugin supplies, with no gh call", async () => {
    const s = await go("nowhere", header + step("open", `${STORY} pr-open --head feat/x --base main --title T < /dev/null`));
    expect(s.status).toBe("failed");
    expect(readFileSync(join(gh.tmp, "gh.log"), "utf8")).toBe("");
  });

  it("refuses story pr-find on the platform, with no gh call", async () => {
    supplyFake();
    const s = await asAdmin(header + step("find", `${STORY} pr-find feat/x`, false));
    expect(s.status).toBe("failed");
    expect(s.history[0]?.output).toContain("story pr-find is not available on code platform fake yet");
    expect(readFileSync(join(gh.tmp, "gh.log"), "utf8")).toBe("");
  });
});
