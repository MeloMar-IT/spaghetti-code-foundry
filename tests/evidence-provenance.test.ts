import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dataHome } from "../src/auth/store.js";
import { storedFlowHash } from "../src/evidence/finalize.js";
import { sha256Hex } from "../src/evidence/identity.js";
import {
  foundryVersion, gatherProvenance, provenanceProbesSettled, resetProvenanceProbes, startProvenanceProbes, versionNumberOf, type ProvenanceProbeDeps, type ProvenanceRun,
} from "../src/evidence/provenance.js";
import { ProvenanceFieldsSchema } from "../src/evidence/schema.js";
import { parseFlow } from "../src/flow/load.js";

const STEPS = `
name: demo
workspace: inplace
steps:
  - {id: one, type: shell, run: "echo one"}
  - {id: two, type: shell, run: "echo two"}
`;
const BLOCK = (second = "echo two") => `name: Demo block\nsteps:\n  - {id: one, type: shell, run: "echo one"}\n  - {id: two, type: shell, run: "${second}"}\n`;
const COMMIT = "c".repeat(40);

let tmp: string;
let repo: string;
let runDir: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "provenance-"));
  repo = join(tmp, "repo");
  runDir = join(tmp, "run");
  mkdirSync(join(repo, ".claude-factory", "blocks"), { recursive: true });
  mkdirSync(runDir);
  mkdirSync(dataHome(), { recursive: true });
});
afterEach(() => {
  resetProvenanceProbes();
  rmSync(tmp, { recursive: true, force: true });
  rmSync(join(dataHome(), "skills.lock.json"), { force: true });
});

const run = (over: Partial<ProvenanceRun> = {}, yaml = STEPS): ProvenanceRun => ({ flow: "demo", flowDef: parseFlow(yaml), runDir, repo, ...over });
const blockFile = (name: string, text: string) => writeFileSync(join(repo, ".claude-factory", "blocks", name), text);
/** Probes that answer at once, and count their calls per program. */
function fakeDeps(over: Partial<ProvenanceProbeDeps> = {}): { deps: Partial<ProvenanceProbeDeps>; calls: string[] } {
  const calls: string[] = [];
  const deps: Partial<ProvenanceProbeDeps> = {
    run: async (bin, args) => {
      calls.push(bin === "git" ? "git" : bin);
      return bin === "git" ? `${join(tmp, "install")}\n${COMMIT}\n` : `codex-cli 0.46.0\n${args.join(" ")}`;
    },
    codexBin: () => "codex",
    claudeBin: async () => "claude",
    claudePath: async () => "2.1.0 (Claude Code)",
    foundryDir: join(tmp, "install"),
    readPackageVersion: () => "9.9.9",
    ...over,
  };
  mkdirSync(join(tmp, "install"), { recursive: true });
  return { deps, calls };
}

describe("versionNumberOf", () => {
  it("takes the release number of the first line, and nothing else", () => {
    expect(versionNumberOf("2.1.0 (Claude Code)")).toBe("2.1.0");
    expect(versionNumberOf("codex-cli 0.46.0")).toBe("0.46.0");
    expect(versionNumberOf("v22.11.0")).toBe("22.11.0");
    expect(versionNumberOf("1.2.3-alpha.1 extra")).toBe("1.2.3-alpha.1");
    for (const bad of [undefined, "", "garbage", "1.2", "x".repeat(10_000), `${"y".repeat(300)} 1.2.3`]) expect(versionNumberOf(bad), String(bad).slice(0, 12)).toBe("unknown");
  });
});

