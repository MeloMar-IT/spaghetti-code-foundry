// The Copilot runner against the fake CLI (tests/fixtures/fake-copilot.mjs), and the stray variable that must stay away.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeProviderEnv, isAuthError, isLimitError, type Target } from "../src/agents/targets.js";
import { setCopilotToken } from "../src/auth/copilot-token.js";
import { tokenVarNames } from "../src/engine/isolation.js";
import {
  buildCopilotArgs,
  COPILOT_DEFAULT_TIMEOUT_MS,
  copilotTimeoutMs,
  COPILOT_PROMPT_MAX_BYTES,
  newCopilotState,
  readCopilotEvent,
  runCopilot,
  type CopilotRunOptions,
} from "../src/steps/copilot.js";
import { codexExecFlags, resetCodexFlagsCache } from "../src/steps/codex.js";
import { inheritedEnv } from "../src/steps/process.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const FAKE = resolve("tests/fixtures/fake-copilot.mjs");
// Built at run time, so this file holds no token-shaped string.
const TOKEN = "fake-" + "Cp4".repeat(10);
const STRAY = "stray-" + "Zz1".repeat(10);
const VARS = ["FACTORY_HOME", "FACTORY_COPILOT_BIN", "COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"];

let dir: string;
let kc: FakeKeychain;
let bin: string;
let started: string;
const saved: Record<string, string | undefined> = {};
let n = 0;

