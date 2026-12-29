import { join, resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// The wiring of the "already fixed" check in issue-gitflow (#1974): the decisions are tested one step at a time in tests/already-fixed.test.ts.
// Three runs here: confirmed and closed, not confirmed and asked, and a story of a person that is never reviewed or closed.
const REPO = "acme/app";
const MARK = "<!-- claude-factory run=r0 reliability-followup-story -->";
const PLAN = "It is already done.\nALREADY_FIXED: feature.txt:1 — the file exists\nPLAN_STATUS: NOT_CODE";
const FAKES = ["FAKE_ISSUE_PLAN", "FAKE_CODEX_FIXED_VERDICT", "FAKE_GH_ISSUE_MINE", "FAKE_GH_LOGIN", "FAKE_GH_ISSUE_BODIES"];

describe("issue-gitflow: a NOT_CODE plan that says the point is already fixed", { timeout: 120_000 }, () => {
  // One fake GitHub repository for the file (building it is the expensive part); each case starts from an empty gh log and clean env.
  let gh: ReturnType<typeof fakeGithub>;
  const config = ConfigSchema.parse({ protected_branches: ["main"], concurrency: 1 });
  beforeAll(() => {
    process.env.FACTORY_CODEX_BIN = resolve("tests/fixtures/fake-codex.mjs");
    gh = fakeGithub();
  });
  beforeEach(() => {
    writeFileSync(join(gh.tmp, "gh.log"), "");
    for (const k of FAKES) delete process.env[k];
    process.env.FAKE_ISSUE_PLAN = PLAN;
    process.env.FAKE_GH_LOGIN = "foundry-app[bot]";
    process.env.FAKE_GH_ISSUE_BODIES = JSON.stringify({ 5: `Check that feature.txt exists.\n\n${MARK}` });
  });
  afterAll(() => {
    for (const k of FAKES) delete process.env[k];
    gh.restore();
  });

  const run = () =>
    runFlow(loadFlow("issue-gitflow", gh.tmp).flow, {
      task: "", repo: gh.tmp, runsDir: join(gh.tmp, "runs"), claudeBin, config,
      vars: { github_repo: REPO, issue: "5", test_cmd: "true", docs_required: "", union_merge_files: "" },
    });
  const ids = (s: Awaited<ReturnType<typeof run>>) => s.history.map((h) => h.id);

  it("closes a Foundry story when the reviewer confirms", async () => {
    process.env.FAKE_CODEX_FIXED_VERDICT = "PROOF: feature.txt:1 — it exists\\nFIXED_VERDICT: CONFIRMED";
    const s = await run();
    expect(s.status, s.reason).toBe("succeeded");
    expect(ids(s).at(-1)).toBe("already_fixed_close");
    expect(ids(s)).not.toContain("send_back");
    expect(gh.ghLog()).toMatch(/issue close 5 .*--reason completed/);
    const proof = gh.comments().find((c) => c.body.includes("already-fixed -->"))!;
    expect(proof.body).toContain("feature.txt:1 — the file exists");
    expect(proof.body).toContain("PROOF: feature.txt:1 — it exists");
    expect(proof.body).toContain("Reopen the issue");
  });

  it("asks as before when the reviewer does not confirm, with one line that it was not closed", async () => {
    const s = await run();
    expect(ids(s)).toContain("already_fixed_review");
    expect(s.status).toBe("stopped");
    expect(ids(s).at(-1)).toBe("send_back");
    expect(gh.ghLog()).not.toContain("issue close");
    const asked = gh.comments().find((c) => c.body.includes("thinks this issue is not a coding task"))!;
    expect(asked.body).toContain("The Foundry did not close this issue as already fixed");
    expect(asked.body).toContain("Reply **/park**");
  });

  it("never reviews or closes a story of a person", async () => {
    process.env.FAKE_GH_ISSUE_MINE = "false";
    process.env.FAKE_CODEX_FIXED_VERDICT = "FIXED_VERDICT: CONFIRMED";
    const s = await run();
    expect(ids(s)).toContain("already_fixed_gate");
    expect(ids(s)).not.toContain("already_fixed_review");
    expect(s.status).toBe("stopped");
    expect(gh.ghLog()).not.toContain("issue close");
    const asked = gh.comments().find((c) => c.body.includes("thinks this issue is not a coding task"))!;
    expect(asked.body).not.toContain("did not close this issue");
  });
});
