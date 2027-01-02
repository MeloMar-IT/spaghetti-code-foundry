// The sub-flow host check before any step runs (#2008): real flow files in a temporary repository, no run and no server.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import { subFlowHostRefused } from "../src/engine/sub-flow-host.js";
import { PLATFORM_HOST_MISMATCH } from "../src/engine/repo-access.js";

const HOST = "gitlab.example.com";
const config = ConfigSchema.parse({
  protected_branches: [],
  code_platform: { repositories: { "acme/app": "gitlab" } },
  code_platform_hosts: [{ platform: "gitlab", host: HOST }],
});

let repo: string;
beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "subflow-host-"));
  const dir = join(repo, ".claude-factory", "flows");
  mkdirSync(dir, { recursive: true });
  const flow = (name: string, vars: string, steps: string) => writeFileSync(join(dir, `${name}.yaml`), `name: ${name}\nworkspace: empty\nvars: ${vars}\nsteps:\n${steps}`);
  const shell = `  - {id: s, type: shell, run: "true"}\n`;
  // a child whose own default names another host
  flow("child-default", `{github_host: other.example.com}`, shell);
  // a middle flow whose grandchild names another host
  flow("middle", `{}`, `  - {id: g, type: flow, flow: child-default}\n`);
  // a flow that loops back to itself
  flow("loop", `{}`, `  - {id: l, type: flow, flow: loop}\n`);
  flow("plain-child", `{}`, shell);
  // a flow that calls itself, with a default that names another host
  flow("selfish", `{github_host: other.example.com}`, `  - {id: s, type: flow, flow: selfish}\n`);
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

/** A parent flow whose one sub-flow step names `child` with `stepVars`. */
const parent = (child: string, stepVars: string) => parseFlow(`name: parent\nworkspace: empty\nsteps:\n  - {id: p, type: flow, flow: ${child}, vars: ${stepVars}}\n`);
const hosted = { github_repo: "acme/app" };

describe("subFlowHostRefused", () => {
  it("accepts a template that fills in the configured host, and refuses one that fills in another", () => {
    expect(subFlowHostRefused(parent("plain-child", "{github_host: \"{{vars.github_host}}\"}"), { ...hosted, github_host: HOST }, config, repo)).toBeUndefined();
    expect(subFlowHostRefused(parent("plain-child", "{github_host: \"{{vars.github_host}}\"}"), { ...hosted, github_host: "other.example.com" }, config, repo)).toBe(PLATFORM_HOST_MISMATCH);
  });

  it("leaves a value that a step decides to the execution check", () => {
    expect(subFlowHostRefused(parent("plain-child", "{github_host: \"{{steps.x.out}}\"}"), hosted, config, repo)).toBeUndefined();
  });

  it("refuses a name in the sub-flow's own default variables", () => {
    expect(subFlowHostRefused(parent("child-default", "{}"), hosted, config, repo)).toBe(PLATFORM_HOST_MISMATCH);
  });

  it("refuses a mismatch in a grandchild flow", () => {
    expect(subFlowHostRefused(parent("middle", "{}"), hosted, config, repo)).toBe(PLATFORM_HOST_MISMATCH);
  });

  it("refuses a literal mismatch although an unrelated value of the same step is not known before the run (#2008, F5)", () => {
    const p = parseFlow(`name: parent\nworkspace: empty\nsteps:\n  - {id: p, type: flow, flow: plain-child, vars: {github_host: other.example.com, directory: "{{workdir}}"}}\n`);
    expect(subFlowHostRefused(p, hosted, config, repo)).toBe(PLATFORM_HOST_MISMATCH);
  });

  it("refuses a child's own mismatch when the parent has the child's name, and a self-call with a mismatched default (#2008, F6)", () => {
    const sameName = parseFlow(`name: plain-child\nworkspace: empty\nsteps:\n  - {id: p, type: flow, flow: child-default}\n`);
    expect(subFlowHostRefused(sameName, hosted, config, repo)).toBe(PLATFORM_HOST_MISMATCH);
    expect(subFlowHostRefused(parent("selfish", "{}"), hosted, config, repo)).toBe(PLATFORM_HOST_MISMATCH);
  });

  it("stops at a cycle and at a missing flow, and gives no refusal for a GitHub repository", () => {
    expect(subFlowHostRefused(parent("loop", "{}"), hosted, config, repo)).toBeUndefined();
    expect(subFlowHostRefused(parent("no-such-flow", "{}"), hosted, config, repo)).toBeUndefined();
    expect(subFlowHostRefused(parent("child-default", "{}"), { github_repo: "acme/other" }, config, repo)).toBeUndefined();
  });
});
