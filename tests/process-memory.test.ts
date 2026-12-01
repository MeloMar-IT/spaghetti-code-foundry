import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emptyRedactor } from "../src/credentials/redact.js";
import { tokenRefusedScan } from "../src/engine/guards.js";
import { runProcess } from "../src/steps/process.js";
import { scanSplitter } from "../src/steps/output-tail.js";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/** What the process holds after a full collection: the heap and the buffers outside it. */
function retained(): number {
  gc();
  const u = process.memoryUsage();
  return u.heapUsed + u.arrayBuffers;
}

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "process-memory-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const MB = 1_048_576;
const EACH = 32;

describe("the memory held while steps run side by side", () => {
  // The whole way of the output: pipes, redaction, the log file, tails, checks and lines.
  it.each([
    ["lines", `("y".repeat(1023) + "\\n").repeat(1024)`],
    ["no newline at all", `"y".repeat(${MB})`],
  ])("stops growing as output goes on (%s)", async (_name, block) => {
    // 1 MB at a time, each after the one before is taken
    const script = `const b = ${block}; let n = ${EACH}; const next = () => { if (n--) process.stdout.write(b, next); }; next();`;
    let total = 0;
    let early: number | undefined;
    let late: number | undefined;
    const run = (i: number) => {
      const check = tokenRefusedScan();
      const split = scanSplitter((l) => check.line(l));
      return runProcess(process.execPath, ["-e", script], {
        cwd: tmp, logFile: join(tmp, `${i}.log`), redactor: emptyRedactor,
        keep: { stdout: i ? 0 : 262_144, stderr: 100 },
        // an agent step and a shell step take their output in these two ways
        ...(i ? { onLine: () => {}, maxLine: MB / 2 } : {}),
        onText: (_s, text) => {
          split.write(text);
          total += text.length;
          if (early === undefined && total > 0.2 * 3 * EACH * MB) early = retained();
          if (late === undefined && total > 0.9 * 3 * EACH * MB) late = retained();
        },
      });
    };
    const results = await Promise.all([0, 1, 2].map(run));
    expect(results.map((r) => r.exitCode)).toEqual([0, 0, 0]);
    expect(total).toBe(3 * EACH * MB);
    // about 67 MB came in between the two looks: keeping it would show
    expect(late! - early!).toBeLessThan(24 * MB);
  }, 30_000);
});
