/**
 * A read-only model call straight to the Anthropic Messages API or the OpenAI Chat Completions API (#1627). The model
 * can only read the files the caller allows (api-tools.ts). `runApi` never throws; its error texts are written for the
 * checks of agents/targets.ts and errors.ts. The key only goes into the request headers.
 */
import { isLoopbackHost } from "../mail/smtp.js";
import { reportedModelOf } from "../evidence/identity.js";
import { API_TOOLS, runTool } from "./api-tools.js";
import { timedOutError } from "./slot-waits.js";

export type ApiKind = "anthropic" | "openai";

export interface ApiRunOptions {
  kind: ApiKind;
  apiKey: string;
  model: string;
  prompt: string;
  systemPrompt?: string;
  cwd: string;
  /** The only files the model can read, relative to `cwd`. */
  files: ReadonlySet<string>;
  contextLimitTokens: number;
  /** `https`, or `http` to this computer. */
  baseUrl?: string;
  /** The variable the key came from, named in a sign-in error. */
  keyVariable?: string;
  maxTurns?: number;
  maxFileBytes?: number;
  /** The most bytes of one answer that are read; a longer one is refused. */
  maxResponseBytes?: number;
  /** Anthropic only. */
  maxOutputTokens?: number;
  /** For the whole run, all turns. */
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (msg: string) => void;
  /** Checks what a file the model reads gives it before it goes into the conversation. Throwing stops the call (tokens so far are kept). */
  review?: (text: string) => Promise<string>;
}

export interface ApiResult {
  ok: boolean;
  output: string;
  error?: string;
  inputTokens: number;
  outputTokens: number;
  /** Part of `inputTokens` the service read from its cache. */
  cachedInputTokens: number;
  filesRead: string[];
  /** The number of requests made. */
  numTurns: number;
  /** The model id the service answered with (its `model` field), when it is a model label (#2109). May differ from the requested alias. */
  reportedModel?: string;
}

export const DEFAULT_BASE_URLS: Record<ApiKind, string> = { anthropic: "https://api.anthropic.com/v1", openai: "https://api.openai.com/v1" };
export const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_TURNS = 30;
const DEFAULT_MAX_FILE_BYTES = 256_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** The longest delay a timer takes. */
const MAX_TIMER_MS = 2_147_483_647;
const KEY_VARIABLES: Record<ApiKind, string> = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" };
const NAMES: Record<ApiKind, string> = { anthropic: "Anthropic", openai: "OpenAI" };
const TOO_LARGE_BODY_RE = /prompt is too long|context[ _]length|maximum context|too many tokens/i;

export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 3);
}

export function tooLargeMessage(model: string, tokens: number, limit: number): string {
  return `too large for ${model}: about ${tokens} tokens, the limit is ${limit}`;
}

export const isTooLarge = (e?: string): boolean => /^too large for /.test(e ?? "");

/** Every occurrence of the key, however short, also as it looks inside JSON. */
function redact(text: string, key: string): string {
  if (!key) return text;
  return text.replaceAll(key, "[key]").replaceAll(JSON.stringify(key).slice(1, -1), "[key]");
}

const record = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function parseJson(body: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch {
    return { ok: false };
  }
}

/** The provider's own words. Redacted before the caller shortens them, so a cut cannot leave part of a key. */
function providerMessage(body: string, key: string): string {
  const parsed = parseJson(body);
  const json = parsed.ok ? record(parsed.value) : {};
  const message = text(record(json.error).message) || text(json.error) || text(json.message) || body;
  return redact(message, key).trim();
}

export function describeHttpError(
  status: number,
  body: string,
  o: { kind: ApiKind; model: string; keyVariable: string; apiKey: string; tokens: number; limit: number },
): string {
  const api = `the ${NAMES[o.kind]} API`;
  if (status === 401 || status === 403) return `invalid api key (HTTP ${status}): set ${o.keyVariable} to a valid ${NAMES[o.kind]} API key`;
  const said = providerMessage(body, o.apiKey);
  const message = said.slice(0, 300);
  if (status === 429) return `rate limit (HTTP 429): too many requests to ${api} — ${message}`;
  if ([500, 502, 503, 504, 529].includes(status)) return `service unavailable (HTTP ${status}) at ${api} — ${message}`;
  if ((status === 400 || status === 413) && TOO_LARGE_BODY_RE.test(body)) {
    return `${tooLargeMessage(o.model, o.tokens, o.limit)} (${said.slice(0, 200)})`;
  }
  return `${api} answered HTTP ${status}: ${message}`;
}

