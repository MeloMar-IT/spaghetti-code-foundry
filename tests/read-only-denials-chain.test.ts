import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import { SLO_DETECTORS } from "../src/monitor/slo-detectors.js";
import { SloInputCache } from "../src/monitor/slo-input.js";

// The chain: the (fake) claude CLI refuses commands of a read-only step that then fails; the run saves them; the monitor judges the saved runs.
const config = ConfigSchema.parse({ protected_branches: [] });
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "scf-denials-"));
  mkdirSync(join(dir, "repo"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Three failed runs of a review that was refused `command`; the finding of the detector, if any. */
async function findingsFor(command: string) {
  const flow = parseFlow(`
name: t
workspace: inplace
steps:
  - id: review
    type: claude
    permission_mode: dontAsk
    allowed_tools: [Read, Glob, Grep]
    prompt: |
      DENY Bash ${command}
      ERROR
`);
  const runs = [];
  for (let i = 0; i < 3; i++) {
    const run = await runFlow(flow, { task: "t", repo: join(dir, "repo"), runsDir: join(dir, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), config });
    expect(run.status, run.reason).toBe("failed");
    expect(run.history[0]!.denied).toEqual([`Bash: ${command}`]);
    runs.push(run);
  }
  const input = await new SloInputCache().build(runs, new Map(), new Date(), config.monitor);
  return SLO_DETECTORS.find((d) => d.name === "repeated-tool-denial")!.run({ now: new Date(), asleep: false, config: config.monitor, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 1 }, monitorId: "m", ...input });
}

describe("refused commands of a failed read-only step, from the CLI to the finding", () => {
  it("reports a command the step needed", async () => {
    const found = await findingsFor("npm test");
    expect(found).toHaveLength(1);
    expect(found[0]!.evidence).toMatchObject({ counts: { denials: 3, runs: 3 }, steps: ["review"], flows: ["t"] });
  });

  it("reports a command that only looks like a search", async () => {
    expect(await findingsFor("rg \"--pre=./generate\" x")).toHaveLength(1);
  });

  it("does not report a search the read tools can do", async () => {
    expect(await findingsFor("grep -rn x src")).toEqual([]);
  });
});
