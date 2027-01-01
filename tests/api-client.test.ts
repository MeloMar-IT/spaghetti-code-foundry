import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAuthError, isLimitError, isQuotaError, isTransientError } from "../src/agents/targets.js";
import { isTimedOut } from "../src/errors.js";
import { DEFAULT_TIMEOUT_MS, describeHttpError, estimateTokens, isTooLarge, runApi, type ApiKind, type ApiRunOptions } from "../src/steps/api.js";

const KEY = "fake-key-not-a-secret";
const OUTSIDE = "OUTSIDE-CONTENT";

interface Seen {
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}
type Handler = (res: ServerResponse, n: number) => void;

const servers: Server[] = [];
let base: string;
let cwd: string;

async function fakeApi(handler: Handler): Promise<{ url: string; seen: Seen[]; server: Server }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      seen.push({ url: req.url ?? "", headers: req.headers, body });
      handler(res, seen.length);
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`, seen, server };
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

const send = (res: ServerResponse, body: unknown, status = 200): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "api-client-"));
  cwd = join(base, "work");
  for (const dir of [cwd, join(base, "outside"), join(cwd, ".git")]) mkdirSync(dir);
  writeFileSync(join(cwd, "a.txt"), "content of a");
  writeFileSync(join(cwd, "big.txt"), "x".repeat(5000));
  writeFileSync(join(cwd, ".git", "config"), OUTSIDE);
  writeFileSync(join(base, "outside.txt"), OUTSIDE);
  writeFileSync(join(base, "outside", "file.txt"), OUTSIDE);
  symlinkSync(join(base, "outside.txt"), join(cwd, "link.txt"));
  symlinkSync(join(base, "outside"), join(cwd, "linked-dir"));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map(close));
  rmSync(base, { recursive: true, force: true });
});

describe("describeHttpError", () => {
  const o = { kind: "openai" as ApiKind, model: "m", keyVariable: "OPENAI_API_KEY", apiKey: KEY, tokens: 12, limit: 100 };

  it.each([401, 403])("%i is a sign-in error that names the variable", (status) => {
    const error = describeHttpError(status, "no", o);
    expect(isAuthError(error, "")).toBe(true);
    expect(error).toContain("set OPENAI_API_KEY");
  });

  it("429 is a limit", () => {
    const error = describeHttpError(429, "slow down", o);
    expect([isLimitError(error, ""), isQuotaError(error, "")]).toEqual([true, true]);
  });

  it.each([500, 502, 503, 504, 529])("%i is transient", (status) => {
    expect(isTransientError(describeHttpError(status, "down", o), "")).toBe(true);
  });

  it.each(["prompt is too long: 210000 tokens > 200000 maximum", '{"error":{"code":"context_length_exceeded","message":"no"}}'])("reads %s as too large", (body) => {
    const error = describeHttpError(400, body, o);
    expect(isTooLarge(error)).toBe(true);
    expect(error).toContain("too large for m: about 12 tokens, the limit is 100");
  });

  it("redacts before it shortens", () => {
    const error = describeHttpError(418, `${"y".repeat(295)}${KEY}`, o);
    expect(error).not.toContain("fake-");
    expect(error).toContain("[key]");
  });
});

/** The answers and request parts of one provider. */
const providers = {
  anthropic: {
    path: "/v1/messages",
    variable: "ANTHROPIC_API_KEY",
    keyHeader: (h: IncomingHttpHeaders) => [h["x-api-key"], h["anthropic-version"]],
    keyValues: [KEY, "2023-06-01"],
    calls: (calls: [string, unknown][]) => ({
      content: calls.map(([name, input], i) => ({ type: "tool_use", id: `c${i}`, name, input })),
      stop_reason: "tool_use",
      usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 1 },
    }),
    answer: (text: string, cut = false) => ({
      content: [{ type: "text", text }],
      stop_reason: cut ? "max_tokens" : "end_turn",
      usage: { input_tokens: 20, output_tokens: 5 },
    }),
    malformed: { content: [{}], stop_reason: "end_turn" },
    unnamedCall: { content: [{ type: "tool_use", id: "c1", input: {} }], stop_reason: "tool_use" },
    toolNames: (body: { tools: { name: string }[] }) => body.tools.map((t) => t.name),
    usage: { inputTokens: 34, outputTokens: 7, cachedInputTokens: 3 },
  },
  openai: {
    path: "/v1/chat/completions",
    variable: "OPENAI_API_KEY",
    keyHeader: (h: IncomingHttpHeaders) => [h.authorization],
    keyValues: [`Bearer ${KEY}`],
    calls: (calls: [string, unknown][]) => ({
      choices: [
        {
          message: { role: "assistant", content: null, tool_calls: calls.map(([name, input], i) => ({ id: `c${i}`, type: "function", function: { name, arguments: JSON.stringify(input) } })) },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 14, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 3 } },
    }),
    answer: (text: string, cut = false) => ({
      choices: [{ message: { role: "assistant", content: text }, finish_reason: cut ? "length" : "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 5 },
    }),
    malformed: { choices: [{ message: {} }] },
    unnamedCall: { choices: [{ message: { tool_calls: [{ id: "c1", type: "function", function: { arguments: "{}" } }] } }] },
    toolNames: (body: { tools: { function: { name: string } }[] }) => body.tools.map((t) => t.function.name),
    usage: { inputTokens: 34, outputTokens: 7, cachedInputTokens: 3 },
  },
};

describe.each(["anthropic", "openai"] as const)("runApi with %s", (kind) => {
  const p = providers[kind];
  const options = (url: string, extra: Partial<ApiRunOptions> = {}): ApiRunOptions => ({
    kind,
    apiKey: KEY,
    model: "test-model",
    prompt: "review this",
    systemPrompt: "be brief",
    cwd,
    files: new Set(["a.txt", "big.txt", "link.txt", "linked-dir/file.txt", ".git/config"]),
    contextLimitTokens: 100_000,
    baseUrl: url,
    ...extra,
  });

  it("runs a tool round trip and gives the final text", async () => {
    const api = await fakeApi((res, n) => send(res, n === 1 ? p.calls([["list_files", { dir: "" }], ["read_file", { path: "a.txt" }]]) : p.answer("looks good")));
    const lines: string[] = [];
    const result = await runApi(options(api.url, { onProgress: (line) => lines.push(line) }));
    expect(result).toEqual({ ok: true, output: "looks good", filesRead: ["a.txt"], numTurns: 2, ...p.usage });
    expect(api.seen[1]?.body).toContain("content of a");
    expect(api.seen[0]?.url).toBe(p.path);
    expect(p.keyHeader(api.seen[0]!.headers)).toEqual(p.keyValues);
    expect(p.toolNames(JSON.parse(api.seen[0]!.body))).toEqual(["read_file", "list_files"]);
    expect(lines).toEqual(["turn 1: 2 tool calls", "List: .", "Read: a.txt"]);
  });

  it("keeps the model id the service answered with, which differs from the requested alias (#2109)", async () => {
    const api = await fakeApi((res) => send(res, { ...p.answer("done"), model: "provider-model-2025-09-29" }));
    const result = await runApi(options(api.url));
    expect(result).toMatchObject({ ok: true, output: "done", reportedModel: "provider-model-2025-09-29" });
    expect(result.reportedModel).not.toBe("test-model");
  });

  it("leaves out a reported model that is not a model label (#2109)", async () => {
    const api = await fakeApi((res) => send(res, { ...p.answer("done"), model: "two words" }));
    const result = await runApi(options(api.url));
    expect(result.ok).toBe(true);
    expect(result).not.toHaveProperty("reportedModel");
  });

  it("refuses path escapes and sends no outside content", async () => {
    const calls = p.calls([
      ["read_file", { path: "../outside.txt" }],
      ["read_file", { path: ".git/config" }],
      ["read_file", { path: "link.txt" }],
      ["list_files", { dir: "linked-dir" }],
    ]);
    const api = await fakeApi((res, n) => send(res, n === 1 ? calls : p.answer("done")));
    const result = await runApi(options(api.url));
    expect(result).toMatchObject({ ok: true, filesRead: [] });
    expect(api.seen[1]?.body).toContain("is not allowed");
    expect(api.seen[1]?.body).toContain("may not be read");
    expect(api.seen.map((s) => s.body).join("")).not.toContain(OUTSIDE);
  });

  it("names the size of an oversized file", async () => {
    const api = await fakeApi((res, n) => send(res, n === 1 ? p.calls([["read_file", { path: "big.txt" }]]) : p.answer("done")));
    const result = await runApi(options(api.url, { maxFileBytes: 4000 }));
    expect(result.filesRead).toEqual([]);
    expect(api.seen[1]?.body).toContain("big.txt is 5000 bytes");
    expect(api.seen[1]?.body).not.toContain("xxxxxxxxxx");
  });

  it("refuses an oversized prompt and sends nothing", async () => {
    const api = await fakeApi((res) => send(res, p.answer("no")));
    const result = await runApi(options(api.url, { contextLimitTokens: 10 }));
    expect(result.error).toMatch(/^too large for test-model: about \d+ tokens, the limit is 10$/);
    expect(api.seen).toHaveLength(0);
    expect(estimateTokens(4)).toBe(2);
  });

  it("refuses the next request when tool results make it too large", async () => {
    const api = await fakeApi((res) => send(res, p.calls([["read_file", { path: "big.txt" }]])));
    const result = await runApi(options(api.url, { contextLimitTokens: 1000 }));
    expect(isTooLarge(result.error)).toBe(true);
    expect(api.seen).toHaveLength(1);
  });

  it.each([
    [401, (e: string) => isAuthError(e, "") && e.includes(p.variable)],
    [429, (e: string) => isLimitError(e, "") && isQuotaError(e, "")],
    [503, (e: string) => isTransientError(e, "")],
  ])("maps HTTP %i", async (status, recognised) => {
    const api = await fakeApi((res) => send(res, { error: { message: `refused ${KEY}` } }, status));
    const result = await runApi(options(api.url));
    expect(result.ok).toBe(false);
    expect(recognised(result.error ?? "")).toBe(true);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("reports a refused connection as transient", async () => {
    const api = await fakeApi((res) => send(res, {}));
    await close(api.server);
    const result = await runApi(options(api.url));
    expect(isTransientError(result.error, "")).toBe(true);
  });

  it("sends nothing over plain http to another computer", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const result = await runApi(options("http://example.invalid/v1"));
    expect(result.error).toContain("must be https");
    expect(spy).not.toHaveBeenCalled();
  });

  it("does not follow a redirect", async () => {
    const other = await fakeApi((res) => send(res, p.answer("no")));
    const api = await fakeApi((res) => res.writeHead(307, { location: other.url }).end());
    const result = await runApi(options(api.url));
    expect(result.error).toContain("redirect; it was not followed");
    expect(other.seen).toHaveLength(0);
  });

  it.each([
    ["never answers", () => undefined],
    ["stalls the body", (res: ServerResponse) => void res.writeHead(200).write("{")],
  ])("times out when the server %s", async (_name, handler: Handler) => {
    const api = await fakeApi(handler);
    const result = await runApi(options(api.url, { timeoutMs: 150 }));
    expect(isTimedOut(result.error)).toBe(true);
  });

  it("has one time limit for all turns", async () => {
    // a fake clock: the deadline is reached on purpose, after the second request has started and is held open
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let secondRequest!: () => void;
    const reached = new Promise<void>((done) => (secondRequest = done));
    const api = await fakeApi((res, n) => {
      if (n === 1) return send(res, p.calls([["read_file", { path: "a.txt" }]]));
      secondRequest();
      return undefined; // never answered
    });
    const pending = runApi(options(api.url, { timeoutMs: 500 }));
    await reached;
    vi.advanceTimersByTime(500);
    const result = await pending;
    expect(isTimedOut(result.error)).toBe(true);
    expect(result).toMatchObject({ numTurns: 2, filesRead: ["a.txt"] });
  });

  it.each(["malformed", "unnamedCall"] as const)("refuses an answer in the wrong shape (%s)", async (shape) => {
    const api = await fakeApi((res) => send(res, p[shape]));
    const result = await runApi(options(api.url));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/no text and no tool call|unexpected format/);
  });

  it("refuses a successful answer over the size limit", async () => {
    const api = await fakeApi((res) => send(res, p.answer("x".repeat(500))));
    const result = await runApi(options(api.url, { maxResponseBytes: 100 }));
    expect(result.ok).toBe(false);
    expect(result.error).toContain("larger than 100 bytes");
    expect(result.output).toBe("");
  });

  it("refuses an error answer over the size limit and keeps its class", async () => {
    const api = await fakeApi((res) => send(res, { error: { message: "y".repeat(500) } }, 429));
    const result = await runApi(options(api.url, { maxResponseBytes: 100 }));
    expect(isLimitError(result.error, "")).toBe(true);
  });

  it("has a time limit when none is given", async () => {
    const spy = vi.spyOn(globalThis, "setTimeout");
    const api = await fakeApi((res) => send(res, p.answer("ok")));
    await runApi(options(api.url));
    expect(spy.mock.calls.some((call) => call[1] === DEFAULT_TIMEOUT_MS)).toBe(true);
  });

  it("is cancelled by a signal, before and during a request", async () => {
    const stop = new AbortController();
    const api = await fakeApi(() => stop.abort());
    expect((await runApi(options(api.url, { signal: stop.signal }))).error).toBe("cancelled");
    expect(api.seen).toHaveLength(1);
    expect((await runApi(options(api.url, { signal: stop.signal }))).error).toBe("cancelled");
    expect(api.seen).toHaveLength(1);
  });

  it("stops after maxTurns", async () => {
    const api = await fakeApi((res) => send(res, p.calls([["read_file", { path: "a.txt" }]])));
    const result = await runApi(options(api.url, { maxTurns: 2 }));
    expect(result.error).toContain("2 turns");
    expect(api.seen).toHaveLength(2);
  });

  it.each([KEY, "k9z"])("never shows the key %s", async (key) => {
    writeFileSync(join(cwd, `${key}.txt`), "named after the key");
    const api = await fakeApi((res, n) => send(res, n === 1 ? p.calls([["read_file", { path: `${key}.txt` }], ["read_file", { path: key }]]) : p.answer(`the key is ${key}`)));
    const lines: string[] = [];
    const result = await runApi(options(api.url, { apiKey: key, files: new Set([`${key}.txt`]), onProgress: (line) => lines.push(line) }));
    expect(result).toMatchObject({ ok: true, filesRead: ["[key].txt"], output: "the key is [key]" });
    expect(lines).toContain("Read: [key].txt");
    expect(JSON.stringify([result, lines])).not.toContain(key);
  });

  it("fails on an answer cut off at the output limit", async () => {
    const api = await fakeApi((res) => send(res, p.answer("half", true)));
    const result = await runApi(options(api.url));
    expect(result).toMatchObject({ ok: false, output: "half", error: "the answer of test-model was cut off at the output limit" });
  });

  it("fails on an answer in another form", async () => {
    const api = await fakeApi((res) => send(res, "<html>"));
    expect((await runApi(options(api.url))).error).toContain("not JSON");
  });

  it("needs a key", async () => {
    const result = await runApi(options("https://example.invalid/v1", { apiKey: "" }));
    expect(isAuthError(result.error, "")).toBe(true);
    expect(result.error).toContain(p.variable);
  });
});
