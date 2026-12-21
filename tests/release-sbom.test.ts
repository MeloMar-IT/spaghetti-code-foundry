import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseRecipe } from "../src/release/recipe.js";
import { addSbom, checkSbom, SBOM_COMMAND, sbomTool, type SbomInput } from "../src/release/sbom.js";

const GOOD = JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [] });
let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "scf-sbom-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const exe = (name: string): string => {
  const p = join(tmp, name);
  writeFileSync(p, "#!/bin/sh\n");
  chmodSync(p, 0o755);
  return p;
};

describe("sbomTool", () => {
  it("takes an absolute executable FACTORY_SBOM_BIN", () => {
    const p = exe("my-syft");
    expect(sbomTool({ FACTORY_SBOM_BIN: p })).toBe(p);
  });

  it("gives no tool for a relative or missing FACTORY_SBOM_BIN, also when syft is on PATH", () => {
    exe("syft");
    expect(sbomTool({ FACTORY_SBOM_BIN: "syft", PATH: tmp })).toBeUndefined();
    expect(sbomTool({ FACTORY_SBOM_BIN: join(tmp, "missing"), PATH: tmp })).toBeUndefined();
  });

  it("finds syft on PATH when the variable is not set", () => {
    const p = exe("syft");
    expect(sbomTool({ PATH: tmp })).toBe(p);
    expect(sbomTool({ PATH: join(tmp, "nothing") })).toBeUndefined();
  });
});

describe("checkSbom", () => {
  const file = (text: string): string => {
    const p = join(tmp, "s.json");
    writeFileSync(p, text);
    return p;
  };

  it("accepts a CycloneDX document", () => {
    expect(checkSbom(file(GOOD))).toBeUndefined();
  });

  it("refuses a missing file, an empty one, text that is not JSON, another format and no specVersion", () => {
    expect(checkSbom(join(tmp, "none.json"))).toBeDefined();
    expect(checkSbom(file(""))).toBeDefined();
    expect(checkSbom(file("not json"))).toBeDefined();
    expect(checkSbom(file(JSON.stringify({ bomFormat: "SPDX", specVersion: "1.5" })))).toBeDefined();
    expect(checkSbom(file(JSON.stringify({ bomFormat: "CycloneDX" })))).toBeDefined();
  });
});

describe("addSbom", () => {
  let out: string;
  let lines: string[];
  let calls: { cmd: string; env: Record<string, string> }[];
  beforeEach(() => {
    out = join(tmp, "out");
    mkdirSync(out);
    lines = [];
    calls = [];
  });
  const input = (over: Partial<SbomInput> = {}): SbomInput => ({
    mode: "auto",
    outDir: out,
    tmpFile: join(tmp, "work.json"),
    env: { FACTORY_SBOM_BIN: exe("fake-syft") },
    run: async (cmd, env) => {
      calls.push({ cmd, env });
      writeFileSync(env.FACTORY_SBOM_FILE!, GOOD);
      return { ok: true, why: "", logFile: join(tmp, "log") };
    },
    log: (l) => void lines.push(l),
    ...over,
  });

  it("runs nothing when off", async () => {
    expect(await addSbom(input({ mode: "off" }))).toEqual({ kind: "off" });
    expect(calls).toEqual([]);
  });

  it("runs the fixed command with the tool and the file in the environment, and copies the file", async () => {
    expect(await addSbom(input())).toEqual({ kind: "written" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe(SBOM_COMMAND);
    expect(Object.keys(calls[0]!.env).sort()).toEqual(["FACTORY_SBOM_FILE", "FACTORY_SBOM_TOOL", "SYFT_CHECK_FOR_APP_UPDATE"]);
    expect(readFileSync(join(out, "sbom.cdx.json"), "utf8")).toBe(GOOD);
    expect(lines).toEqual(["sbom: sbom.cdx.json (CycloneDX 1.5)"]);
  });

  it("with no tool: auto reports and goes on, required fails", async () => {
    const env = { FACTORY_SBOM_BIN: join(tmp, "missing") };
    expect(await addSbom(input({ env }))).toEqual({ kind: "skipped" });
    expect(lines[0]).toMatch(/^sbom: skipped, syft is not installed on this machine — the release has no SBOM/);
    const r = await addSbom(input({ env, mode: "required" }));
    expect(r).toMatchObject({ kind: "failed" });
    expect(r.kind === "failed" && r.why).toMatch(/^syft is not installed on this machine/);
    expect(calls).toEqual([]);
  });

  it("a failing tool or a bad file is skipped in auto and failed in required", async () => {
    const fails = { run: async () => ({ ok: false, why: "exit code 2", logFile: join(tmp, "log") }) };
    const bad = {
      run: async (_c: string, env: Record<string, string>) => {
        writeFileSync(env.FACTORY_SBOM_FILE!, "{}");
        return { ok: true, why: "", logFile: join(tmp, "log") };
      },
    };
    for (const over of [fails, bad]) {
      expect(await addSbom(input(over))).toEqual({ kind: "skipped" });
      expect(await addSbom(input({ ...over, mode: "required" }))).toMatchObject({ kind: "failed" });
    }
    expect(lines.filter((l) => l.startsWith("sbom: skipped"))).toHaveLength(2);
  });

  it("a cancelled run fails also in auto", async () => {
    const r = await addSbom(input({ run: async () => ({ ok: false, why: "cancelled", logFile: join(tmp, "log") }) }));
    expect(r).toMatchObject({ kind: "failed", why: "cancelled" });
  });

  it("fails when the build already made sbom.cdx.json", async () => {
    writeFileSync(join(out, "sbom.cdx.json"), "mine");
    expect(await addSbom(input())).toMatchObject({ kind: "failed" });
    expect(calls).toEqual([]);
    expect(readFileSync(join(out, "sbom.cdx.json"), "utf8")).toBe("mine");
  });
});

describe("the sbom recipe field", () => {
  const base = "builds:\n  - {name: a, run: x, artifacts: [a]}\n";
  it("defaults to auto, takes required and off, and refuses anything else", () => {
    expect(parseRecipe(base).sbom).toBe("auto");
    expect(parseRecipe(`sbom: required\n${base}`).sbom).toBe("required");
    expect(parseRecipe(`sbom: off\n${base}`).sbom).toBe("off");
    expect(() => parseRecipe(`sbom: yes\n${base}`)).toThrow(/sbom/);
  });
});
