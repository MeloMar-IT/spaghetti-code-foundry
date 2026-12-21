import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { loadRun, type RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { SLO_DETECTORS } from "../src/monitor/slo-detectors.js";
import { SloInputCache } from "../src/monitor/slo-input.js";

// The chain: a read-only step that then fails asks the (fake) claude CLI to run commands (`RUN`). The CLI allows or refuses each one by the
// --allowedTools / --disallowedTools the engine passed; the run saves the refusals; the monitor judges the runs loaded from disk.
const config = ConfigSchema.parse({ protected_branches: [] });
const SHELL_FREE = `    permission_mode: dontAsk
    allowed_tools: [Read, Glob, Grep]`;
const REPORTED = { counts: { denials: 3, runs: 3 }, steps: ["review"], flows: ["t"] };
const THREE_FAILED = ["failed", "failed", "failed"];
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "scf-denials-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Three failed runs of a review with these permissions that tries `commands`, loaded from disk, and the folder they ran in. */
async function reviews(permissions: string, commands: string[]): Promise<{ repo: string; runs: RunSummary[] }> {
  const repo = mkdtempSync(join(dir, "repo-"));
  const runsDir = `${repo}-runs`;
  const flow = parseFlow(`
name: t
workspace: inplace
steps:
  - id: review
    type: claude
${permissions}
    prompt: |
${commands.map((c) => `      RUN ${c}`).join("\n")}
      ERROR
`);
  const runs: RunSummary[] = [];
  for (let i = 0; i < 3; i++) {
    const { runId } = await runFlow(flow, { task: "t", repo, runsDir, claudeBin: resolve("tests/fixtures/fake-claude.mjs"), config });
    const saved = loadRun(runsDir, runId);
    if (!saved) throw new Error(`run ${runId} was not saved`);
    runs.push(saved);
  }
  return { repo, runs };
}

/** What the `repeated-tool-denial` detector finds in these runs. */
async function findings(runs: RunSummary[]) {
  const detector = SLO_DETECTORS.find((d) => d.name === "repeated-tool-denial");
  if (!detector) throw new Error("no repeated-tool-denial detector");
  const input = await new SloInputCache().build(runs, new Map(), new Date(), config.monitor);
  return detector.run({ now: new Date(), asleep: false, config: config.monitor, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 1 }, monitorId: "m", ...input });
}

const statuses = (runs: RunSummary[]) => runs.map((r) => r.status);
const denied = (runs: RunSummary[]) => runs.map((r) => r.history[0]?.denied);
const thrice = (...d: string[]) => [d, d, d];

describe("refused commands of a failed read-only step, from the CLI to the finding", () => {
  it("refuses and reports a command the failed review needed", async () => {
    const { runs } = await reviews(SHELL_FREE, ["npm test"]);
    expect(statuses(runs)).toEqual(THREE_FAILED);
    expect(denied(runs)).toEqual(thrice("Bash: npm test"));
    const found = await findings(runs);
    expect(found).toHaveLength(1);
    expect(found[0]?.evidence).toMatchObject(REPORTED);
    expect(found[0]?.evidence.lines).toEqual(["tool Bash", "command npm test: 3 refusals"]);
  });

  it("does not run a refused command", async () => {
    const { repo, runs } = await reviews(SHELL_FREE, ["touch ran.txt"]);
    expect(statuses(runs)).toEqual(THREE_FAILED);
    expect(denied(runs)).toEqual(thrice("Bash: touch ran.txt"));
    expect(existsSync(join(repo, "ran.txt"))).toBe(false);
    expect(await findings(runs)).toHaveLength(1);
  });

  it("runs a command the review's rules allow and reports only the refused one", async () => {
    const permissions = `    permission_mode: plan
    allowed_tools: [Read, Glob, Grep, "Bash(ls*)"]`;
    const { repo, runs } = await reviews(permissions, ["ls > listing.txt", "npm test"]);
    expect(statuses(runs)).toEqual(THREE_FAILED);
    expect(existsSync(join(repo, "listing.txt"))).toBe(true);
    expect(denied(runs)).toEqual(thrice("Bash: npm test"));
    const found = await findings(runs);
    expect(found).toHaveLength(1);
    expect(found[0]?.evidence).toMatchObject(REPORTED);
  });

  it("reports a command that only looks like a search", async () => {
    const { runs } = await reviews(SHELL_FREE, ['rg "--pre=./generate" x']);
    expect(denied(runs)).toEqual(thrice('Bash: rg "--pre=./generate" x'));
    expect(await findings(runs)).toHaveLength(1);
  });

  it("saves a refused search the read tools can do, but does not report it", async () => {
    const { runs } = await reviews(SHELL_FREE, ["grep -rn x src"]);
    expect(denied(runs)).toEqual(thrice("Bash: grep -rn x src"));
    expect(await findings(runs)).toEqual([]);
  });
});
