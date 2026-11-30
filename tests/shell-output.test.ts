import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tokenRefusedScan } from "../src/engine/guards.js";
import { runClaude } from "../src/steps/claude.js";
import { runShell } from "../src/steps/shell.js";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "shell-output-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const node = (script: string, scan = true) =>
  runShell({ command: `"${process.execPath}" -e "$SCRIPT"`, cwd: tmp, env: { SCRIPT: script }, logFile: join(tmp, "l.log"), ...(scan ? { scan: tokenRefusedScan } : {}) });

const numbered = Array.from({ length: 20_000 }, (_, i) => `line ${i} ${"-".repeat(90)}\n`).join("");
const printNumbered = `for (let i = 0; i < 20000; i++) process.stdout.write("line " + i + " " + "-".repeat(90) + "\\n");`;

describe("the output of a shell step", () => {
  it("is all there when it is short", async () => {
    const r = await node('process.stdout.write("\\x1b[32mgreen\\x1b[0m\\n"); process.stderr.write("warn\\n")', false);
    expect(r.output).toBe("green\nwarn\n");
    expect(r.stderr).toBe("warn\n");
    expect(r.truncated).toBeUndefined();
    expect(r.scanned).toBeUndefined();
  });

  it("is the last 20,000 characters of 2 MB", async () => {
    const r = await node(printNumbered, false);
    expect(r.output).toBe(numbered.slice(-20_000));
    expect(r.truncated).toBe(true);
  });

  it("keeps the characters of a very long line before a short last one", async () => {
    const r = await node('process.stdout.write("x".repeat(300000) + "\\nOK\\n")', false);
    expect(r.output).toBe(("x".repeat(300_000) + "\nOK\n").slice(-20_000));
    expect(r.truncated).toBe(true);
  });

  it("keeps the text that fits, when colour codes fill more than the raw tail", async () => {
    const r = await node('process.stdout.write("important result\\n" + "\\x1b[0m".repeat(70000))', false);
    expect(r.output).toBe("important result\n");
    expect(r.truncated).toBeUndefined();
  });

  it("is checked as a whole, not only its end", async () => {
    const r = await node(`console.log("Bad credentials"); ${printNumbered}`);
    expect(r.scanned).toEqual({ output: true, stderr: false });
    expect(r.output).not.toContain("Bad credentials");
  });

  it("is no refusal when a rate limit is named anywhere", async () => {
    const r = await node(`console.log("Bad credentials"); ${printNumbered} process.stderr.write("API rate limit exceeded\\n")`);
    expect(r.scanned).toEqual({ output: false, stderr: false });
  });

  it("is checked on stderr too, through colour codes and without a newline", async () => {
    const r = await node('process.stderr.write("x".repeat(500000) + "\\x1b[31mHTTP\\x1b[0m 401" + "y".repeat(500000))');
    expect(r.scanned).toEqual({ output: true, stderr: true });
  });
});

describe("a Claude session that is not there", () => {
  it("is still seen when much more stderr follows the message", async () => {
    const bin = join(tmp, "claude");
    writeFileSync(bin, `#!${process.execPath}\nprocess.stderr.write("No conversation found with session ID: abc\\n" + ("noise\\n").repeat(50000));\nprocess.exitCode = 1;\n`);
    chmodSync(bin, 0o755);
    const r = await runClaude({ prompt: "p", cwd: tmp, logFile: join(tmp, "c.log"), claudeBin: bin, resumeSessionId: "abc" });
    expect(r.ok).toBe(false);
    expect(r.sessionLost).toBe(true);
    expect(r.error).not.toContain("No conversation");
  });
});