interface ToolCall {
  id: string;
  name: string;
  input: unknown;
  /** The arguments were not JSON. */
  badInput?: boolean;
}

interface Turn {
  text: string;
  calls: ToolCall[];
  cutOff: boolean;
  /** The model's message, to send back with the tool results. */
  assistant: unknown;
}

interface Usage {
  input: number;
  output: number;
  cached: number;
}

interface ToolResult {
  id: string;
  content: string;
  isError: boolean;
}

/** What differs between the two providers. */
interface Adapter {
  path: string;
  headers: Record<string, string>;
  start(prompt: string): unknown[];
  body(messages: unknown[]): unknown;
  usage(json: unknown): Usage;
  /** Undefined when the answer does not have the provider's form. */
  parse(json: unknown): Turn | undefined;
  toolResults(results: ToolResult[]): unknown[];
}

function anthropicAdapter(o: ApiRunOptions, key: string): Adapter {
  return {
    path: "/messages",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
    start: (prompt) => [{ role: "user", content: prompt }],
    body: (messages) => ({
      model: o.model,
      max_tokens: o.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      ...(o.systemPrompt ? { system: o.systemPrompt } : {}),
      messages,
      tools: API_TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema })),
    }),
    usage: (json) => {
      const u = record(record(json).usage);
      const cached = count(u.cache_read_input_tokens);
      return { input: count(u.input_tokens) + cached + count(u.cache_creation_input_tokens), output: count(u.output_tokens), cached };
    },
    parse: (json) => {
      const answer = record(json);
      if (!Array.isArray(answer.content)) return undefined;
      const blocks = list(answer.content).map(record);
      const calls = blocks.filter((b) => b.type === "tool_use").map((b) => ({ id: text(b.id), name: text(b.name), input: b.input }));
      if (calls.some((c) => !c.id || !c.name)) return undefined;
      return {
        text: blocks.filter((b) => b.type === "text").map((b) => text(b.text)).join(""),
        calls,
        cutOff: answer.stop_reason === "max_tokens" || answer.stop_reason === "model_context_window_exceeded",
        assistant: { role: "assistant", content: answer.content },
      };
    },
    toolResults: (results) => [
      { role: "user", content: results.map((r) => ({ type: "tool_result", tool_use_id: r.id, content: r.content, ...(r.isError ? { is_error: true } : {}) })) },
    ],
  };
}

function openaiAdapter(o: ApiRunOptions, key: string): Adapter {
  return {
    path: "/chat/completions",
    headers: { authorization: `Bearer ${key}` },
    start: (prompt) => [...(o.systemPrompt ? [{ role: "system", content: o.systemPrompt }] : []), { role: "user", content: prompt }],
    body: (messages) => ({
      model: o.model,
      messages,
      tools: API_TOOLS.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.schema } })),
    }),
    usage: (json) => {
      const u = record(record(json).usage);
      return { input: count(u.prompt_tokens), output: count(u.completion_tokens), cached: count(record(u.prompt_tokens_details).cached_tokens) };
    },
    parse: (json) => {
      const choice = record(list(record(json).choices)[0]);
      if (choice.message === null || typeof choice.message !== "object") return undefined;
      const message = record(choice.message);
      const raw = list(message.tool_calls);
      const calls = raw.map(record).map((c): ToolCall => {
        const fn = record(c.function);
        const args = parseJson(text(fn.arguments) || "{}");
        return { id: text(c.id), name: text(fn.name), input: args.ok ? args.value : undefined, ...(args.ok ? {} : { badInput: true }) };
      });
      if (calls.some((c) => !c.id || !c.name)) return undefined;
      return {
        text: text(message.content),
        calls,
        cutOff: choice.finish_reason === "length",
        assistant: { role: "assistant", content: message.content ?? null, ...(raw.length ? { tool_calls: raw } : {}) },
      };
    },
    toolResults: (results) => results.map((r) => ({ role: "tool", tool_call_id: r.id, content: r.isError ? `error: ${r.content}` : r.content })),
  };
}

