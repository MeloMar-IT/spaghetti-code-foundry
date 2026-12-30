// #2078: the shell steps of the story flow need only what the GitHub container has (tools/, dist/, package.json, yaml, zod). Reads files only.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { containerStepFiles } from "./helpers/container-step-files.js";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A made-up repository folder: a flow `x` that runs `run`, and the given files. */
function repo(run: string, files: Record<string, string>, extraFlows: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "scf-step-files-"));
  made.push(root);
  const all: Record<string, string> = { "flows/x.yaml": `name: x\nsteps:\n  - {id: s, type: shell, run: ${JSON.stringify(run)}}\n`, ...files };
  for (const [name, text] of Object.entries(extraFlows)) all[`flows/${name}.yaml`] = text;
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const BAD = 'node "$FACTORY_TOOLS/bad.mjs"';

describe("the files a shell step of the story flow needs in the GitHub container", () => {
  it("finds nothing missing for issue-gitflow, and follows tools, dist files and a tool directory", () => {
    const r = containerStepFiles(".", "issue-gitflow");
    expect(r.problems).toEqual([]);
    expect(r.files).toContain("tools/story");
    expect(r.files).toContain("dist/stories/store.js");
    expect(r.files).toContain("tools/test-activity/env.sh");
    expect(r.files).toContain("tools/test-activity/preload.cjs");
    expect(r.files.length).toBeGreaterThan(20);
  });

  it("reports a package the container does not have", () => {
    const r = containerStepFiles(repo(BAD, { "tools/bad.mjs": 'import pad from "left-pad";\n' }), "x");
    expect(r.problems).toEqual(["tools/bad.mjs: needs the package left-pad"]);
  });

  it("reports a file outside the mounts, also through a dynamic import with a URL", () => {
    const r = containerStepFiles(repo(BAD, { "tools/bad.mjs": 'const m = await import(new URL("../ui/x.js", import.meta.url).href);\n' }), "x");
    expect(r.problems.join("\n")).toContain("ui/x.js");
    const r2 = containerStepFiles(repo(BAD, { "tools/bad.mjs": 'import "../ui/y.js";\n' }), "x");
    expect(r2.problems.join("\n")).toContain("ui/y.js");
  });

  it("reports an indented import and an import behind another one on the same line", () => {
    const indented = containerStepFiles(repo(BAD, { "tools/bad.mjs": '  import pad from "left-pad";\n' }), "x");
    expect(indented.problems).toEqual(["tools/bad.mjs: needs the package left-pad"]);
    const same = containerStepFiles(repo(BAD, { "tools/bad.mjs": 'import "node:fs"; import pad from "left-pad";\n' }), "x");
    expect(same.problems).toEqual(["tools/bad.mjs: needs the package left-pad"]);
    const side = containerStepFiles(repo(BAD, { "tools/bad.mjs": 'const a = 1; import "left-pad";\n' }), "x");
    expect(side.problems).toEqual(["tools/bad.mjs: needs the package left-pad"]);
  });

  it("reports a dist file with no source, and a bare built-in in a source file", () => {
    const r = containerStepFiles(repo(BAD, { "tools/bad.mjs": 'import "../dist/missing.js";\nimport "../dist/ok.js";\n', "src/ok.ts": 'import { x } from "fs";\n' }), "x");
    expect(r.problems).toContain("tools/bad.mjs: dist/missing.js has no source file");
    expect(r.problems).toContain("dist/ok.js: needs the package fs");
  });

  it("reports a tool that is not in tools/", () => {
    const r = containerStepFiles(repo('"$FACTORY_TOOLS/nope"', {}), "x");
    expect(r.problems.join("\n")).toContain("not in tools/");
  });

  it("walks a tool directory, and reads require() of a CommonJS file", () => {
    const bad = containerStepFiles(repo('. "$FACTORY_TOOLS/pkg"', { "tools/pkg/preload.cjs": 'const pad = require("left-pad");\n' }), "x");
    expect(bad.problems.join("\n")).toContain("left-pad");
    const ok = containerStepFiles(repo('. "$FACTORY_TOOLS/pkg"', { "tools/pkg/preload.cjs": 'const fs = require("node:fs");\n' }), "x");
    expect(ok.problems).toEqual([]);
  });

  it("follows a sub-flow", () => {
    const sub = "name: y\nsteps:\n  - {id: t, type: shell, run: 'node \"$FACTORY_TOOLS/bad.mjs\"'}\n";
    const root = repo("true", { "tools/bad.mjs": 'import "left-pad";\n' }, { y: sub });
    writeFileSync(join(root, "flows/x.yaml"), "name: x\nsteps:\n  - {id: f, type: flow, flow: y}\n");
    expect(containerStepFiles(root, "x").problems.join("\n")).toContain("left-pad");
  });

  it("does not take the word import inside a string or a prose comment for an import", () => {
    const files = { "tools/bad.mjs": 'import "../dist/a.js";\n', "src/a.ts": 'export const s = { help: "the import", x: 1 };\n/** export mapping from "left-pad" */\nexport const a = 1;\n' };
    expect(containerStepFiles(repo(BAD, files), "x").problems).toEqual([]);
  });

  it("does not follow a type-only import or a comment", () => {
    const files = { "tools/bad.mjs": 'import "../dist/a.js";\n', "src/a.ts": 'import type { X } from "left-pad";\n// import("x")\nexport const a = 1;\n' };
    expect(containerStepFiles(repo(BAD, files), "x").problems).toEqual([]);
  });
});
