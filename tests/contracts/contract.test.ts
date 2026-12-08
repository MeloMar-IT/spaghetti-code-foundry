// Tests of the contract helper (#1063): the side, the real-tool lookup and its skip lines, the comparison, and that a fake
// changed on purpose fails against its recorded answer. The suites themselves are the *.contract.test.ts files.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { compareAnswer, compareShape, contractSide, exec, loadRecorded, realTool } from "./contract.js";
import { makeSandbox, runCase, TOOLS } from "./tools.js";

const tmp = mkdtempSync(join(tmpdir(), "scf-contract-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("contractSide", () => {
  it("is the fake unless the switch says real", () => {
    expect(contractSide({})).toBe("fake");
    expect(contractSide({ FOUNDRY_CONTRACT: "fake" })).toBe("fake");
    expect(contractSide({ FOUNDRY_CONTRACT: "real" })).toBe("real");
    expect(contractSide({ FOUNDRY_CONTRACT: "yes" })).toBe("fake");
  });
});

describe("realTool", () => {
  it("gives the skip line of a missing tool, not a failure", () => {
    expect(realTool("gh", { env: { PATH: tmp } })).toEqual({ skip: "real gh not found: real side skipped" });
    expect(realTool("gh", { env: {} })).toEqual({ skip: "real gh not found: real side skipped" });
  });

  it("finds an executable file on PATH and ignores one that is not executable", () => {
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), "#!/bin/sh\n");
    expect(realTool("gh", { env: { PATH: bin } })).toEqual({ skip: "real gh not found: real side skipped" });
    chmodSync(join(bin, "gh"), 0o755);
    expect(realTool("gh", { env: { PATH: bin } })).toEqual({ path: join(bin, "gh") });
  });

  it("runs claude and codex only with FOUNDRY_CONTRACT_PAID=1, and security only on macOS", () => {
    const bin = join(tmp, "bin");
    for (const n of ["claude", "codex", "security"]) {
      writeFileSync(join(bin, n), "#!/bin/sh\n");
      chmodSync(join(bin, n), 0o755);
    }
    for (const n of ["claude", "codex"]) {
      expect(realTool(n, { env: { PATH: bin } })).toEqual({ skip: `real ${n} is a paid tool: set FOUNDRY_CONTRACT_PAID=1 to run it: real side skipped` });
      expect(realTool(n, { env: { PATH: bin, FOUNDRY_CONTRACT_PAID: "1" } })).toEqual({ path: join(bin, n) });
    }
    expect(realTool("security", { env: { PATH: bin }, platform: "linux" })).toEqual({ skip: "real security runs on macOS only: real side skipped" });
    expect(realTool("security", { env: { PATH: bin }, platform: "darwin" })).toEqual({ path: join(bin, "security") });
  });
});

describe("compareAnswer", () => {
  const rec = { exit: 1, stdout: { kind: "json", keys: ["a"] }, stderr: { kind: "matches", pattern: "^bad$" } } as const;
  it("accepts an answer with the recorded shape, also with more keys", () => {
    expect(compareAnswer(rec, { status: 1, stdout: '{"a":1,"b":2}', stderr: "x\nbad\n" })).toEqual([]);
  });
  it("names each difference without printing the text", () => {
    expect(compareAnswer(rec, { status: 0, stdout: '{"b":1}', stderr: "good" })).toEqual(["exit code is 0, expected 1", "stdout lacks the key a", "stderr does not match ^bad$"]);
  });
  it("checks every kind of shape", () => {
    expect(compareShape("o", { kind: "empty" }, "\n")).toEqual([]);
    expect(compareShape("o", { kind: "empty" }, "x")).toEqual(["o should be empty"]);
    expect(compareShape("o", { kind: "any" }, "x")).toEqual([]);
    expect(compareShape("o", { kind: "lines", patterns: ["^a$", "^\\d+$"] }, "a\n12\n")).toEqual([]);
    expect(compareShape("o", { kind: "lines", patterns: ["^a$"] }, "a\nb\n")).toEqual(["o has 2 lines, expected 1"]);
    expect(compareShape("o", { kind: "lines", patterns: ["^a$"] }, "b\n")).toEqual(["o line 1 does not match ^a$"]);
    expect(compareShape("o", { kind: "jsonl", keys: ["type"] }, 'noise\n{"x":1}\n{"type":"r"}\n')).toEqual([]);
    expect(compareShape("o", { kind: "jsonl", keys: ["type"] }, "none\n")).toEqual(["o has no JSON line"]);
    expect(compareShape("o", { kind: "json", keys: [] }, "[1]")).toEqual(["o has no JSON object"]);
  });
});

describe("the recorded answers", () => {
  it("cover every case of every tool, and hold no private text", () => {
    for (const [name, tc] of Object.entries(TOOLS)) {
      const rec = loadRecorded(name);
      expect(Object.keys(rec.cases).sort(), name).toEqual(tc.cases.map((c) => c.name).sort());
    }
    const dir = fileURLToPath(new URL("./recorded/", import.meta.url));
    for (const f of readdirSync(dir)) {
      expect(readFileSync(join(dir, f), "utf8"), f).not.toMatch(/\/Users\/|\/home\/|\/var\/folders|ghp_|github_pat_|sk-ant|@(?!example)/);
    }
  });
});

describe("a fake that differs from its recorded answer", () => {
  it("fails: fake npm with a changed audit key", () => {
    const fixtures = fileURLToPath(new URL("../fixtures/", import.meta.url));
    const changed = join(tmp, "fake-npm-changed.mjs");
    writeFileSync(changed, readFileSync(join(fixtures, "fake-npm.mjs"), "utf8").replace("auditReportVersion", "auditVersion"));
    const sb = makeSandbox();
    try {
      const tc = TOOLS.npm!;
      const c = tc.cases.find((x) => x.name === "audit")!;
      const good = runCase(tc, "fake", undefined, sb, c);
      expect(compareAnswer(loadRecorded("npm").cases.audit!, good as never)).toEqual([]);
      // the same call with the changed fake
      const cwd = mkdtempSync(join(sb.dir, "changed-"));
      writeFileSync(join(cwd, "package-lock.json"), "{}");
      const r = exec(process.execPath, [changed, ...c.args], { cwd, env: { PATH: process.env.PATH ?? "" } });
      expect(compareAnswer(loadRecorded("npm").cases.audit!, r)).toEqual(["stdout lacks the key auditReportVersion"]);
    } finally {
      rmSync(sb.dir, { recursive: true, force: true });
    }
  });
});