/** The body as text, read at most `cap` bytes. A longer body is cancelled and gives undefined; a stalled one ends with the abort. */
async function readCapped(res: Response, cap: number): Promise<string | undefined> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  let part = await reader.read();
  while (!part.done) {
    total += part.value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(part.value);
    part = await reader.read();
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The address of the call, or undefined: the key and the conversation only go over https, or to this computer. */
function endpoint(base: string, path: string): string | undefined {
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return undefined;
  }
  const safe = url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname));
  if (!safe || url.username || url.password) return undefined;
  let prefix = url.pathname;
  while (prefix.endsWith("/")) prefix = prefix.slice(0, -1);
  url.pathname = `${prefix}${path}`;
  return url.href;
}

const positiveInt = (n: number): boolean => Number.isInteger(n) && n > 0;

function badOption(o: ApiRunOptions, key: string, keyVariable: string): string | undefined {
  if (!key) return `invalid api key (none given): set ${keyVariable}`;
  if (!o.model) return "no model is set for the API call";
  const numbers = {
    contextLimitTokens: o.contextLimitTokens,
    maxTurns: o.maxTurns ?? DEFAULT_MAX_TURNS,
    maxFileBytes: o.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    maxOutputTokens: o.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    maxResponseBytes: o.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
  };
  const wrong = Object.entries(numbers).find(([, n]) => !positiveInt(n));
  if (wrong) return `${wrong[0]} must be a positive whole number`;
  const time = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!(time > 0 && time <= MAX_TIMER_MS)) return `timeoutMs must be more than 0 and at most ${MAX_TIMER_MS}`;
  return undefined;
}

function networkError(e: unknown): string {
  const cause = record(record(e).cause);
  const why = text(cause.code) || text(cause.message) || (e instanceof Error ? e.message : String(e));
  return `network error: can't reach the API server (${why})`;
}

