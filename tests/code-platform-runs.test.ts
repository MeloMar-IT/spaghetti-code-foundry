// A repository whose code platform no plugin supplies (#1875): a run fails before any step, also on resume.
// test-budget: one fake remote and one user per file; each case runs a flow of one or two steps.
import { existsSync, mkdirSync, rmSync } from "node:fs";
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
  await createUser({ name: "Admin", email: "admin@example.com", password: TEST_PASSWORD, role: "admin" });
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
