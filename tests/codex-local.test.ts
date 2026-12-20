import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testSpec } from "../src/agents/health.js";
import { ConfigSchema } from "../src/config.js";
import { buildCodexArgs, codexHasFeature, codexLocalSupport, resetCodexFlagsCache, runCodex, type CodexRunOptions } from "../src/steps/codex.js";

const codexBin = resolve("tests/fixtures/fake-codex.mjs");
const FULL = { disable: true, ignoreConfig: true };
const NONE = { disable: false, ignoreConfig: false };
const HELP = "  --disable <FEATURE>\n  --ignore-user-config\n";
const base: CodexRunOptions = { prompt: "p", cwd: "/w", logFile: "/l", sandbox: "workspace-write" };
const count = (args: string[], x: string) => args.filter((a) => a === x).length;

beforeEach(() => {
  resetCodexFlagsCache();
  for (const k of ["FAKE_CODEX_NO_DISABLE", "FAKE_CODEX_NO_MULTI_AGENT", "FAKE_CODEX_NO_IGNORE_CONFIG", "FAKE_CODEX_PROBE_FILE"]) vi.stubEnv(k, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetCodexFlagsCache();
});

describe("buildCodexArgs for a local model", () => {
  it.each([["lmstudio", undefined], ["lmstudio", "T1"], ["ollama", undefined], ["ollama", "T1"]])("%s, resumed session %s, full CLI", (localProvider, resumeSessionId) => {
    const args = buildCodexArgs({ ...base, localProvider, resumeSessionId }, FULL);
    expect(args[args.indexOf("--disable") + 1]).toBe("multi_agent");
    expect(args).toEqual(expect.arrayContaining(["--disable", "--ignore-user-config", "features.apps=false", "features.plugins=false", `model_provider="${localProvider}"`]));
    expect(args).not.toContain("features.multi_agent=false");
    expect(args).not.toContain("mcp_servers={}");
    if (resumeSessionId) expect(args.slice(-2)).toEqual(["T1", "-"]);
  });

  it("uses the config setting when the CLI cannot do it or was not asked", () => {
    for (const cli of [NONE, undefined]) {
      const args = buildCodexArgs({ ...base, localProvider: "lmstudio" }, cli);
      expect(args).toEqual(expect.arrayContaining(["features.multi_agent=false", "features.apps=false", "features.plugins=false"]));
      expect(args).not.toContain("--disable");
      expect(args).not.toContain("--ignore-user-config");
    }
  });

  it("skips the config once for a reviewer, and not for a clean folder", () => {
    expect(count(buildCodexArgs({ ...base, localProvider: "ollama", reviewer: true }, FULL), "--ignore-user-config")).toBe(1);
    expect(count(buildCodexArgs({ ...base, localProvider: "ollama", ignoreUserConfig: true }, FULL), "--ignore-user-config")).toBe(1);
    expect(buildCodexArgs({ ...base, localProvider: "ollama", ignoreUserConfig: false }, FULL)).not.toContain("--ignore-user-config");
  });

  it("changes nothing for a cloud model", () => {
    for (const reviewer of [false, true]) for (const clean of [false, true]) for (const resumeSessionId of [undefined, "T1"]) {
      const o = { ...base, reviewer, clean, resumeSessionId };
      expect(buildCodexArgs(o, FULL)).toEqual(buildCodexArgs(o, NONE));
      expect(buildCodexArgs(o, FULL).join(" ")).not.toMatch(/--disable|features\.(apps|plugins|multi_agent)/);
    }
  });
});

describe("the checks of the CLI", () => {
  it("shares one pending call between two callers", async () => {
    const calls: string[] = [];
    const run = async (_b: string, a: string[]) => {
      calls.push(a.join(" "));
      return a[0] === "features" ? "multi_agent  stable  true\n" : HELP;
    };
    const both = await Promise.all([codexLocalSupport("s1", { run }), codexLocalSupport("s1", { run })]);
    expect(both).toEqual([FULL, FULL]);
    expect(calls).toEqual(["exec --help", "features list"]);
  });

  it("gives not supported when a check fails", async () => {
    const run = () => Promise.reject(new Error("timed out"));
    expect(await codexLocalSupport("s2", { run })).toEqual(NONE);
    expect(await codexHasFeature("s2", "multi_agent", { run })).toBe(false);
  });

  it("asks nothing for a run container", async () => {
    const run = vi.fn(() => HELP);
    expect(await codexLocalSupport("s3", { run, container: true })).toEqual(NONE);
    expect(run).not.toHaveBeenCalled();
  });

  it("does not take a longer option or feature name for the one asked", async () => {
    const run = (_b: string, a: string[]) => (a[0] === "features" ? "multi_agent_v2  beta  false\n" : "  --disable-foo\n");
    expect(await codexLocalSupport("s4", { run })).toEqual(NONE);
    expect(await codexHasFeature("s4", "multi_agent", { run })).toBe(false);
  });
});

describe("runCodex on a local model (fake codex)", () => {
  let tmp: string;
  let probes: string;
  let messages: string[];
  const run = (over: Partial<CodexRunOptions> = {}) =>
    runCodex({ prompt: "SHOWCODEXHOME", cwd: tmp, logFile: join(tmp, "log"), codexBin, sandbox: "read-only", localProvider: "lmstudio", env: { CODEX_HOME: tmp }, onProgress: (m) => messages.push(m), ...over });

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "cx-local-"));
    probes = join(tmp, "probes");
    messages = [];
    writeFileSync(join(tmp, "config.toml"), '[mcp_servers.mine]\ncommand = "example"\n');
    vi.stubEnv("FAKE_CODEX_PROBE_FILE", probes);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it.each([undefined, "T1"])("loads no MCP server and disables multi-agent (resumed session %s)", async (resumeSessionId) => {
    const r = await run({ resumeSessionId });
    expect(r.ok, r.error).toBe(true);
    expect(r.output).toContain("config=ignored mcp=-");
    expect(r.output).toContain("--disable multi_agent");
    expect(messages).toContain("local model: multi-agent, apps and plugins are off (--disable multi_agent)");
  });

  it.each(["FAKE_CODEX_NO_DISABLE", "FAKE_CODEX_NO_MULTI_AGENT"])("still runs with %s", async (name) => {
    vi.stubEnv(name, "1");
    const r = await run();
    expect(r.ok, r.error).toBe(true);
    expect(r.output).toContain("features.multi_agent=false");
    expect(r.output).not.toContain("--disable");
  });

  it("warns when the CLI cannot skip config.toml", async () => {
    vi.stubEnv("FAKE_CODEX_NO_IGNORE_CONFIG", "1");
    const r = await run();
    expect(r.ok, r.error).toBe(true);
    expect(r.output).toContain("config=read mcp=mine");
    expect(r.output).not.toContain("--ignore-user-config");
    expect(messages.join("\n")).toContain("its MCP servers may load");
  });

  it.each([undefined, "T1"])("asks and adds nothing for a cloud model (resumed session %s)", async (resumeSessionId) => {
    const r = await run({ localProvider: undefined, resumeSessionId });
    expect(r.ok, r.error).toBe(true);
    expect(r.output).toContain("config=read mcp=mine");
    expect(r.output).not.toMatch(/--disable|features\.(apps|plugins|multi_agent)/);
    expect(messages.join("\n")).not.toContain("local model");
    expect(existsSync(probes)).toBe(false);
  });

  it("does not start the session when cancelled during the check", async () => {
    const stop = new AbortController();
    const pending = run({ signal: stop.signal });
    stop.abort();
    expect(await pending).toMatchObject({ ok: false, error: "cancelled" });
    expect(readFileSync(probes, "utf8")).toContain("exec --help");
    expect(existsSync(join(tmp, "log"))).toBe(false);
  });

  it("is what Try a model uses", async () => {
    vi.stubEnv("FACTORY_CODEX_BIN", codexBin);
    vi.stubEnv("CODEX_HOME", tmp);
    const r = await testSpec("codex:lmstudio:m", ConfigSchema.parse({}));
    expect(r.ok, r.error).toBe(true);
    expect(r.output).toContain("--ignore-user-config");
    expect(r.output).toContain('model_provider="lmstudio"');
    expect(r.output).toContain("--disable multi_agent");
  });
});