/** `work` settles, or the signal aborts first: a tool stuck in the file system does not hold the call back. Its own cleanup still runs. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((done, fail) => {
    const stopped = () => fail(new DOMException("the call was aborted", "AbortError"));
    if (signal.aborted) return stopped();
    const cleanup = () => signal.removeEventListener("abort", stopped);
    signal.addEventListener("abort", stopped, { once: true });
    work.then(
      (value) => {
        cleanup();
        done(value);
      },
      (e: unknown) => {
        cleanup();
        fail(e);
      },
    );
  });
}

export async function runApi(o: ApiRunOptions): Promise<ApiResult> {
  const key = o.apiKey?.trim() ?? "";
  const keyVariable = o.keyVariable ?? KEY_VARIABLES[o.kind];
  const api = `the ${NAMES[o.kind]} API`;
  const used: Usage = { input: 0, output: 0, cached: 0 };
  const read = new Set<string>();
  let numTurns = 0;
  let output = "";
  // the first model id the service answered with (#2109); the requested alias is not it
  let reportedModel: string | undefined;

  /** The one place a result is built, so every string of it is redacted. */
  const result = (error?: string): ApiResult => ({
    ok: error === undefined,
    output: redact(output, key),
    ...(error === undefined ? {} : { error: redact(error, key) }),
    inputTokens: used.input,
    outputTokens: used.output,
    cachedInputTokens: used.cached,
    filesRead: [...read].map((file) => redact(file, key)),
    numTurns,
    ...(reportedModel ? { reportedModel } : {}),
  });
  const progress = (line: string): void => o.onProgress?.(redact(line, key).slice(0, 200));

  const wrong = badOption(o, key, keyVariable);
  if (wrong) return result(wrong);
  const adapter = o.kind === "anthropic" ? anthropicAdapter(o, key) : openaiAdapter(o, key);
  const url = endpoint(o.baseUrl ?? DEFAULT_BASE_URLS[o.kind], adapter.path);
  if (!url) return result("the base URL of the API must be https, or http to this computer, without a user name or password");
  if (o.signal?.aborted) return result("cancelled");

  // by hand: AbortSignal.any is newer than the oldest Node.js this program supports
  const stop = new AbortController();
  let timedOut = false;
  const cancel = () => stop.abort();
  const timer = setTimeout(() => {
    if (stop.signal.aborted) return;
    timedOut = true;
    stop.abort();
  }, o.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  o.signal?.addEventListener("abort", cancel, { once: true });

  const maxTurns = o.maxTurns ?? DEFAULT_MAX_TURNS;
  const tools = { cwd: o.cwd, files: o.files, maxFileBytes: o.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES };
  const messages = adapter.start(o.prompt);
  try {
    for (let turn = 1; turn <= maxTurns; turn++) {
      stop.signal.throwIfAborted();
      const request = JSON.stringify(adapter.body(messages));
      const tokens = estimateTokens(request.length);
      // tool results grow the conversation, so every request is measured
      if (tokens > o.contextLimitTokens) return result(tooLargeMessage(o.model, tokens, o.contextLimitTokens));

      numTurns = turn;
      let status: number;
      let body: string;
      let oversized = false;
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...adapter.headers },
          body: request,
          redirect: "manual",
          signal: stop.signal,
        });
        if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
          await res.body?.cancel().catch(() => undefined);
          return result(`${api} answered with a redirect; it was not followed`);
        }
        status = res.status;
        const raw = await readCapped(res, o.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
        oversized = raw === undefined;
        body = raw ?? "";
      } catch (e) {
        if (stop.signal.aborted) throw e;
        return result(networkError(e));
      }
      if (status < 200 || status > 299) {
        return result(describeHttpError(status, body, { kind: o.kind, model: o.model, keyVariable, apiKey: key, tokens, limit: o.contextLimitTokens }));
      }
      if (oversized) return result(`${api} answer is larger than ${o.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES} bytes; it was not read`);

      const json = parseJson(body);
      if (!json.ok) return result(`${api} answered with something that is not JSON`);
      reportedModel ??= reportedModelOf(record(json.value).model);
      const usage = adapter.usage(json.value);
      used.input += usage.input;
      used.output += usage.output;
      used.cached += usage.cached;
      const answer = adapter.parse(json.value);
      if (!answer) return result(`${api} answered in an unexpected format`);
      output = answer.text;
      if (!answer.calls.length) {
        if (answer.cutOff) return result(`the answer of ${o.model} was cut off at the output limit`);
        if (!answer.text.trim()) return result(`${api} answered with no text and no tool call`);
        return result();
      }
      progress(`turn ${turn}: ${answer.calls.length} tool calls`);
      if (turn === maxTurns) break;

      const results: ToolResult[] = [];
      for (const call of answer.calls) {
        stop.signal.throwIfAborted();
        const done = call.badInput ? { ok: false as const, error: "the arguments are not valid JSON" } : await untilAborted(runTool(call.name, call.input, { ...tools, signal: stop.signal }), stop.signal);
        if (done.ok && "read" in done && done.read) {
          read.add(done.read);
          progress(`Read: ${done.read}`);
        } else if (done.ok) {
          progress(`List: ${text(record(call.input).dir) || "."}`);
        }
        let content = done.ok ? done.content : done.error;
        // a file the model reads is checked the same way as the context: every later request carries it
        if (done.ok && "read" in done && done.read && o.review) content = await o.review(content);
        results.push({ id: call.id, content, isError: !done.ok });
      }
      messages.push(answer.assistant, ...adapter.toolResults(results));
    }
    return result(`stopped after ${maxTurns} turns: the model still asked for tools (max_turns)`);
  } catch (e) {
    if (stop.signal.aborted) return result(timedOut ? timedOutError() : "cancelled");
    return result(e instanceof Error ? e.message : String(e));
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", cancel);
  }
}
