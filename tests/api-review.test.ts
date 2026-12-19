// test-budget: a few end-to-end cases of one run (runFlow, real git, a loopback server). Most of the time is loading the engine,
// which every such file does; the decisions are tested in api-review-decisions.test.ts.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";

// Fake values only: the sensitive pattern below is how the tests mark a "secret".
const KEY = "not-a-real-key-placeholder";
const SECRET = "SENTINEL-ABC";

interface Reply {
  status?: number;
  body: unknown;
}

const anthropic = (text: string): Reply => ({ body: { content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 100 } } });
const readTool = (path: string): Reply => ({ body: { content: [{ type: "tool_use", id: "t1", name: "read_file", input: { path } }], stop_reason: "tool_use", usage: { input_tokens: 500, output_tokens: 50 } } });
const openai = (text: string): Reply => ({ body: { choices: [{ message: { content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 100 } } });
const failed = (status: number, message = "no"): Reply => ({ status, body: { error: { message } } });

let dir: string;
let server: Server;
let url: string;
let replies: Reply[] = [];
let requests: { path: string; body: string }[] = [];
let count = 0;

const config = (over: Record<string, unknown> = {}): Config =>
  ConfigSchema.parse({
    protected_branches: [],
    help: { sensitive_patterns: [`${SECRET.slice(0, 9)}[A-Z]+`] },
    providers: {
      anthropic: { kind: "anthropic", base_url: url, api_key_env: "TEST_API_REVIEW_KEY", price: { input_per_mtok: 3, output_per_mtok: 15 } },
      openai: { kind: "openai", base_url: url, api_key_env: "TEST_API_REVIEW_KEY", price: { input_per_mtok: 1, output_per_mtok: 10 } },
    },
    roles: { reviewer: "api:anthropic:test-model" },
    ...over,
  });

/** A repository with one commit and one uncommitted change. */
function repo(files: Record<string, string> = { "added.txt": "added line\n" }): string {
  const cwd = join(dir, `repo-${++count}`);
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(cwd, "base.txt"), "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "start");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
  return cwd;
}

const FLOW = `name: t
workspace: inplace
steps:
  - id: review
    type: claude
    agent_role: reviewer
    permission_mode: dontAsk
    allowed_tools: [Read]
    prompt: Review the change.
    routes: [{ if: "^VERDICT: APPROVE\\\\s*$", goto: approved }]
  - { id: rejected, type: shell, run: "false" }
  - { id: approved, type: shell, run: "echo approved", jump_only: true }
`;

async function start(o: { config?: Config; files?: Record<string, string> } = {}) {
  const log: string[] = [];
  const run = await runFlow(parseFlow(FLOW), {
    config: o.config ?? config(),
    task: "x",
    repo: repo(o.files),
    runsDir: join(dir, "runs"),
    log: (m) => log.push(m),
  });
  const review = run.history.find((h) => h.id === "review");
  return { run, review, log: log.join("\n") };
}

/** Every file under a folder, as one text. */
const contents = (folder: string): string =>
  readdirSync(folder)
    .map((name) => join(folder, name))
    .map((path) => (statSync(path).isDirectory() ? contents(path) : readFileSync(path, "utf8")))
    .join("\n");

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "api-review-"));
  // neither agent program may be started: both write a marker
  const marker = join(dir, "agent.sh");
  writeFileSync(marker, `#!/bin/sh\ntouch '${join(dir, "agent-started")}'\nexit 1\n`);
  chmodSync(marker, 0o755);
  vi.stubEnv("FACTORY_CLAUDE_BIN", marker);
  vi.stubEnv("FACTORY_CODEX_BIN", marker);
  vi.stubEnv("FACTORY_TRANSIENT_RETRY_MS", "1");
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      requests.push({ path: req.url ?? "", body });
      const reply = replies.shift() ?? failed(400, "no reply left");
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

beforeEach(() => {
  replies = [];
  requests = [];
  vi.stubEnv("TEST_API_REVIEW_KEY", KEY);
});

afterEach(() => {
  expect(existsSync(join(dir, "agent-started"))).toBe(false);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(dir, { recursive: true, force: true });
});

describe("a run with an API reviewer", () => {
  it.each([
    ["anthropic", anthropic, "/v1/messages", "Anthropic"],
    ["openai", openai, "/v1/chat/completions", "OpenAI"],
  ] as const)("follows the approve route on %s", async (provider, reply, path, name) => {
    replies = [reply("Fine.\nVERDICT: APPROVE")];
    const { run, review, log } = await start({ config: config({ roles: { reviewer: `api:${provider}:test-model` } }) });
    expect(run.status, log).toBe("succeeded");
    expect(run.history.map((h) => h.id)).toEqual(["review", "approved"]);
    expect(review?.agent).toBe(`api:${provider}:test-model`);
    expect(review?.tokens).toMatchObject({ input: 1000, output: 100 });
    expect(review?.costUsd).toBeGreaterThan(0);
    expect(run.totalCostUsd).toBeCloseTo(review!.costUsd!);
    expect(log).toContain(`API review, no repository search — the diff and the files it asks for go to ${name}`);
    expect(requests.map((r) => r.path)).toEqual([path]);
    expect(requests[0]!.body).toContain("+added line");
  });

  it("keeps what a tool turn used when the key is then refused, with no fallback", async () => {
    replies = [readTool("base.txt"), failed(401)];
    const { run, review } = await start({ config: config({ router: { fallback: ["api:openai:test-model"] } }) });
    expect(run.status).toBe("failed");
    expect(review?.error).toContain("restart the server");
    expect(review?.tokens).toMatchObject({ input: 500, output: 50 });
    expect(run.totalCostUsd).toBeGreaterThan(0);
    expect(requests).toHaveLength(2);
  });

  it("tries again after a 503", async () => {
    replies = [failed(503), anthropic("VERDICT: APPROVE")];
    const { run } = await start();
    expect(run.status).toBe("succeeded");
    expect(requests).toHaveLength(2);
  });

  it("goes to the fallback on a 429 and stops the run when that is limited too", async () => {
    replies = [failed(429), failed(429)];
    const { run, review } = await start({ config: config({ router: { fallback: ["api:openai:other-model"] } }) });
    expect(run.status).toBe("stopped");
    expect(review?.limited).toBe(true);
    expect(review?.error).toContain("usage limit reached");
    expect(requests.map((r) => r.path)).toEqual(["/v1/messages", "/v1/chat/completions"]);
  });

  it("scrubs a file the model reads before a later request carries it", async () => {
    replies = [readTool("added.txt"), anthropic("VERDICT: APPROVE")];
    const { run } = await start({ files: { "added.txt": `value ${SECRET}-ONE here\n` } });
    expect(run.status).toBe("succeeded");
    expect(requests).toHaveLength(2);
    expect(requests[0]!.body).not.toContain(SECRET);
    expect(requests[1]!.body).not.toContain(SECRET);
    expect(requests[1]!.body).toContain("value");
  });

  it("never stores a key the service echoes", async () => {
    replies = [anthropic(`your key is ${KEY}\nVERDICT: APPROVE`)];
    const { run } = await start();
    expect(run.status).toBe("succeeded");
    expect(contents(run.runDir)).not.toContain(KEY);
  });
});
