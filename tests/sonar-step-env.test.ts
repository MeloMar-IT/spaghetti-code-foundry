import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll,afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeSonar, type FakeSonar } from "./helpers/fake-sonar.js";
import type { RepoRecord } from "../src/auth/repos.js";
import { ConfigSchema, type Config } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { keepSonarRecord, noSonarEnv, readSonarRecords, sonarHoldAfter, sonarHoldBefore, sonarRecordsPath, sonarStepEnv, type SonarHoldDeps, type SonarStepDeps } from "../src/engine/sonar-step.js";
import { writeJsonFile, withAuthLock } from "../src/auth/store.js";
import { giveRunFiles, prepareRunFiles, takeRunFiles, type RunFilesState } from "../src/containers/run-files.js";
import { recordOutContent } from "../src/sonar-hold.js";
import { sonarProjectsPath } from "../src/sonar-project.js";
import { loadFlow, parseFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import type { SonarProjectView } from "../src/sonar-project.js";

// The grant of the SonarQube token (#1224). The unit cases inject the lookups; the last case runs a flow through the engine's own
// shell-step path (execute.ts) with a mocked shipped-flow check, a mocked project and a mocked token reader.
const TOKEN = "placeholder-token-value";
const mocks = vi.hoisted(() => ({
  shipped: false,
  rec: undefined as unknown,
  tokenReads: 0,
  ensures: 0,
}));
vi.mock("../src/engine/guards.js", async (original) => {
  const real = await original<typeof import("../src/engine/guards.js")>();
  return { ...real, isShippedFlow: (f: Pick<Flow, "name">) => mocks.shipped || real.isShippedFlow(f) };
});
vi.mock("../src/sonar.js", async (original) => ({
  ...(await original<typeof import("../src/sonar.js")>()),
  sonarTokenForScan: () => {
    mocks.tokenReads++;
    return "placeholder-token-value";
  },
}));
vi.mock("../src/sonar-project.js", async (original) => ({
  ...(await original<typeof import("../src/sonar-project.js")>()),
  ensureSonarProject: async (): Promise<SonarProjectView> => {
    mocks.ensures++;
    return { state: "created", key: "scf-repo-r1", at: "2026-01-01T00:00:00.000Z" };
  },
}));
vi.mock("../src/auth/repos.js", async (original) => ({
  ...(await original<typeof import("../src/auth/repos.js")>()),
  repoIdsOf: () => (mocks.rec ? ["r1"] : []),
  getRepo: () => mocks.rec,
}));

const config = (url?: string): Config => ConfigSchema.parse({ protected_branches: [], sonar: url ? { url } : {} });
const rec = (settings?: { sonar?: "on" | "off"; sonar_draft?: "on" }) => ({ id: "r1", url: "https://github.com/acme/app", method: "github-token", owner: "u1", settings }) as unknown as RepoRecord;
const created: SonarProjectView = { state: "created", key: "scf-repo-r1", at: "2026-01-01T00:00:00.000Z" };
const shipped = (): Flow => loadFlow("release-daily", mkdtempSync(join(tmpdir(), "scf-sonar-flow-"))).flow;

const calls = { ensure: 0, token: 0 };
const deps = (over: SonarStepDeps = {}): SonarStepDeps => ({
  isShipped: () => true,
  record: () => rec(),
  ensure: async () => {
    calls.ensure++;
    return created;
  },
  token: () => {
    calls.token++;
    return TOKEN;
  },
  ...over,
});
const summary = { vars: { github_repo: "acme/app" }, owner: "u1" };
const step = { id: "sonar_scan", type: "shell" } as const;
const run = (o: { step?: { id: string; type: "shell" | "claude" }; depth?: number; url?: string; flow?: Flow; d?: SonarStepDeps } = {}) =>
  sonarStepEnv(o.step ?? step, o.depth ?? 0, o.flow ?? ({ name: "release-daily" } as Flow), summary, config(o.url ?? "https://sonar.example.invalid"), undefined, deps(o.d));

beforeEach(() => {
  calls.ensure = 0;
  calls.token = 0;
  mocks.shipped = false;
  mocks.rec = undefined;
  mocks.tokenReads = 0;
  mocks.ensures = 0;
});

describe("sonarStepEnv: who gets the grant", () => {
  it("gives the token to the one step of the shipped flow", async () => {
    const e = await run();
    expect(e).toMatchObject({ FOUNDRY_SONAR: "on", FOUNDRY_SONAR_URL: "https://sonar.example.invalid", FOUNDRY_SONAR_PROJECT: "scf-repo-r1", FOUNDRY_SONAR_SCANNER: "docker", FOUNDRY_SONAR_TOKEN: TOKEN });
  });

  it("gives nothing to another step, a nested step, another flow, or a flow that is not the shipped one", async () => {
    for (const r of [
      await run({ step: { id: "contracts", type: "shell" } }),
      await run({ step: { id: "sonar_scan", type: "claude" } }),
      await run({ depth: 1 }),
      await run({ flow: { name: "issue-gitflow" } as Flow }),
      await run({ d: { isShipped: () => false } }),
    ]) {
      expect(r).toBeUndefined();
    }
    expect(calls).toEqual({ ensure: 0, token: 0 });
  });

  it("gives it to the new scan of the fix loop, under the same conditions", async () => {
    const again = { id: "sonar_fix_rescan", type: "shell" } as const;
    expect((await run({ step: again }))?.FOUNDRY_SONAR_TOKEN).toBe(TOKEN);
    for (const r of [
      await run({ step: { id: "sonar_fix_rescan", type: "claude" } }),
      await run({ step: again, depth: 1 }),
      await run({ step: again, flow: { name: "issue-gitflow" } as Flow }),
      await run({ step: again, d: { isShipped: () => false } }),
      await run({ step: { id: "sonar_fix_tests", type: "shell" } }),
    ]) {
      expect(r).toBeUndefined();
    }
  });

  it("takes every FOUNDRY_SONAR name out of an agent's environment", () => {
    const names = noSonarEnv({ FOUNDRY_SONAR_SCAN_MS: "1", PATH: "/bin" }, { FOUNDRY_SONAR_TOKEN: "x", FOUNDRY_SONAR: "on" });
    expect(Object.keys(names).sort()).toEqual(["FOUNDRY_SONAR", "FOUNDRY_SONAR_SCAN_MS", "FOUNDRY_SONAR_TOKEN"]);
    expect(Object.values(names).every((v) => v === undefined)).toBe(true);
  });

  it("refuses a modified flow of the same name even when it keeps the step text", async () => {
    const flow = shipped();
    const changed = parseFlow(JSON.stringify({ ...flow, description: "changed" }));
    const real = { record: () => rec(), ensure: async () => created, token: () => TOKEN };
    const r = await sonarStepEnv(step, 0, changed, summary, config("https://sonar.example.invalid"), undefined, real);
    expect(r).toBeUndefined();
  });
});

describe("sonarStepEnv: off, fail and on", () => {
  it("is off with no server, and then asks for nothing", async () => {
    const e = await run({ url: "" });
    expect(e?.FOUNDRY_SONAR).toBe("off");
    expect(e?.FOUNDRY_SONAR_TOKEN).toBe("");
    expect(calls).toEqual({ ensure: 0, token: 0 });
  });

  it("is off when the switch of the repository is off, or there is no record", async () => {
    const off = await run({ d: { record: () => rec({ sonar: "off" }) } });
    expect(off?.FOUNDRY_SONAR).toBe("off");
    const none = await run({ d: { record: () => undefined } });
    expect(none?.FOUNDRY_SONAR).toBe("off");
    expect(calls).toEqual({ ensure: 0, token: 0 });
  });

  it("fails with a fixed note when the project or the token is missing, or the lookup throws", async () => {
    expect((await run({ d: { ensure: async () => ({ state: "failed", key: "k", at: "x", message: "the server refused" }) } }))?.FOUNDRY_SONAR_NOTE).toBe("the server refused");
    expect((await run({ d: { ensure: async () => ({ state: "not-made" }) } }))?.FOUNDRY_SONAR).toBe("fail");
    const unverified = await run({ d: { ensure: async () => ({ state: "created", key: "k", at: "x", unverified: true }) } });
    expect(unverified?.FOUNDRY_SONAR).toBe("fail");
    expect(unverified?.FOUNDRY_SONAR_NOTE).toBe("the SonarQube project could not be checked");
    expect(unverified?.FOUNDRY_SONAR_TOKEN).toBe("");
    const noToken = await run({ d: { token: () => undefined } });
    expect(noToken?.FOUNDRY_SONAR).toBe("fail");
    expect(noToken?.FOUNDRY_SONAR_TOKEN).toBe("");
    const thrown = await run({ d: { ensure: () => Promise.reject(new Error(`boom ${TOKEN}`)) } });
    expect(thrown?.FOUNDRY_SONAR).toBe("fail");
    expect(JSON.stringify(thrown)).not.toContain("boom");
  });

  it("always sets every name", async () => {
    for (const e of [await run(), await run({ url: "" })]) {
      expect(Object.keys(e ?? {}).sort()).toEqual(
        ["FOUNDRY_SONAR", "FOUNDRY_SONAR_IMAGE", "FOUNDRY_SONAR_NOTE", "FOUNDRY_SONAR_PROJECT", "FOUNDRY_SONAR_SCANNER", "FOUNDRY_SONAR_TOKEN", "FOUNDRY_SONAR_URL"].sort(),
      );
    }
  });
});

describe("the engine's shell-step path", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "scf-sonar-engine-"));
    mkdirSync(join(tmp, "repo"));
    mkdirSync(join(tmp, "runs"));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const yaml = (name: string) => `
name: ${name}
workspace: empty
steps:
  - id: sonar_scan
    type: shell
    run: 'if [ -n "$FOUNDRY_SONAR_TOKEN" ]; then echo "token: yes"; else echo "token: no"; fi; echo "mode: $FOUNDRY_SONAR"'
  - id: after
    type: shell
    run: 'if [ -n "$FOUNDRY_SONAR_TOKEN" ]; then echo "token: yes"; else echo "token: no"; fi; echo "mode: $FOUNDRY_SONAR"'
`;
  const start = (name: string) =>
    runFlow(parseFlow(yaml(name)), { task: "t", repo: join(tmp, "repo"), runsDir: join(tmp, "runs"), vars: { github_repo: "acme/app" }, config: config("https://sonar.example.invalid") });

  it("gives the token to sonar_scan only, and to no step after it", async () => {
    mocks.shipped = true;
    mocks.rec = rec();
    const s = await start("release-daily");
    expect(s.status).toBe("succeeded");
    const out = Object.fromEntries(s.history.map((h) => [h.id, h.output ?? ""]));
    expect(out.sonar_scan).toContain("token: yes");
    expect(out.sonar_scan).toContain("mode: on");
    expect(out.after).toContain("token: no");
    expect(out.after).not.toContain("mode: on");
    expect(JSON.stringify(s.history)).not.toContain(TOKEN);
  });

  it("gives a Claude step and a Codex step no FOUNDRY_SONAR name, also not one of the server's environment", async () => {
    mocks.shipped = true;
    mocks.rec = rec();
    vi.stubEnv("FOUNDRY_SONAR_SCAN_MS", "1000");
    vi.stubEnv("FOUNDRY_SONAR_TOKEN", TOKEN);
    const flow = parseFlow(["name: release-daily", "workspace: empty", "steps:", "  - id: claude", "    type: claude", "    prompt: SHOWALLENV", "  - id: codex", "    type: claude", "    agent: codex", "    prompt: SHOWALLENV", ""].join("\n"));
    try {
      const s = await runFlow(flow, {
        task: "t",
        repo: join(tmp, "repo"),
        runsDir: join(tmp, "runs"),
        claudeBin: resolve("tests/fixtures/fake-claude.mjs"),
        codexBin: resolve("tests/fixtures/fake-codex.mjs"),
        vars: { github_repo: "acme/app" },
        config: config("https://sonar.example.invalid"),
      });
      expect(s.status).toBe("succeeded");
      for (const id of ["claude", "codex"]) {
        const out = s.history.find((h) => h.id === id)?.output ?? "";
        expect(out).toContain("env: ");
        expect(out).toContain("PATH");
        expect(out).not.toContain("FOUNDRY_SONAR");
      }
      expect(JSON.stringify(s.history)).not.toContain(TOKEN);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("gives nothing to a flow that is not the shipped one, and does not read the token", async () => {
    mocks.rec = rec();
    const s = await start("release-daily");
    expect(s.history.find((h) => h.id === "sonar_scan")?.output).toContain("token: no");
    expect(mocks.tokenReads).toBe(0);
    expect(mocks.ensures).toBe(0);
  });
});

describe("the engine, the real tool and a fake scanner", () => {
  // Engine (runFlow, the grant) → the shipped tool tools/sonar-scan → a fake sonar-scanner on PATH → the fake server. The sandbox
  // is not part of this chain: it needs macOS, so a person checks the sandboxed case on a Mac.
  let fake: FakeSonar;
  let tmp: string;
  let bin: string;
  beforeAll(async () => {
    fake = await startFakeSonar();
    tmp = mkdtempSync(join(tmpdir(), "scf-sonar-chain-"));
    bin = join(tmp, "bin");
    mkdirSync(join(tmp, "repo"));
    mkdirSync(join(tmp, "runs"));
    mkdirSync(bin);
    writeFileSync(join(bin, "sonar-scanner"), '#!/bin/sh\nmkdir -p .scannerwork && printf "ceTaskId=T1\\n" > .scannerwork/report-task.txt\n');
    chmodSync(join(bin, "sonar-scanner"), 0o755);
    // a fake git: the checkout's HEAD is the .head file of the folder (the tool asks git for it)
    writeFileSync(join(bin, "git"), '#!/bin/sh\ndir="$2"\nif [ "$3" = "status" ]; then exit 0; fi\nif [ "$4" = "--show-toplevel" ]; then printf \'%s\\n\' "$dir"; exit 0; fi\ncat "$dir/.head"\n');
    chmodSync(join(bin, "git"), 0o755);
  });
  afterAll(async () => {
    await fake.close();
    rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(() => {
    fake.reset();
    mocks.shipped = true;
    mocks.rec = rec();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("reports the scan in the run, writes sonar.md, and keeps the token out of the run", async () => {
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    fake.findings.BLOCKER = { issues: [{ key: "K-1", rule: "ts:S1", component: "p:a.ts", line: 1, message: "bad", impacts: [{ severity: "BLOCKER" }] }] };
    fake.findings.ALL = { total: 1, issues: [] };
    const flowYaml = [
      "name: release-daily",
      "workspace: empty",
      "steps:",
      "  - id: verify",
      "    type: shell",
      "    run: 'printf \"1234567890abcdef1234567890abcdef12345678\" > .head; echo \"CHECKS: yes\"; echo \"TESTED: 1234567890abcdef1234567890abcdef12345678\"'",
      "  - id: sonar_scan",
      "    type: shell",
      "    run: 'node \"$FACTORY_TOOLS/sonar-scan\" \"{{run.dir}}\"'",
      "",
    ].join("\n");
    const s = await runFlow(parseFlow(flowYaml), {
      task: "t",
      repo: join(tmp, "repo"),
      runsDir: join(tmp, "runs"),
      vars: { github_repo: "acme/app" },
      config: ConfigSchema.parse({ protected_branches: [], sonar: { url: fake.base, scanner: "local" } }),
    });
    expect(s.status).toBe("succeeded");
    const scanned = s.history.find((h) => h.id === "sonar_scan")?.output ?? "";
    expect(scanned).toContain("sonar: scanned — 1 open findings (Blocker 1, High 0, Medium 0, Low 0, Info 0)");
    const md = readFileSync(join(s.runDir, "sonar.md"), "utf8");
    expect(md).toContain("Blocker **1**");
    expect(md).toContain("bad");
    expect(JSON.stringify(s.history)).not.toContain(TOKEN);
    expect(md).not.toContain(TOKEN);
  });
});

// ── The release hold (#1536) ──
const sha = (c: string) => c.repeat(40);
const hashes = ["0123456789abcdef"];
const holdStep = { id: "sonar_draft", type: "shell" } as const;
const releaseFlow = { name: "release-daily" } as Flow;
const sonarConfig = () => config("https://sonar.example.invalid");

describe("sonarHoldBefore and sonarHoldAfter", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "scf-hold-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const stored = { commit: sha("a"), at: "2026-01-01T00:00:00.000Z", keys: hashes };
  const holdDeps = (over: SonarHoldDeps = {}): SonarHoldDeps => ({
    isShipped: () => true,
    record: () => rec({ sonar_draft: "on" }),
    identity: () => "project-1",
    readRecords: () => [stored],
    ...over,
  });
  const before = (o: { step?: { id: string; type: "shell" }; depth?: number; d?: SonarHoldDeps } = {}) =>
    sonarHoldBefore(o.step ?? holdStep, o.depth ?? 0, releaseFlow, summary, sonarConfig(), dir, undefined, holdDeps(o.d));
  const input = () => JSON.parse(readFileSync(join(dir, "sonar-records-in.json"), "utf8")) as { hold: boolean; records: unknown };

  it("gives the shipped step the switch and the records", () => {
    expect(before()).toEqual({ repoId: "r1", project: "project-1" });
    expect(input()).toEqual({ version: 1, hold: true, records: [stored] });
  });

  it("gives nothing to another step, a nested flow, a changed flow or a repository without SonarQube", () => {
    expect(before({ step: { id: "release_pr", type: "shell" } })).toBeUndefined();
    expect(before({ depth: 1 })).toBeUndefined();
    expect(before({ d: { isShipped: () => false } })).toBeUndefined();
    expect(before({ d: { record: () => rec({ sonar: "off" }) } })).toBeUndefined();
    expect(existsSync(join(dir, "sonar-records-in.json"))).toBe(false);
  });

  it("says that the records could not be read, and removes the record of an earlier attempt", () => {
    writeFileSync(join(dir, "sonar-record.json"), "old");
    before({
      d: {
        readRecords: () => {
          throw new Error("broken");
        },
      },
    });
    expect(input().records).toBeNull();
    expect(existsSync(join(dir, "sonar-record.json"))).toBe(false);
  });

  it("keeps a valid record only, and never throws", () => {
    const kept: unknown[] = [];
    const keep: SonarHoldDeps = { keepRecord: (...args) => void kept.push(args), now: () => new Date("2026-02-02T00:00:00.000Z") };
    const after = (content?: string, over: SonarHoldDeps = keep) => {
      if (content !== undefined) writeFileSync(join(dir, "sonar-record.json"), content);
      sonarHoldAfter({ repoId: "r1", project: "project-1" }, dir, undefined, over);
    };
    after();
    after("broken");
    after(" ".repeat(5 * 1024 * 1024));
    expect(kept).toEqual([]);
    after(recordOutContent(sha("b"), hashes, sha("a")));
    expect(kept).toEqual([["r1", "project-1", { commit: sha("b"), at: "2026-02-02T00:00:00.000Z", keys: hashes }, sha("a")]]);
    const full: SonarHoldDeps = {
      keepRecord: () => {
        throw new Error("disk full");
      },
    };
    expect(() => after(undefined, full)).not.toThrow();
  });

  it("stores records per project, and keeps the old file when a write fails", () => {
    const next = { commit: sha("c"), at: "2026-01-03T00:00:00.000Z", keys: hashes };
    keepSonarRecord("repo-store", "project-1", next, "");
    expect(readSonarRecords("repo-store", "project-1")).toEqual([next]);
    // the project was made again, or is on another server: the keys of the old records mean nothing
    expect(readSonarRecords("repo-store", "project-2")).toEqual([]);
    mkdirSync(join(`${sonarRecordsPath()}.tmp`, "x"), { recursive: true });
    try {
      expect(() => keepSonarRecord("repo-store", "project-1", { ...next, commit: sha("d") }, "")).toThrow();
    } finally {
      rmSync(`${sonarRecordsPath()}.tmp`, { recursive: true, force: true });
    }
    expect(readSonarRecords("repo-store", "project-1")).toEqual([next]);
    keepSonarRecord("repo-store", "project-2", next, "");
    expect(readSonarRecords("repo-store", "project-1")).toEqual([]);
  });

  it("passes large record files between a container and the server, both ways", () => {
    const state: RunFilesState = new Map();
    const box = prepareRunFiles(dir);
    const large = "x".repeat(3 * 1024 * 1024);
    writeFileSync(join(dir, "sonar-records-in.json"), large);
    giveRunFiles(dir, state);
    expect(statSync(join(box, "sonar-records-in.json")).size).toBe(large.length);
    writeFileSync(join(box, "sonar-record.json"), large);
    takeRunFiles(dir, state);
    expect(statSync(join(dir, "sonar-record.json")).size).toBe(large.length);
  });
});

describe("the engine, the real hold tool and the stored records", () => {
  let tmp: string, source: string;
  const git = (...args: string[]) => execFileSync("git", ["-C", source, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "scf-hold-chain-"));
    source = join(tmp, "source");
    mkdirSync(source);
    mkdirSync(join(tmp, "repo"));
    git("init", "-q");
    git("checkout", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "released");
    git("checkout", "-q", "-b", "develop");
    git("commit", "-q", "--allow-empty", "-m", "one");
    const made = { key: "scf-repo-r1", server: "https://sonar.example.invalid", state: "created", at: "2026-01-01T00:00:00.000Z" };
    withAuthLock(() => writeJsonFile(sonarProjectsPath(), { version: 1, projects: { r1: made } }));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  /** Stands in for verify and sonar_scan, then runs the real tool as the step sonar_draft. */
  const release = async (...keys: string[]) => {
    const findings = JSON.stringify(keys.map((key) => ({ key, severity: "High", rule: "ts:S1", path: "a.ts", line: 1, message: `finding ${key}` })));
    const scan = [
      `git clone -q -b develop '${source}' .`,
      "sha=$(git rev-parse HEAD)",
      ': > "{{run.dir}}/sonar.on"',
      `printf '{"version":1,"commit":"%s","findings":%s}' "$sha" '${findings}' > "{{run.dir}}/sonar-findings.json"`,
      'echo "TESTED: $sha"',
    ].join(" && ");
    const flow = parseFlow(
      JSON.stringify({
        name: "release-daily",
        workspace: "empty",
        vars: { main_branch: "main", develop_branch: "develop" },
        steps: [
          { id: "verify", type: "shell", run: scan },
          { id: "sonar_draft", type: "shell", run: 'node "$FACTORY_TOOLS/sonar-hold" "{{run.dir}}"' },
        ],
      }),
    );
    const s = await runFlow(flow, { task: "t", repo: join(tmp, "repo"), runsDir: join(tmp, "runs"), vars: { github_repo: "acme/app" }, config: sonarConfig() });
    expect(s.status).toBe("succeeded");
    return s.history.find((h) => h.id === "sonar_draft")?.output ?? "";
  };

  it("keeps the first scan's record, and holds a later release on what is new against it", async () => {
    mocks.shipped = true;
    mocks.rec = rec({ sonar_draft: "on" });
    expect(await release("K1")).toContain("SONAR HOLD: not held — no earlier record");
    // the release reaches main, and develop goes on
    git("branch", "-f", "main", "develop");
    git("commit", "-q", "--allow-empty", "-m", "two");
    expect(await release("K1", "K2")).toContain("SONAR HOLD: held — 1 new");
    // a second run says the same
    expect(await release("K1", "K2")).toContain("SONAR HOLD: held — 1 new");
  });
});
