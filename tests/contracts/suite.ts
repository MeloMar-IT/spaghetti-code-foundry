// What every <tool>.contract.test.ts needs: the same cases against the fake (default) or the real tool
// (FOUNDRY_CONTRACT=real), each compared with tests/contracts/recorded/<tool>.json.
// The test files declare the describe and the tests themselves; this file declares none.
import { rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, it, type TestContext } from "vitest";
import { compareAnswer, contractSide, loadRecorded, realTool, type Recorded } from "./contract.js";
import { makeSandbox, runCase, TOOLS, type Case, type Sandbox } from "./tools.js";

export interface ContractRun {
  /** The describe title: `<tool> contract, <side> side`. */
  title: string;
  /** Why the real tool is not run (a missing tool); undefined when the cases run. */
  skip?: string;
  cases: readonly Case[];
  /** The sandbox lifecycle: call it inside the describe. */
  hooks(): void;
  recorded(c: Case): Recorded | undefined;
  /** Reports the line that says why the real tool is not run (no body: it only shows in the report). Call it inside the describe. */
  reportSkip(): void;
  /** The differences between the recorded answer and the run of the case. Ends the test as skipped when the case cannot run on this side. */
  differences(c: Case, ctx: TestContext): string[];
}

export function contractRun(tool: string): ContractRun {
  const tc = TOOLS[tool]!;
  const side = contractSide();
  const rec = loadRecorded(tool);
  const real = side === "real" ? realTool(tool) : undefined;
  const skip = real && "skip" in real ? real.skip : undefined;
  if (skip) console.warn(skip);
  let sb: Sandbox | undefined;
  return {
    title: `${tool} contract, ${side} side`,
    skip,
    cases: tc.cases,
    hooks() {
      beforeAll(() => {
        sb = makeSandbox();
      });
      afterAll(() => {
        if (!sb) return;
        if (tool === "security" && side === "real") {
          const r = realTool("security");
          if ("path" in r) spawnSync(r.path, ["delete-keychain", join(sb.dir, "contract.keychain")], { stdio: "ignore", timeout: 30_000 });
        }
        rmSync(sb.dir, { recursive: true, force: true });
      });
    },
    recorded: (c) => rec.cases[c.name],
    reportSkip() {
      if (!real || !("skip" in real)) return;
      it.skip(real.skip); // no body: the line only shows why in the report
    },
    differences(c, ctx) {
      const recorded = rec.cases[c.name];
      const dir = sb?.dir;
      if (!recorded || !sb || !dir) throw new Error(`no recorded answer or sandbox for "${c.name}"`);
      const box = sb;
      const compare = (): string[] => {
        const r = runCase(tc, side, real && "path" in real ? real.path : undefined, box, c);
        if ("skip" in r) return ctx.skip(r.skip);
        return compareAnswer(recorded, r);
      };
      return compare();
    },
  };
}