describe("the probes", () => {
  it("gives what the programs said once they have answered", async () => {
    const { deps } = fakeDeps();
    startProvenanceProbes(deps);
    await provenanceProbesSettled();
    const p = gatherProvenance(run(), { inContainer: false });
    expect(p.foundry).toEqual({ version: "9.9.9", commit: COMMIT });
    expect(p.node).toBe(process.versions.node);
    expect(p.agents).toEqual({ claude: "2.1.0", codex: "0.46.0" });
    expect(p.flow).toEqual({ name: "demo", sha256: storedFlowHash(run()) });
    expect(ProvenanceFieldsSchema.safeParse(p).success).toBe(true);
  });

  it("starts each program once per process, over two starts and two gathers", async () => {
    const { deps, calls } = fakeDeps();
    startProvenanceProbes(deps);
    startProvenanceProbes(deps);
    await provenanceProbesSettled();
    gatherProvenance(run(), { inContainer: false });
    gatherProvenance(run(), { inContainer: false });
    expect(calls.sort()).toEqual(["codex", "git"]);
  });

  it("does not wait for a program that never ends: the value is unknown and the gather is at once", () => {
    const never = new Promise<string>(() => undefined);
    startProvenanceProbes({ ...fakeDeps().deps, run: () => never, claudePath: () => never });
    const p = gatherProvenance(run(), { inContainer: false });
    expect(p.agents).toEqual({ claude: "unknown", codex: "unknown" });
    expect(p.foundry.commit).toBe("unknown");
    expect(ProvenanceFieldsSchema.safeParse(p).success).toBe(true);
  });

  it("gives unknown for a probe that fails, prints garbage, or names another folder", async () => {
    startProvenanceProbes({
      ...fakeDeps().deps,
      run: async (bin) => {
        if (bin === "git") return `${join(tmp, "elsewhere")}\n${COMMIT}\n`;
        throw new Error("no such program");
      },
      claudePath: async () => "not a version",
    });
    await provenanceProbesSettled();
    const p = gatherProvenance(run(), { inContainer: false });
    expect(p.agents).toEqual({ claude: "unknown", codex: "unknown" });
    expect(p.foundry.commit).toBe("unknown");
    expect(gatherProvenance(run(), { inContainer: false }).foundry.version).toBe("9.9.9");
  });

  it("asks the selected claude once, whether it is on PATH or chosen, and gives none in a run container", async () => {
    const asked: string[] = [];
    startProvenanceProbes(fakeDeps({ claudeBin: async () => "/bundled/claude", run: async (bin) => (asked.push(bin), bin === "/bundled/claude" ? "3.3.3 (Claude Code)" : "codex-cli 0.46.0") }).deps);
    await provenanceProbesSettled();
    expect(asked.filter((b) => b === "/bundled/claude")).toEqual(["/bundled/claude"]);
    expect(gatherProvenance(run(), { inContainer: false }).agents).toEqual({ claude: "3.3.3", codex: "0.46.0" });
    resetProvenanceProbes();
    startProvenanceProbes(fakeDeps().deps);
    await provenanceProbesSettled();
    expect(gatherProvenance(run(), { inContainer: true }).agents).toEqual({ claude: "unknown", codex: "unknown" });
  });

  it("starts no program under FACTORY_NO_VERSION_PROBE unless the caller gives its own", async () => {
    expect(process.env.FACTORY_NO_VERSION_PROBE).toBe("1");
    let started = 0;
    const count = async () => {
      started++;
      return "1.2.3";
    };
    startProvenanceProbes({ codexBin: () => (started++, "codex"), claudeBin: count, claudePath: count, readPackageVersion: () => "a b" });
    await provenanceProbesSettled();
    expect(started).toBe(0);
    // a version that is not a number is unknown, not an error
    expect(gatherProvenance(run(), { inContainer: false }).foundry.version).toBe("unknown");
  });

  it("reads the package version once", () => {
    expect(foundryVersion()).toMatch(/^\d+\.\d+\.\d+/);
    expect(foundryVersion()).toBe(foundryVersion());
  });
});

