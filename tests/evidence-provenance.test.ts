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
import { startBlockProvenance, type BlockScanDeps } from "../src/evidence/provenance-blocks.js";
import { ProvenanceFieldsSchema } from "../src/evidence/schema.js";
import { readPlainBytesAsync } from "../src/evidence/stream.js";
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

  /** A `run` that answers per program and counts calls; the chosen bins have their own answers. */
  const chosenDeps = (never: string[] = [], fail: string[] = []) => {
    const { deps, calls } = fakeDeps();
    const base = deps.run!;
    deps.run = async (bin, args, cwd) => {
      if (never.includes(bin)) {
        calls.push(bin);
        return new Promise<string>(() => undefined);
      }
      if (fail.includes(bin)) {
        calls.push(bin);
        throw new Error("no such program");
      }
      if (bin.startsWith("/chosen/claude")) {
        calls.push(bin);
        return "4.4.4 (Claude Code)";
      }
      if (bin.startsWith("/chosen/codex")) {
        calls.push(bin);
        return "codex-cli 0.50.0";
      }
      if (bin.startsWith("/c/")) {
        calls.push(bin);
        return "codex-cli 0.51.0";
      }
      return base(bin, args, cwd);
    };
    return { deps, calls };
  };
  const CHOSEN = { claudeBin: "/chosen/claude", codexBin: "/chosen/codex" };

  it("asks a chosen claude and a chosen codex once each and records them after they answered", async () => {
    const { deps, calls } = chosenDeps();
    startProvenanceProbes(deps);
    await provenanceProbesSettled();
    expect(gatherProvenance(run(), { inContainer: false, ...CHOSEN }).agents).toEqual({ claude: "unknown", codex: "unknown" });
    expect(gatherProvenance(run(), { inContainer: false, ...CHOSEN }).agents).toEqual({ claude: "unknown", codex: "unknown" });
    await provenanceProbesSettled();
    expect(gatherProvenance(run(), { inContainer: false, ...CHOSEN }).agents).toEqual({ claude: "4.4.4", codex: "0.50.0" });
    expect(calls.filter((c) => c.startsWith("/chosen/")).sort((a, b) => (a < b ? -1 : 1))).toEqual(["/chosen/claude", "/chosen/codex"]);
  });

  it("gives unknown, not the default version, for a chosen program that has not answered", async () => {
    const { deps } = chosenDeps(["/chosen/claude"]);
    startProvenanceProbes(deps);
    await provenanceProbesSettled();
    expect(gatherProvenance(run(), { inContainer: false, claudeBin: "/chosen/claude" }).agents.claude).toBe("unknown");
    expect(gatherProvenance(run(), { inContainer: false, claudeBin: "/chosen/claude" }).agents.claude).toBe("unknown");
    expect(gatherProvenance(run(), { inContainer: false }).agents.claude).toBe("2.1.0");
  });

  it("probes the default program and a chosen one separately", async () => {
    const { deps, calls } = chosenDeps();
    startProvenanceProbes(deps);
    await provenanceProbesSettled();
    gatherProvenance(run(), { inContainer: false, codexBin: "/chosen/codex" });
    await provenanceProbesSettled();
    expect(gatherProvenance(run(), { inContainer: false, codexBin: "/chosen/codex" }).agents.codex).toBe("0.50.0");
    expect(gatherProvenance(run(), { inContainer: false }).agents.codex).toBe("0.46.0");
    expect(calls.filter((c) => c === "codex")).toHaveLength(1);
    expect(calls.filter((c) => c === "/chosen/codex")).toHaveLength(1);
  });

  it("starts no chosen program in a container", async () => {
    const { deps, calls } = chosenDeps();
    startProvenanceProbes(deps);
    await provenanceProbesSettled();
    expect(gatherProvenance(run(), { inContainer: true, ...CHOSEN }).agents).toEqual({ claude: "unknown", codex: "unknown" });
    await provenanceProbesSettled();
    expect(calls.filter((c) => c.startsWith("/chosen/"))).toEqual([]);
  });

  it("starts no chosen program under FACTORY_NO_VERSION_PROBE without its own run", async () => {
    let started = 0;
    const count = async () => {
      started++;
      return "1.2.3";
    };
    startProvenanceProbes({ codexBin: () => (started++, "codex"), claudeBin: count, claudePath: count });
    expect(gatherProvenance(run(), { inContainer: false, ...CHOSEN }).agents).toEqual({ claude: "unknown", codex: "unknown" });
    expect(gatherProvenance(run(), { inContainer: false, claudeBin: "claude" }).agents.claude).toBe("unknown");
    await provenanceProbesSettled();
    expect(started).toBe(0);
  });

  it("asks at most 16 chosen programs; a 17th is unknown and not started", async () => {
    const { deps, calls } = chosenDeps();
    startProvenanceProbes(deps);
    await provenanceProbesSettled();
    for (let i = 0; i <= 16; i++) gatherProvenance(run(), { inContainer: false, codexBin: `/c/${i}` });
    await provenanceProbesSettled();
    expect(calls.filter((c) => c.startsWith("/c/"))).toHaveLength(16);
    expect(calls).not.toContain("/c/16");
    expect(gatherProvenance(run(), { inContainer: false, codexBin: "/c/16" }).agents.codex).toBe("unknown");
    expect(gatherProvenance(run(), { inContainer: false, codexBin: "/c/0" }).agents.codex).toBe("0.51.0");
    await provenanceProbesSettled();
    expect(calls).not.toContain("/c/16");
  });

  it("keeps unknown for a chosen program that fails, and does not ask again", async () => {
    const { deps, calls } = chosenDeps([], ["/chosen/claude"]);
    startProvenanceProbes(deps);
    await provenanceProbesSettled();
    expect(() => gatherProvenance(run(), { inContainer: false, claudeBin: "/chosen/claude" })).not.toThrow();
    await provenanceProbesSettled();
    expect(gatherProvenance(run(), { inContainer: false, claudeBin: "/chosen/claude" }).agents.claude).toBe("unknown");
    await provenanceProbesSettled();
    expect(calls.filter((c) => c === "/chosen/claude")).toHaveLength(1);
  });

  it("treats an empty chosen program as unknown and starts nothing", async () => {
    const { deps, calls } = chosenDeps();
    startProvenanceProbes(deps);
    await provenanceProbesSettled();
    const before = calls.length;
    expect(gatherProvenance(run(), { inContainer: false, claudeBin: "", codexBin: "" }).agents).toEqual({ claude: "unknown", codex: "unknown" });
    await provenanceProbesSettled();
    expect(calls).toHaveLength(before);
  });

  describe("with a real program", () => {
    let bins: string;
    const script = (name: string, body: string) => {
      const path = join(bins, name);
      writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return path;
    };
    beforeEach(() => {
      bins = mkdtempSync(join(tmpdir(), "provenance-bin-"));
    });
    afterEach(() => {
      rmSync(bins, { recursive: true, force: true });
    });
    /** Starts the probes with the real `run` (the variable that turns them off is taken away while they start). */
    const startReal = () => {
      const saved = process.env.FACTORY_NO_VERSION_PROBE;
      delete process.env.FACTORY_NO_VERSION_PROBE;
      try {
        startProvenanceProbes({ codexBin: () => join(bins, "missing-codex"), claudeBin: async () => join(bins, "missing-claude"), foundryDir: bins, readPackageVersion: () => "9.9.9" });
      } finally {
        if (saved === undefined) delete process.env.FACTORY_NO_VERSION_PROBE;
        else process.env.FACTORY_NO_VERSION_PROBE = saved;
      }
    };

    it("records the version a program prints, and stays unknown when it fails", async () => {
      const good = script("good", 'echo "codex-cli 7.8.9"');
      const bad = script("bad", "echo boom >&2; exit 1");
      startReal();
      await provenanceProbesSettled();
      gatherProvenance(run(), { inContainer: false, codexBin: good, claudeBin: bad });
      await provenanceProbesSettled();
      expect(gatherProvenance(run(), { inContainer: false, codexBin: good, claudeBin: bad }).agents).toEqual({ claude: "unknown", codex: "7.8.9" });
    });

    it("does not pass a credential variable to the probed program", async () => {
      const probe = script("probe", 'if [ -z "${CREDENTIALS_DIRECTORY+x}" ]; then echo "codex-cli 1.2.3"; else echo "codex-cli 9.9.9"; fi');
      const saved = process.env.CREDENTIALS_DIRECTORY;
      process.env.CREDENTIALS_DIRECTORY = "/example/invalid";
      try {
        startReal();
        await provenanceProbesSettled();
        gatherProvenance(run(), { inContainer: false, codexBin: probe });
        await provenanceProbesSettled();
        expect(gatherProvenance(run(), { inContainer: false, codexBin: probe }).agents.codex).toBe("1.2.3");
      } finally {
        if (saved === undefined) delete process.env.CREDENTIALS_DIRECTORY;
        else process.env.CREDENTIALS_DIRECTORY = saved;
      }
    });
  });

  it("asks a relative chosen program from the run's workspace: two workspaces with the same path are two programs", async () => {
    const wsA = join(tmp, "ws-a");
    const wsB = join(tmp, "ws-b");
    const asked: string[] = [];
    const { deps } = fakeDeps();
    const base = deps.run!;
    deps.run = async (bin, args, cwd) => {
      if (bin.startsWith(wsA)) {
        asked.push(bin);
        return "codex-cli 1.0.0";
      }
      if (bin.startsWith(wsB)) {
        asked.push(bin);
        return "codex-cli 2.0.0";
      }
      return base(bin, args, cwd);
    };
    startProvenanceProbes(deps);
    await provenanceProbesSettled();
    gatherProvenance(run(), { inContainer: false, codexBin: "./bin/codex", cwd: wsA });
    gatherProvenance(run(), { inContainer: false, codexBin: "./bin/codex", cwd: wsB });
    await provenanceProbesSettled();
    expect(gatherProvenance(run(), { inContainer: false, codexBin: "./bin/codex", cwd: wsA }).agents.codex).toBe("1.0.0");
    expect(gatherProvenance(run(), { inContainer: false, codexBin: "./bin/codex", cwd: wsB }).agents.codex).toBe("2.0.0");
    expect(asked.sort()).toEqual([join(wsA, "bin", "codex"), join(wsB, "bin", "codex")].sort());
  });

  it("gives unknown, and asks nothing, for a relative chosen program when the run's workspace is not known", async () => {
    const { deps, calls } = fakeDeps();
    startProvenanceProbes(deps);
    await provenanceProbesSettled();
    const before = calls.length;
    expect(gatherProvenance(run(), { inContainer: false, codexBin: "./bin/codex" }).agents.codex).toBe("unknown");
    await provenanceProbesSettled();
    expect(calls).toHaveLength(before);
  });

  it("reads the package version once", () => {
    expect(foundryVersion()).toMatch(/^\d+\.\d+\.\d+/);
    expect(foundryVersion()).toBe(foundryVersion());
  });
});

