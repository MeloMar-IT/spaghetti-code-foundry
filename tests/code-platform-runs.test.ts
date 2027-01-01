// A repository whose code platform no plugin supplies (#1875): a run fails before any step, also on resume.
// test-budget: one fake remote and one user per file; each case runs a flow of one or two steps.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addRepo, reposPath } from "../src/auth/repos.js";
import { PLATFORM_CA_UNUSABLE } from "../src/auth/repos.js";
import { PLATFORM_CA_IN_IMAGE, PLATFORM_HOST_MISMATCH, PLATFORM_HOST_NO_CONTAINER, PLATFORM_HOST_NO_SIGNING } from "../src/engine/repo-access.js";
import { selfSignedCert } from "./helpers/self-signed-cert.js";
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
        step("comment", `echo hi | ${STORY} pr-comment 1`) +
        step("edit", `echo new | ${STORY} pr-edit 1 --title T2`),
    );
    expect(s.history.map((h) => [h.id, h.ok])).toEqual([["open", true], ["checks", true], ["reviews", true], ["comment", true], ["edit", true]]);
    expect(s.history[1]?.output).toContain("build\tpass");
    expect(s.history[3]?.output.trim().split("\n").pop()).toBe("n1");
    expect(s.status).toBe("succeeded");
    expect(fake.calls).toEqual(["openChange acme/app feat/x", "checks acme/app feat/x", "reviews acme/app 1", "comment acme/app 1", "updateChange acme/app 1"]);
    expect(fake.changes.get(1)?.comments).toEqual([{ id: "n1", body: "hi\n" }]);
    expect(fake.changes.get(1)).toMatchObject({ title: "T2", body: "new\n" });
    expect(readFileSync(join(gh.tmp, "gh.log"), "utf8")).toBe("");
  });

  it("ends the checks wait before the step's time limit with a clear answer, and calls no gh (#1891)", async () => {
    const fake = supplyFake();
    fake.setChecks("acme/app", "feat/x", [{ name: "build", state: "pending" }]);
    const started = performance.now();
    const s = await asAdmin(`${header}  - { id: checks, type: shell, repo_access: true, timeout_sec: 61, run: ${JSON.stringify(`${STORY} pr-checks feat/x`)} }\n`);
    expect(s.status).toBe("failed");
    expect(s.history[0]?.output).toContain("the checks did not finish within the time limit of the step");
    expect(s.history[0]?.output).toContain("build\tpending");
    expect(performance.now() - started).toBeLessThan(30_000);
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

describe("sign-in on a code platform host (#2007)", () => {
  const PLATFORM_TOKEN = "fake-platform-token-1";
  const repoStep = (run: string) => `${header}  - { id: a, type: shell, repo_access: true, run: ${JSON.stringify(run)} }\n`;
  let caDir: string;
  let ca: string;
  const hostedConfig = (extra: object = {}, caFile: string = ca) =>
    ConfigSchema.parse({
      protected_branches: [],
      code_platform: { repositories: { "acme/app": "fake" } },
      code_platform_hosts: [{ platform: "fake", host: "gitlab.example.com", ca_file: caFile }],
      ...extra,
    });
  const hostedRun = (flow: string, o: { config?: ReturnType<typeof hostedConfig>; owner?: string; vars?: Record<string, string> } = {}) =>
    runFlow(parseFlow(flow), { task: "idea", repo: gh.tmp, runsDir: runsDir(), claudeBin, config: o.config ?? hostedConfig(), owner: o.owner ?? ann.id, vars: { github_repo: "acme/app", ...o.vars } });
  const supply = () => {
    const read = readCodePlatform(fakeCodePlatform().platform);
    if ("problem" in read) throw new Error(read.problem);
    expect(supplyCodePlatform({ owner: "test", plugin: "p1", platform: read.platform, report: () => undefined })).toBe("ok");
  };
  const connect = () => addRepo(ann.id, { url: "https://gitlab.example.com/acme/app", method: "https-token", username: "ann", token: PLATFORM_TOKEN });
  const ghLog = () => readFileSync(join(gh.tmp, "gh.log"), "utf8");

  beforeAll(() => {
    caDir = mkdtempSync(join(tmpdir(), "runs-ca-"));
    ca = join(caDir, "ca.pem");
    writeFileSync(ca, selfSignedCert().cert);
  });
  afterAll(() => rmSync(caDir, { recursive: true, force: true }));
  beforeEach(() => supply());
  afterEach(() => rmSync(reposPath(), { force: true }));

  it("fails a run with a github_host of another host before any step, and runs with the host itself", async () => {
    const bad = await hostedRun(plain(), { vars: { github_host: "other.example.com" } });
    expect(bad.status).toBe("failed");
    expect(bad.reason).toBe(PLATFORM_HOST_MISMATCH);
    expect(bad.history).toEqual([]);
    expect(existsSync(marker())).toBe(false);
    const ok = await hostedRun(plain(), { vars: { github_host: "gitlab.example.com" } });
    expect(ok.status).toBe("succeeded");
    expect(existsSync(marker())).toBe(true);
  });

  it("refuses a resume after the configured host changed, before the step after the gate (#2008)", async () => {
    const first = await hostedRun(gated(), { vars: { github_host: "gitlab.example.com" } });
    expect(first.status).toBe("waiting");
    expect(first.history).toEqual([]);
    const moved = hostedConfig({ code_platform_hosts: [{ platform: "fake", host: "gitlab2.example.com", ca_file: ca }] });
    const again = await resumeRun({ runsDir: runsDir(), runId: first.runId, claudeBin, config: moved, decision: { approved: true, by: "x" } });
    expect(again.status).toBe("failed");
    expect(again.reason).toBe(PLATFORM_HOST_MISMATCH);
    expect(again.history).toEqual([]);
    expect(existsSync(marker())).toBe(false);
  });

  it("refuses a sub-flow whose variables name another host, and never runs its step (#2008)", async () => {
    const dir = join(gh.tmp, ".claude-factory", "flows");
    mkdirSync(dir, { recursive: true });
    const sub = `name: child\nworkspace: empty\nsteps:\n  - { id: c, type: shell, run: "touch ${marker()}" }\n`;
    writeFileSync(join(dir, "child.yaml"), sub);
    try {
      // a shell step runs before the sub-flow step: it must not run, because the refusal comes before any step
      const parent = `${header}  - { id: before, type: shell, run: "touch ${marker()}" }\n  - { id: p, type: flow, flow: child, vars: { github_host: other.example.com } }\n`;
      const s = await hostedRun(parent);
      expect(s.status).toBe("failed");
      expect(s.reason).toBe(PLATFORM_HOST_MISMATCH);
      expect(s.history).toEqual([]);
      expect(existsSync(marker())).toBe(false);
    } finally {
      rmSync(join(dir, "child.yaml"), { force: true });
    }
  });

  it("refuses a sub-flow with another host before any step, also with an unrelated value the run cannot know yet (#2008)", async () => {
    const dir = join(gh.tmp, ".claude-factory", "flows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "child.yaml"), `name: child\nworkspace: empty\nsteps:\n  - { id: c, type: shell, run: "touch ${marker()}" }\n`);
    try {
      const parent = `${header}  - { id: before, type: shell, run: "touch ${marker()}" }\n  - { id: p, type: flow, flow: child, vars: { github_host: other.example.com, directory: "{{workdir}}" } }\n`;
      const s = await hostedRun(parent);
      expect(s.status).toBe("failed");
      expect(s.reason).toBe(PLATFORM_HOST_MISMATCH);
      expect(s.history).toEqual([]);
      expect(existsSync(marker())).toBe(false);
    } finally {
      rmSync(join(dir, "child.yaml"), { force: true });
    }
  });

  it("refuses a resumed run whose sub-flow names another host, before any step (#2008)", async () => {
    const dir = join(gh.tmp, ".claude-factory", "flows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "child.yaml"), `name: child\nworkspace: empty\nsteps:\n  - { id: c, type: shell, run: "touch ${marker()}" }\n`);
    try {
      // the sub-flow names the host of the start; the host changes while the run waits, so the resume refuses it
      const waiting = await hostedRun(`${header}  - { id: gate, type: approval, message: ok }\n  - { id: p, type: flow, flow: child, vars: { github_host: gitlab.example.com } }\n`);
      expect(waiting.status).toBe("waiting");
      const moved = hostedConfig({ code_platform_hosts: [{ platform: "fake", host: "gitlab2.example.com", ca_file: ca }] });
      const resumed = await resumeRun({ runsDir: runsDir(), runId: waiting.runId, claudeBin, config: moved, decision: { approved: true, by: "x" } });
      expect(resumed.status).toBe("failed");
      expect(resumed.reason).toBe(PLATFORM_HOST_MISMATCH);
      expect(resumed.history).toEqual([]);
      expect(existsSync(marker())).toBe(false);
    } finally {
      rmSync(join(dir, "child.yaml"), { force: true });
    }
  });

  it("runs and resumes a sub-flow whose template fills in the configured host (#2008)", async () => {
    const dir = join(gh.tmp, ".claude-factory", "flows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "child.yaml"), `name: child\nworkspace: empty\nsteps:\n  - { id: c, type: shell, run: "touch ${marker()}" }\n`);
    try {
      const sub = `  - { id: p, type: flow, flow: child, vars: { github_host: "{{vars.github_host}}" } }\n`;
      const started = await hostedRun(`${header}${sub}`, { vars: { github_host: "gitlab.example.com" } });
      expect(started.status).toBe("succeeded");
      expect(existsSync(marker())).toBe(true);
      rmSync(marker(), { force: true });
      const waiting = await hostedRun(`${header}  - { id: gate, type: approval, message: ok }\n${sub}`, { vars: { github_host: "gitlab.example.com" } });
      expect(waiting.status).toBe("waiting");
      const resumed = await resumeRun({ runsDir: runsDir(), runId: waiting.runId, claudeBin, config: hostedConfig(), decision: { approved: true, by: "x" } });
      expect(resumed.status).toBe("succeeded");
      expect(existsSync(marker())).toBe(true);
    } finally {
      rmSync(join(dir, "child.yaml"), { force: true });
    }
  });

  it("gives a step the git-only token: no GH_TOKEN, a helper for the host, the token and the CA path hidden", async () => {
    // the github.com namesake: an https-token record with a fake token, which must never be used
    addRepo(ann.id, { url: "https://github.com/acme/app", method: "https-token", username: "ann", token: "fake-namesake-token-1" });
    connect();
    const s = await hostedRun(repoStep("env"));
    expect(s.status).toBe("succeeded");
    const out = s.history[0]?.output ?? "";
    expect(out).not.toMatch(/^GH_TOKEN=/m);
    expect(out).not.toMatch(/^GITHUB_TOKEN=/m);
    expect(out).toContain("credential.https://gitlab.example.com.helper");
    expect(out).not.toContain(PLATFORM_TOKEN);
    expect(out).not.toContain(ca);
    expect(ghLog()).toBe("");
  });

  it("refuses a step for a missing or invalid CA file with a fixed text, and never starts its command", async () => {
    connect();
    const bad = join(caDir, "bad.pem");
    writeFileSync(bad, "not a certificate");
    for (const path of [join(caDir, "missing.pem"), bad]) {
      const s = await hostedRun(repoStep(`touch ${marker()}`), { config: hostedConfig({}, path) });
      expect(s.status).toBe("failed");
      expect(s.history[0]?.output).toBe(PLATFORM_CA_UNUSABLE);
      expect(JSON.stringify(s.history)).not.toContain(path);
      expect(JSON.stringify(s.history)).not.toContain(PLATFORM_TOKEN);
      expect(existsSync(marker())).toBe(false);
    }
  });

  it("refuses a step of a run with no owner, with a bot token configured, and asks GitHub for nothing", async () => {
    process.env.SCF_TEST_BOT_TOKEN = "fake-bot-token-1";
    try {
      const s = await hostedRun(repoStep(`touch ${marker()}`), { owner: "", config: hostedConfig({ bot: { gh_token_env: "SCF_TEST_BOT_TOKEN" } }) });
      expect(s.status).toBe("failed");
      expect(existsSync(marker())).toBe(false);
      expect(ghLog()).toBe("");
    } finally {
      delete process.env.SCF_TEST_BOT_TOKEN;
    }
  });

  it("runs a step on the host with a configured Docker image and a CA file (the image is used only by a sandboxed step)", async () => {
    connect();
    const s = await hostedRun(repoStep(`touch ${marker()}`), { config: hostedConfig({ sandbox: { docker_image: "example.invalid/image:1" } }) });
    expect(s.history[0]?.output).not.toBe(PLATFORM_CA_IN_IMAGE);
    expect(s.status).toBe("succeeded");
    expect(existsSync(marker())).toBe(true);
  });

  it("gives a step without a sign-in no machine credential on a code platform host", async () => {
    process.env.SCF_TEST_BOT_TOKEN = "fake-bot-token-1";
    try {
      const s = await hostedRun(`${header}  - { id: a, type: shell, run: "env" }\n`, { config: hostedConfig({ bot: { gh_token_env: "SCF_TEST_BOT_TOKEN" } }) });
      expect(s.status).toBe("succeeded");
      const out = s.history[0]?.output ?? "";
      expect(out).not.toContain("fake-bot-token-1");
      expect(out).not.toMatch(/^GH_TOKEN=/m);
    } finally {
      delete process.env.SCF_TEST_BOT_TOKEN;
    }
  });

  it("refuses a step that signs on a code platform host before any key is looked up", async () => {
    const s = await hostedRun(`${header}  - { id: a, type: shell, sign: true, run: ${JSON.stringify(`touch ${marker()}`)} }\n`);
    expect(s.status).toBe("failed");
    expect(s.history[0]?.output).toBe(PLATFORM_HOST_NO_SIGNING);
    expect(existsSync(marker())).toBe(false);
  });

  it("fails a run with run containers on at its start, and asks GitHub for nothing", async () => {
    connect();
    const s = await hostedRun(plain(), { config: hostedConfig({ containers: { runs: "on", image: "example.invalid/run:1" } }) });
    expect(s.status).toBe("failed");
    expect(s.reason).toBe(PLATFORM_HOST_NO_CONTAINER);
    expect(existsSync(marker())).toBe(false);
    expect(ghLog()).toBe("");
  });
});