/** A `#!/bin/sh` program: the fake is not executable by itself. It notes each start in `started`. */
function program(name: string, body: string): string {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "copilot-step-"));
  started = join(dir, "started");
  bin = program("copilot", `echo run >> "${started}"\nexec "${process.execPath}" "${FAKE}" "$@"`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  for (const k of VARS) saved[k] = process.env[k];
  for (const k of VARS) delete process.env[k];
  process.env.FACTORY_HOME = join(dir, `data-${++n}`);
  process.env.FACTORY_COPILOT_BIN = bin;
  kc = fakeKeychain();
  rmSync(started, { force: true });
});
afterEach(() => {
  kc.remove();
  for (const k of VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const call = (prompt: string, more: Partial<CopilotRunOptions> = {}) =>
  runCopilot({ prompt, cwd: dir, logFile: join(dir, `step-${n}.log`), copilotHome: join(dir, `home-${n}`), write: false, ...more });
const signIn = (token = TOKEN) => setCopilotToken(token);

describe("runCopilot", () => {
  it("returns the final answer, the session id and the premium requests", async () => {
    signIn();
    const r = await call("SAY hello there");
    expect(r).toMatchObject({ ok: true, output: "hello there", premiumRequests: 1 });
    expect(r.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    const args = JSON.parse((await call("ARGS")).output) as string[];
    expect(args).toEqual(["--output-format=json", "--no-auto-update", "--disable-builtin-mcps", "--deny-tool", "write", "--deny-tool", "shell"]);
  });

  it("resumes a session in the same COPILOT_HOME", async () => {
    signIn();
    const first = await call("SAY one");
    const second = await call("go on", { resumeSessionId: first.sessionId });
    expect(second).toMatchObject({ ok: true, sessionId: first.sessionId, output: `resumed ${first.sessionId} after: SAY one` });
  });

  it("says when the session to resume is not there", async () => {
    signIn();
    const r = await call("go on", { resumeSessionId: "no-such-session" });
    expect(r).toMatchObject({ ok: false, noResult: true });
    expect(r.error).toContain("session no-such-session is not there");
  });

  it("refuses a bad resume id, a bad model name and a too long prompt before anything starts", async () => {
    signIn();
    expect((await call("hi", { resumeSessionId: "../x" })).error).toContain("session id");
    expect((await call("hi", { model: "a b" })).error).toContain("model name");
    expect((await call("x".repeat(COPILOT_PROMPT_MAX_BYTES + 1))).error).toContain("too long");
    expect(existsSync(started)).toBe(false);
  });

  it("gives timed out at the time limit", async () => {
    signIn();
    expect(await call("SLEEP", { timeoutMs: 2000 })).toMatchObject({ ok: false, error: "timed out" });
  });

  it("stops a stalled call that has no time limit of its own", async () => {
    signIn();
    // only the timers are faked: the child and its output are real
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const r = await call("SLEEP", {
        onProgress: () => {
          vi.advanceTimersByTime(COPILOT_DEFAULT_TIMEOUT_MS);
          // the timers that follow the stop are real ones again
          vi.useRealTimers();
        },
      });
      expect(r).toMatchObject({ ok: false, error: "timed out" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes only a positive, finite time limit", () => {
    for (const given of [undefined, 0, -1, Number.NaN, Infinity]) expect(copilotTimeoutMs(given)).toBe(COPILOT_DEFAULT_TIMEOUT_MS);
    expect(copilotTimeoutMs(2000)).toBe(2000);
    expect(copilotTimeoutMs(2 ** 40)).toBe(2 ** 31 - 1);
  });

  it("gives cancelled on a stop", async () => {
    signIn();
    const stop = new AbortController();
    const r = await call("SLEEP", { signal: stop.signal, onProgress: () => stop.abort() });
    expect(r).toMatchObject({ ok: false, error: "cancelled" });
  });

  it("tells a usage limit from an unknown error", async () => {
    signIn();
    const limit = await call("LIMIT");
    expect(limit.ok).toBe(false);
    expect(isLimitError(limit.error, limit.output)).toBe(true);
    const other = await call("ERROR");
    expect(other).toMatchObject({ ok: false, error: "something broke" });
    expect(isLimitError(other.error, other.output)).toBe(false);
  });

  it("starts nothing without a stored token, also with a stray variable", async () => {
    process.env.COPILOT_GITHUB_TOKEN = STRAY;
    const r = await call("SAY hi");
    expect(r.error).toContain("GitHub Copilot is not signed in");
    expect(r.error).toContain("scf auth set-copilot-token");
    expect(isAuthError(r.error, r.output)).toBe(true);
    expect(existsSync(started)).toBe(false);
  });

  it("says what to do about a refused token", async () => {
    signIn("bad-" + "Cp4".repeat(10));
    const r = await call("SAY hi");
    expect(r.error).toContain("scf auth set-copilot-token");
    expect(isAuthError(r.error, r.output)).toBe(true);
  });

  it("says how to install a missing program", async () => {
    signIn();
    const r = await call("SAY hi", { copilotBin: join(dir, "not-there") });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("GitHub Copilot CLI not found — install it with");
  });

  it("denies shell commands in both kinds of call, and writing in a read-only one", async () => {
    signIn();
    const file = join(dir, `written-${n}`);
    const marker = join(dir, `marker-${n}`);
    expect(await call(`WRITE ${file} text`)).toMatchObject({ ok: true, denied: ["write"] });
    expect(await call(`SHELL ${marker}`)).toMatchObject({ ok: true, denied: ["shell"] });
    expect(await call(`SHELL ${marker}`, { write: true })).toMatchObject({ ok: true, denied: ["shell"] });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    const written = await call(`WRITE ${file} text`, { write: true });
    expect(written.denied).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe("text");
    expect((await call("NAMELESS")).denied).toEqual(["unknown tool"]);
  });

  it("always passes the safety flags, and the fake fails a call that lacks one", async () => {
    for (const write of [true, false]) {
      const args = buildCopilotArgs({ prompt: "-x", write });
      expect(args).toEqual(expect.arrayContaining(["--no-auto-update", "--disable-builtin-mcps"]));
      expect(args.join(" ")).toContain("--deny-tool shell");
      expect(args[1]).toBe("\n-x");
    }
    expect(buildCopilotArgs({ prompt: "p", write: false, model: "m1", resumeSessionId: "s1" }).slice(-2)).toEqual(["--model=m1", "--resume=s1"]);
    signIn();
    const dropped = program(
      "drops-a-flag",
      `for a do shift; [ "$a" = "--no-auto-update" ] || set -- "$@" "$a"; done\nexec "${process.execPath}" "${FAKE}" "$@"`,
    );
    const r = await call("SAY hi", { copilotBin: dropped });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("--no-auto-update is missing");
  });

  it("masks an echoed token in the log, the output and the error", async () => {
    signIn();
    const log = join(dir, `echo-${n}.log`);
    const ok = await call("ECHO_TOKEN", { logFile: log });
    const failed = await call("ECHO_TOKEN FAIL", { logFile: log });
    expect(ok.output).toContain("echo ");
    expect(failed.error).toContain("debug: token");
    for (const text of [readFileSync(log, "utf8"), ok.output, ok.error, failed.output, failed.error]) expect(text).not.toContain(TOKEN);
  });

  it("gives Copilot its home and the stored token, and no other GitHub token", async () => {
    signIn();
    process.env.GH_TOKEN = STRAY;
    process.env.GITHUB_TOKEN = STRAY;
    process.env.COPILOT_GITHUB_TOKEN = STRAY;
    const seen = JSON.parse((await call("SHOWENV")).output) as { home: string; update: string; names: string[] };
    expect(seen).toMatchObject({ home: join(dir, `home-${n}`), update: "false" });
    expect(seen.names).not.toContain("GH_TOKEN");
    expect(seen.names).not.toContain("GITHUB_TOKEN");
    expect((await call("TOKEN_HASH")).output).toBe(createHash("sha256").update(TOKEN).digest("hex"));
  });

  it("fails the call on malformed event lines, also with a good answer after them", async () => {
    signIn();
    const followed = await call("MALFORMED");
    expect(followed).toMatchObject({ ok: false, output: "OK" });
    expect(followed.error).toContain("could not be read");
    expect(followed.sessionId).not.toBe("../elsewhere");
    const only = await call("MALFORMED_ONLY");
    expect(only).toMatchObject({ ok: false, noResult: true });
    expect(only.error).toContain("could not be read");
  });

  it("fails only the call when COPILOT_HOME cannot be created", async () => {
    signIn();
    const file = join(dir, `a-file-${n}`);
    writeFileSync(file, "x");
    const r = await call("SAY hi", { copilotHome: join(file, "home") });
    expect(r.error).toContain("COPILOT_HOME could not be created");
    expect(existsSync(started)).toBe(false);
  });
});

describe("readCopilotEvent", () => {
  it("marks each bad line without a throw", () => {
    const bad = [
      "no json",
      "null",
      "[]",
      '{"data":{}}',
      '{"type":"assistant.message"}',
      '{"type":"assistant.message","data":{"content":7}}',
      '{"type":"session.start","data":{"sessionId":"../x"}}',
      '{"type":"result","exitCode":"0"}',
    ];
    for (const line of bad) {
      const state = newCopilotState();
      readCopilotEvent(line, state);
      expect(state.malformed, line).toBe(true);
    }
  });

  it("ignores events it does not use", () => {
    const state = newCopilotState();
    for (const line of ['{"type":"something.new","data":null}', '{"type":"tool.execution_complete","data":null}']) readCopilotEvent(line, state);
    expect(state).toMatchObject({ malformed: false, denied: [] });
  });
});

describe("a COPILOT_GITHUB_TOKEN of the server's environment", () => {
  beforeEach(() => {
    process.env.COPILOT_GITHUB_TOKEN = STRAY;
  });

  it("is not inherited, is a token variable and is never a provider key", () => {
    expect(inheritedEnv()).not.toHaveProperty("COPILOT_GITHUB_TOKEN");
    expect(tokenVarNames({ bot: {} } as Parameters<typeof tokenVarNames>[0])).toContain("COPILOT_GITHUB_TOKEN");
    const target = {
      agent: "claude",
      providerName: "mine",
      provider: { kind: "anthropic-compatible", base_url: "https://example.invalid", api_key_env: "COPILOT_GITHUB_TOKEN" },
    } as Target;
    expect(claudeProviderEnv(target).ANTHROPIC_AUTH_TOKEN).toBe("none");
    expect(claudeProviderEnv(target, ["GH_TOKEN"]).ANTHROPIC_AUTH_TOKEN).toBe("none");
  });

  it("does not reach a Codex capability probe", async () => {
    const probe = program("codex-probe", 'if [ -n "$COPILOT_GITHUB_TOKEN" ]; then echo --was-set; else echo --was-unset; fi');
    resetCodexFlagsCache();
    expect([...(await codexExecFlags(probe))]).toEqual(["--was-unset"]);
    resetCodexFlagsCache();
  });
});
