// GitHub Enterprise Server (#1729): a run on an Enterprise host is refused before any step, also on resume and inside a sub-flow.
// test-budget: one fixture (fake remote, users, one stored record) per file; each case runs a flow of one shell step.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TOKEN_UNREADABLE, addRepo, reposPath } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { ENTERPRISE_RUNS_LATER } from "../src/engine/repo-access.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

const HOST = "ghe.example.com";
const PAT = `ghp_${"EXAMPLE".repeat(6)}`;

let gh: ReturnType<typeof fakeGithub>;
let kc: FakeKeychain;
let ann: { id: string };
let savedHome: string | undefined;

const marker = () => join(gh.tmp, "marker");
const config = (listed: boolean) => ConfigSchema.parse({ protected_branches: [], ...(listed ? { github_enterprise: [{ host: HOST }] } : {}) });
const flowText = (extra = "") => `name: t\nworkspace: empty\nvars: { github_repo: owner/repo, github_host: github.com }\nsteps:\n  - { id: a, type: shell, run: "touch ${marker()}" }\n${extra}`;
const go = (vars: Record<string, string>, listed = true, flow = flowText()) =>
  runFlow(parseFlow(flow), { task: "idea", repo: gh.tmp, runsDir: join(gh.tmp, "runs"), claudeBin, config: config(listed), owner: ann.id, vars });

beforeAll(async () => {
  savedHome = process.env.FACTORY_HOME;
  gh = fakeGithub();
  process.env.FACTORY_HOME = join(gh.tmp, "home");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  kc = fakeKeychain();
  await createUser({ name: "Admin", email: "admin@example.com", password: TEST_PASSWORD, role: "admin" });
  ann = await createUser({ name: "Ann", email: "ann@example.com", password: TEST_PASSWORD, role: "user" });
  // one Enterprise record of acme/app for Ann, shared by the cases that need it
  addRepo(ann.id, { url: `https://${HOST}/acme/app`, method: "github-token", token: PAT }, { ownerOk: () => true, enterpriseHosts: [HOST] });
});
afterEach(() => {
  rmSync(marker(), { force: true }); // the marker is per case: each case starts without it
});
afterAll(() => {
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  kc.remove();
  gh.restore();
});

describe("runs on an Enterprise host", () => {
  it("github_host set to the host is refused before any step", async () => {
    const s = await go({ github_host: HOST });
    expect(s.status).toBe("failed");
    expect(s.reason).toBe(ENTERPRISE_RUNS_LATER);
    expect(s.history).toEqual([]);
    expect(existsSync(marker())).toBe(false);
  });

  it("a name the owner has only on an Enterprise host is refused, with the host listed and after it is removed", async () => {
    for (const listed of [true, false]) {
      const s = await go({ github_repo: "acme/app" }, listed);
      expect(s.status, String(listed)).toBe("failed");
      expect(s.reason).toBe(ENTERPRISE_RUNS_LATER);
      expect(s.history).toEqual([]);
      expect(existsSync(marker())).toBe(false);
    }
  });

  it("an approve of a waiting run stays refused when its host is an Enterprise host, whatever the list says", async () => {
    const gate = `name: t\nworkspace: empty\nvars: { github_repo: owner/repo, github_host: github.com }\nsteps:\n  - { id: gate, type: approval, message: ok }\n  - { id: a, type: shell, run: "touch ${marker()}" }\n`;
    const first = await go({}, true, gate);
    expect(first.status).toBe("waiting");
    const file = join(gh.tmp, "runs", first.runId, "run.json");
    const j = JSON.parse(readFileSync(file, "utf8"));
    j.vars.github_host = HOST;
    writeFileSync(file, JSON.stringify(j));
    const again = await resumeRun({ runsDir: join(gh.tmp, "runs"), runId: first.runId, claudeBin, config: config(false), decision: { approved: true, by: "x" } });
    expect(again.status).toBe("failed");
    expect(again.reason).toBe(ENTERPRISE_RUNS_LATER);
    expect(existsSync(marker())).toBe(false);
  });

  it("an unreadable repository store refuses a run at start and on approve, with no host listed", async () => {
    const gate = `name: t\nworkspace: empty\nvars: { github_repo: owner/repo, github_host: github.com }\nsteps:\n  - { id: gate, type: approval, message: ok }\n  - { id: a, type: shell, run: "touch ${marker()}" }\n`;
    const waiting = await go({ github_repo: "acme/other" }, false, gate);
    expect(waiting.status).toBe("waiting");
    const good = readFileSync(reposPath(), "utf8");
    writeFileSync(reposPath(), "{ not json");
    try {
      const started = await go({ github_repo: "acme/other" }, false);
      expect(started.status).toBe("failed");
      expect(started.reason).toBe(TOKEN_UNREADABLE);
      expect(started.history).toEqual([]);
      const again = await resumeRun({ runsDir: join(gh.tmp, "runs"), runId: waiting.runId, claudeBin, config: config(false), decision: { approved: true, by: "x" } });
      expect(again.status).toBe("failed");
      expect(again.reason).toBe(TOKEN_UNREADABLE);
      expect(existsSync(marker())).toBe(false);
    } finally {
      writeFileSync(reposPath(), good);
    }
  });

  it("a sub-flow cannot introduce an Enterprise host", async () => {
    const child = join(gh.tmp, "child.yaml");
    writeFileSync(child, `name: child\nworkspace: empty\nvars: { github_host: github.com }\nsteps:\n  - { id: inner, type: shell, run: "touch ${marker()}" }\n`);
    const parent = `name: parent\nworkspace: empty\nsteps:\n  - { id: call, type: flow, flow: ${child}, vars: { github_host: ${HOST} } }\n`;
    const s = await go({}, true, parent);
    expect(s.status).toBe("failed");
    expect(JSON.stringify(s.history)).toContain("GitHub Enterprise Server host");
    expect(existsSync(marker())).toBe(false);
  });

  it("github.com runs as before", async () => {
    const s = await go({ github_host: "github.com" });
    expect(s.status).toBe("succeeded");
    expect(existsSync(marker())).toBe(true);
  });
});
