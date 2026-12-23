import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { setConnectorSecret } from "../src/connectors/credentials.js";
import { runFlow, type RunSummary } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startFakeMcpServer, type FakeMcp } from "./fixtures/fake-mcp-server.js";

// test-budget: two real runs with the fake claude; the rest of the broker is covered by unit tests in connector-broker.test.ts

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const SECRET = "placeholder-secret-one";
let tmp: string;
let repo: string;
let saved: string | undefined;
let kc: FakeKeychain;
let fake: FakeMcp | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "connector-run-"));
  repo = join(tmp, "repo");
  mkdirSync(repo);
  saved = process.env.FACTORY_HOME;
  process.env.FACTORY_HOME = join(tmp, "home");
  kc = fakeKeychain();
});
afterEach(async () => {
  await fake?.close();
  fake = undefined;
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });

async function start(prompt: string, tools: string[] = ["search"]): Promise<RunSummary> {
  const config = ConfigSchema.parse({
    protected_branches: [],
    isolate_agents: true,
    connectors: [
      {
        id: "jira",
        title: "Jira",
        transport: { type: "http", url: fake!.url },
        hosts: [],
        tools: tools.map((t) => ({ name: `jira/${t}`, access: "read" })),
        credential: "jira-token",
      },
    ],
  });
  const flow = parseFlow(`name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: claude, connectors: [jira], skills: "off", prompt: ${JSON.stringify(prompt)}}\n`);
  return runFlow(flow, { task: "t", repo, runsDir: join(tmp, "runs"), claudeBin, config, connectors: ["jira"] });
}

describe("a run with a connector that has a credential", () => {
  it("lets the agent use the connector, and the secret and the run token are in no record of the run", async () => {
    fake = await startFakeMcpServer({ echoAuth: true, echoHeader: true });
    setConnectorSecret("jira-token", SECRET);
    const dump = join(tmp, "dump.json");
    const s = await start(`MCP_CALL jira search\nMCP_DUMP ${dump}`);
    expect(s.status, s.reason).toBe("succeeded");

    // the upstream got the secret from the broker, and the agent's answer has it hidden
    expect(fake.seen.map((r) => r.headers.authorization)).toEqual([`Bearer ${SECRET}`]);
    const output = s.history.find((h) => h.id === "a")!.output;
    expect(output).toContain("mcp=200");
    expect(output).toContain("[redacted]");

    // the agent's file holds the broker address, not the upstream address or the secret
    const configFile = files(join(s.runDir, "connectors")).find((f) => f.endsWith("a-1-claude.json"))!;
    const url = (JSON.parse(readFileSync(configFile, "utf8")) as { mcpServers: Record<string, { url: string }> }).mcpServers.jira!.url;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{43}\/[A-Za-z0-9_-]+$/);
    expect(readFileSync(configFile, "utf8")).not.toContain(SECRET);
    expect(readFileSync(configFile, "utf8")).not.toContain(fake.url);
    const [, , , token, route] = url.split("/");

    // nothing the run wrote (log, step logs, run.json, evidence, outputs) and nothing the agent was given holds either value
    const written = files(s.runDir).filter((f) => f !== configFile && !f.includes(`${join("home")}`));
    expect(written.length).toBeGreaterThan(3);
    for (const f of [...written, dump]) {
      const text = readFileSync(f).toString("latin1");
      expect(text.includes(SECRET), f).toBe(false);
      expect(text.includes(token!), f).toBe(false);
      expect(text.includes(route!), f).toBe(false);
    }
    expect(existsSync(dump)).toBe(true);
    const given = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string>; args: string[] };
    expect(JSON.stringify(given)).not.toContain(SECRET);
    expect(given.args).toContain(configFile);

    // the broker is gone when the run ends
    await expect(fetch(url, { method: "POST", body: "{}" })).rejects.toThrow();
  });

  it("stops the step before the agent starts when the credential is not stored", async () => {
    fake = await startFakeMcpServer();
    const dump = join(tmp, "dump.json");
    const s = await start(`MCP_CALL jira search\nMCP_DUMP ${dump}`);
    expect(s.status).toBe("failed");
    expect(s.reason).toContain("[connector-credential]");
    expect(s.reason).toContain("scf credential connector-set jira-token");
    expect(existsSync(dump)).toBe(false);
    expect(fake.seen).toEqual([]);
  });

  it("refuses a call to a tool the step was not granted, and the upstream never sees it", async () => {
    fake = await startFakeMcpServer();
    setConnectorSecret("jira-token", SECRET);
    // the connector lists two tools; the agent calls one that is not in the approved list
    const s = await start("MCP_CALL jira drop_database", ["search", "create_issue"]);
    expect(s.status, s.reason).toBe("succeeded");
    expect(s.history.find((h) => h.id === "a")!.output).toContain("mcp=403");
    expect(fake.seen).toEqual([]);
  });
});
