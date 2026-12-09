// Contract suite of security (#1063). The cases are in tools.ts, the recorded answers in recorded/security.json.
import { describe, expect, it } from "vitest";
import { contractRun } from "./suite.js";

const run = contractRun("security");
describe(run.title, () => {
  run.hooks();
  run.reportSkip();
  for (const c of run.skip ? [] : run.cases) {
    it(c.name, (ctx) => {
      expect(run.recorded(c), `no recorded answer for "${c.name}"`).toBeDefined();
      expect(run.differences(c, ctx)).toEqual([]);
    });
  }
});