describe("the flow, the policy packs, the blocks and the skill locks", () => {
  it("has the flow hash unknown when the definition cannot be hashed", () => {
    const circular: Record<string, unknown> = { name: "x", steps: [] };
    circular.self = circular;
    const p = gatherProvenance(run({ flowDef: circular as unknown as ProvenanceRun["flowDef"] }), { inContainer: false });
    expect(p.flow.sha256).toBe("unknown");
    expect(ProvenanceFieldsSchema.safeParse(p).success).toBe(true);
  });

  it("lists the packs the policy gives, sorted by id, and none without a policy", () => {
    const policy = { packHashes: () => [{ id: "zeta", sha256: "2".repeat(64) }, { id: "foundry.baseline", sha256: "1".repeat(64) }, { id: "broken", sha256: "unknown" }] };
    expect(gatherProvenance(run(), { inContainer: false, policy }).policyPacks).toEqual([
      { id: "broken", sha256: "unknown" }, { id: "foundry.baseline", sha256: "1".repeat(64) }, { id: "zeta", sha256: "2".repeat(64) },
    ]);
    expect(gatherProvenance(run(), { inContainer: false }).policyPacks).toEqual([]);
    expect(gatherProvenance(run(), { inContainer: false, policy: { packHashes: () => { throw new Error("no"); } } }).policyPacks).toBe("unknown");
  });

  it("lists a block whose steps are all steps of the flow, with the hash of its file", () => {
    blockFile("mine.yaml", BLOCK());
    expect(gatherProvenance(run(), { inContainer: false }).blocks).toEqual([{ id: "mine", sha256: sha256Hex(BLOCK()) }]);
  });

  it("leaves out a block that has one step changed (same id and type) or one step missing", () => {
    blockFile("changed.yaml", BLOCK("echo changed"));
    blockFile("longer.yaml", `${BLOCK()}  - {id: three, type: shell, run: "echo three"}\n`);
    expect(gatherProvenance(run(), { inContainer: false }).blocks).toEqual([]);
  });

  it("skips a block that is a link, a pipe or too large, and one that is not a block", () => {
    blockFile("real.yaml", BLOCK());
    symlinkSync(join(repo, ".claude-factory", "blocks", "real.yaml"), join(repo, ".claude-factory", "blocks", "link.yaml"));
    execFileSync("mkfifo", [join(repo, ".claude-factory", "blocks", "pipe.yaml")]);
    blockFile("big.yaml", `${BLOCK()}# ${"x".repeat(300 * 1024)}\n`);
    blockFile("junk.yaml", "not: a block");
    blockFile("note.txt", BLOCK());
    expect(gatherProvenance(run(), { inContainer: false }).blocks).toEqual([{ id: "real", sha256: sha256Hex(BLOCK()) }]);
  });

  it("lets a block of the repository hide a built-in block of the same id", () => {
    // the built-in `ci` block does not match this flow, and neither does the repository's block of that name
    blockFile("ci.yaml", BLOCK("echo changed"));
    expect(gatherProvenance(run(), { inContainer: false }).blocks).toEqual([]);
  });

  it("hashes the lock of the run and the lock of the install, a folder in the place of a lock as unknown, and none with skills off", () => {
    expect(gatherProvenance(run(), { inContainer: false }).skillLocks).toEqual([]);
    writeFileSync(join(runDir, "skill-lock.json"), '{"a":1}');
    writeFileSync(join(dataHome(), "skills.lock.json"), '{"b":2}');
    expect(gatherProvenance(run(), { inContainer: false }).skillLocks).toEqual([
      { file: "skill-lock.json", sha256: sha256Hex('{"a":1}') }, { file: "skills.lock.json", sha256: sha256Hex('{"b":2}') },
    ]);
    rmSync(join(runDir, "skill-lock.json"));
    mkdirSync(join(runDir, "skill-lock.json"));
    expect(gatherProvenance(run(), { inContainer: false }).skillLocks).toEqual([
      { file: "skill-lock.json", sha256: "unknown" }, { file: "skills.lock.json", sha256: sha256Hex('{"b":2}') },
    ]);
    const off = parseFlow(`${STEPS}skills: {mode: off}\n`);
    expect(gatherProvenance(run({ flowDef: off }), { inContainer: false }).skillLocks).toEqual([]);
  });
});