describe("the flow, the policy packs, the blocks and the skill locks", () => {
  /** Runs one block scan of the repository to its end. */
  const scanned = async (deps?: Partial<BlockScanDeps>) => {
    startBlockProvenance(repo, deps ? { deps } : {});
    await provenanceProbesSettled();
  };
  const blocks = () => gatherProvenance(run(), { inContainer: false }).blocks;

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

  it("lists a block whose steps are all steps of the flow, with the hash of its file", async () => {
    blockFile("mine.yaml", BLOCK());
    await scanned();
    expect(blocks()).toEqual([{ id: "mine", sha256: sha256Hex(BLOCK()) }]);
  });

  it("leaves out a block that has one step changed (same id and type) or one step missing", async () => {
    blockFile("changed.yaml", BLOCK("echo changed"));
    blockFile("longer.yaml", `${BLOCK()}  - {id: three, type: shell, run: "echo three"}\n`);
    await scanned();
    expect(blocks()).toEqual([]);
  });

  it("lists a link, a pipe and a too large file as unknown, and leaves out what is not a block", async () => {
    blockFile("real.yaml", BLOCK());
    symlinkSync(join(repo, ".claude-factory", "blocks", "real.yaml"), join(repo, ".claude-factory", "blocks", "link.yaml"));
    execFileSync("mkfifo", [join(repo, ".claude-factory", "blocks", "pipe.yaml")]);
    blockFile("big.yaml", `${BLOCK()}# ${"x".repeat(300 * 1024)}\n`);
    blockFile("junk.yaml", "not: a block");
    blockFile("note.txt", BLOCK());
    blockFile("-bad.yaml", BLOCK());
    await scanned();
    expect(blocks()).toEqual([
      { id: "big", sha256: "unknown" }, { id: "link", sha256: "unknown" }, { id: "pipe", sha256: "unknown" }, { id: "real", sha256: sha256Hex(BLOCK()) },
    ]);
  });

  it("lets a block of the repository hide a built-in block of the same id", async () => {
    // the built-in `ci` block does not match this flow, and neither does the repository's block of that name
    blockFile("ci.yaml", BLOCK("echo changed"));
    await scanned();
    expect(blocks()).toEqual([]);
  });

  it("is unknown before a scan has finished, at once and without waiting, and [] for a flow without steps", async () => {
    blockFile("mine.yaml", BLOCK());
    expect(blocks()).toBe("unknown"); // no scan started
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    startBlockProvenance(repo, { deps: { readPlain: async (p, m) => { await gate; return readPlainBytesAsync(p, m); } } });
    expect(blocks()).toBe("unknown");
    release();
    await provenanceProbesSettled();
    expect(blocks()).toEqual([{ id: "mine", sha256: sha256Hex(BLOCK()) }]);
    expect(gatherProvenance(run({ flowDef: { name: "x" } as unknown as ProvenanceRun["flowDef"] }), { inContainer: false }).blocks).toEqual([]);
  });

  it("lists a block that cannot be read, or that vanishes after it was listed, as unknown, and does not reuse that scan", async () => {
    blockFile("mine.yaml", BLOCK());
    blockFile("gone.yaml", BLOCK());
    await scanned({ readPlain: async (p, m) => {
      if (p.endsWith("mine.yaml")) throw Object.assign(new Error("io"), { code: "EIO" });
      return p.endsWith("gone.yaml") ? undefined : readPlainBytesAsync(p, m);
    } });
    expect(blocks()).toEqual([{ id: "gone", sha256: "unknown" }, { id: "mine", sha256: "unknown" }]);
    const reads: string[] = [];
    await scanned({ readPlain: async (p, m) => { if (p.startsWith(repo)) reads.push(p); return readPlainBytesAsync(p, m); } }); // the folder did not change: still read again
    expect(reads).toHaveLength(2);
    expect(blocks()).toEqual([{ id: "gone", sha256: sha256Hex(BLOCK()) }, { id: "mine", sha256: sha256Hex(BLOCK()) }]);
  });

  it("stops at the total byte cap, also when a file grew after it was listed", async () => {
    blockFile("a.yaml", BLOCK());
    blockFile("b.yaml", BLOCK());
    await scanned({ totalMaxBytes: BLOCK().length + 5 });
    // the built-in blocks come after the repository's and are past the cap
    const mine = (blocks() as { id: string; sha256: string }[]).filter((b) => b.id === "a" || b.id === "b");
    expect(mine).toEqual([{ id: "a", sha256: sha256Hex(BLOCK()) }, { id: "b", sha256: "unknown" }]);
    // the cap is given to the reader, so a file that is bigger than when it was looked at is refused before it is read
    const asked: number[] = [];
    blockFile("c.txt", "changes the state of the folder, so that the next scan reads again");
    await scanned({ totalMaxBytes: 1000, readPlain: async (p, m) => { asked.push(m); return readPlainBytesAsync(p, m); } });
    expect(asked[0]).toBe(1000);
    expect(asked[1]).toBe(1000 - BLOCK().length);
  });

  it("makes blocks unknown for a folder with more than 200 entries, but not with exactly 200", async () => {
    for (let i = 0; i < 201; i++) blockFile(`n${String(i).padStart(3, "0")}.txt`, "x");
    await scanned();
    expect(blocks()).toBe("unknown");
    rmSync(join(repo, ".claude-factory", "blocks", "n000.txt"));
    blockFile("mine.yaml", BLOCK());
    rmSync(join(repo, ".claude-factory", "blocks", "n001.txt"));
    await scanned();
    expect(blocks()).toEqual([{ id: "mine", sha256: sha256Hex(BLOCK()) }]);
  });

  it("makes blocks unknown for a folder that cannot be read, and skips one that is missing or not a folder", async () => {
    await scanned({ listDir: async (dir) => { if (dir.startsWith(repo)) throw Object.assign(new Error("no"), { code: "EACCES" }); return []; } });
    expect(blocks()).toBe("unknown");
    await scanned({ listDir: async (dir) => { if (dir.startsWith(repo)) throw Object.assign(new Error("no"), { code: "ENOTDIR" }); return []; } });
    expect(blocks()).toEqual([]);
  });

  it("gives a job that never ends up at its deadline, does not keep its result, and starts no second one while it runs", async () => {
    let lists = 0;
    startBlockProvenance(repo, { deps: { deadlineMs: 20, listDir: () => { lists++; return new Promise<string[]>(() => undefined); } } });
    expect(blocks()).toBe("unknown");
    await provenanceProbesSettled(); // resolves at the deadline
    expect(blocks()).toBe("unknown");
    startBlockProvenance(repo, { deps: { listDir: () => { lists++; return new Promise<string[]>(() => undefined); } } });
    startBlockProvenance(repo);
    await provenanceProbesSettled();
    expect(lists).toBe(1); // the work of the first job has not ended: nothing piles up behind it
    resetProvenanceProbes(); // drops it
    blockFile("mine.yaml", BLOCK());
    await scanned();
    expect(blocks()).toEqual([{ id: "mine", sha256: sha256Hex(BLOCK()) }]);
  });

  it("reads no file for an unchanged folder, and reads a changed one again", async () => {
    blockFile("mine.yaml", BLOCK());
    const reads: string[] = [];
    const all: string[] = [];
    const counting: Partial<BlockScanDeps> = { readPlain: async (p, m) => { all.push(p); if (p.startsWith(repo)) reads.push(p); return readPlainBytesAsync(p, m); } };
    await scanned(counting);
    expect(blocks()).toEqual([{ id: "mine", sha256: sha256Hex(BLOCK()) }]);
    const first = all.length;
    await scanned(counting);
    await scanned(counting);
    expect(all).toHaveLength(first); // no file of any folder was read again
    expect(reads).toHaveLength(1);
    blockFile("mine.yaml", BLOCK("echo changed twice"));
    await scanned(counting);
    expect(reads).toHaveLength(2);
    expect(blocks()).toEqual([]); // its steps are no longer the flow's
  });

  it("keeps at most 32 repositories, drops the oldest, and never drops one whose work runs", async () => {
    const counting: Partial<BlockScanDeps> = { listDir: async () => { throw Object.assign(new Error("none"), { code: "ENOENT" }); } };
    for (let i = 0; i <= 32; i++) {
      startBlockProvenance(join(tmp, `r${i}`), { deps: counting });
      await provenanceProbesSettled();
    }
    expect(gatherProvenance(run({ repo: join(tmp, "r0") }), { inContainer: false }).blocks).toBe("unknown");
    expect(Array.isArray(gatherProvenance(run({ repo: join(tmp, "r32") }), { inContainer: false }).blocks)).toBe(true);
    expect(Array.isArray(gatherProvenance(run({ repo: join(tmp, "r1") }), { inContainer: false }).blocks)).toBe(true);
  });

  it("gives unknown, not a cached list of older blocks, when a refresh cannot start because every scan slot is busy", async () => {
    blockFile("mine.yaml", BLOCK());
    await scanned();
    expect(blocks()).toEqual([{ id: "mine", sha256: sha256Hex(BLOCK()) }]);
    blockFile("mine.yaml", `${BLOCK()}# changed after the scan\n`); // same steps, other bytes: the old hash is no longer right
    // eight scans that never finish their folder reads fill every slot; they publish at their deadline but keep running
    const stuck = (dir: string) => startBlockProvenance(join(tmp, dir), { deps: { deadlineMs: 20, listDir: () => new Promise<string[]>(() => undefined) } });
    for (let i = 0; i < 8; i++) stuck(`stuck${i}`);
    await provenanceProbesSettled();
    startBlockProvenance(repo); // no slot: the refresh does not start
    expect(blocks()).toBe("unknown");
    expect(blocks()).not.toEqual([{ id: "mine", sha256: sha256Hex(BLOCK()) }]);
  });

  it("does not let a scan that ended late overwrite a newer result", async () => {
    blockFile("mine.yaml", BLOCK());
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    startBlockProvenance(repo, { deps: { readPlain: async () => { await gate; return Buffer.from("name: x\nsteps: []\n"); } } });
    resetProvenanceProbes();
    await scanned();
    release();
    await new Promise((r) => setImmediate(r));
    expect(blocks()).toEqual([{ id: "mine", sha256: sha256Hex(BLOCK()) }]);
  });

  it("reads a plain file without blocking, and refuses a link, a pipe and a file that is too large", async () => {
    const dir = join(repo, ".claude-factory", "blocks");
    blockFile("f.yaml", "hello");
    symlinkSync(join(dir, "f.yaml"), join(dir, "l.yaml"));
    execFileSync("mkfifo", [join(dir, "p.yaml")]);
    expect((await readPlainBytesAsync(join(dir, "f.yaml"), 100))?.toString()).toBe("hello");
    expect(await readPlainBytesAsync(join(dir, "missing.yaml"))).toBeUndefined();
    await expect(readPlainBytesAsync(join(dir, "l.yaml"))).rejects.toThrow();
    await expect(readPlainBytesAsync(join(dir, "p.yaml"))).rejects.toThrow("not a plain file");
    await expect(readPlainBytesAsync(join(dir, "f.yaml"), 4)).rejects.toThrow("too large");
    await expect(readPlainBytesAsync(dir)).rejects.toThrow("not a plain file");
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
