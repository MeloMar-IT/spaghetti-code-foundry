// The body of every <tool>.contract.test.ts: the same cases against the fake (default) or the real tool
// (FOUNDRY_CONTRACT=real), each compared with tests/contracts/recorded/<tool>.json.
import { rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareAnswer, contractSide, loadRecorded, realTool } from "./contract.js";
import { makeSandbox, runCase, TOOLS, type Sandbox } from "./tools.js";

export function defineContractSuite(tool: string): void {
  const tc = TOOLS[tool]!;
  const side = contractSide();
  const rec = loadRecorded(tool);
  describe(`${tool} contract, ${side} side`, () => {
    let sb: Sandbox;
    beforeAll(() => {
      sb = makeSandbox();
    });
    afterAll(() => {
      if (tool === "security" && side === "real") {
        const real = realTool("security");
        if ("path" in real) spawnSync(real.path, ["delete-keychain", join(sb.dir, "contract.keychain")], { stdio: "ignore", timeout: 30_000 });
      }
      rmSync(sb.dir, { recursive: true, force: true });
    });

    const real = side === "real" ? realTool(tool) : undefined;
    if (real && "skip" in real) {
      console.warn(real.skip);
      it.skip(real.skip); // no body: the line only shows why in the report
      return;
    }
    for (const c of tc.cases) {
      it(c.name, (ctx) => {
        const recorded = rec.cases[c.name];
        expect(recorded, `no recorded answer for "${c.name}"`).toBeDefined();
        const r = runCase(tc, side, real && "path" in real ? real.path : undefined, sb, c);
        if ("skip" in r) return ctx.skip(r.skip);
        expect(compareAnswer(recorded!, r)).toEqual([]);
      });
    }
  });
}
