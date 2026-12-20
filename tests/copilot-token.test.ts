// The stored Copilot token and its `scf auth` commands. The guard cases run dist/cli.js (`npm run build` first).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AI_TOKEN_VARS } from "../src/auth/ai-token.js";
import { aiTokenCommand, AUTH_USAGE } from "../src/auth/ai-token-cli.js";
import type { UserIo } from "../src/auth/cli.js";
import {
  clearCopilotToken,
  COPILOT_TOKEN_ACCOUNT,
  COPILOT_TOKEN_SERVICE,
  hasCopilotToken,
  readCopilotToken,
  setCopilotToken,
} from "../src/auth/copilot-token.js";
import { redactText, resetRedactCache } from "../src/credentials/redact.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const CLI = resolve("dist/cli.js");
// Built at run time, so this file holds no token-shaped string.
const A = "fake-" + "Aq7".repeat(10);
const B = "fake-" + "Bw8".repeat(10);
const VARS = [...AI_TOKEN_VARS, "COPILOT_GITHUB_TOKEN", "FACTORY_HOME", "SCF_SECURITY_BIN", "SCF_CREDENTIAL_KEY_FILE", "SCF_CREDENTIAL_OLD_KEY_FILE"];

let dir: string;
let home: string;
let kc: FakeKeychain;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of VARS) saved[k] = process.env[k];
  for (const k of AI_TOKEN_VARS) delete process.env[k];
  delete process.env.COPILOT_GITHUB_TOKEN;
  delete process.env.SCF_CREDENTIAL_KEY_FILE;
  delete process.env.SCF_CREDENTIAL_OLD_KEY_FILE;
  dir = mkdtempSync(join(tmpdir(), "copilot-token-"));
  home = join(dir, "data");
  mkdirSync(home);
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
});
afterEach(() => {
  kc.remove();
  for (const k of VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

const stored = () => kc.items()[`${COPILOT_TOKEN_SERVICE}\0${COPILOT_TOKEN_ACCOUNT}`];
const auditText = () => (existsSync(join(home, "audit.jsonl")) ? readFileSync(join(home, "audit.jsonl"), "utf8") : "");
const auditLines = () => auditText().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
const thrown = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};

describe("the stored Copilot token", () => {
  it("is stored and read as given, and cleared with an audit line for each change", async () => {
    expect(hasCopilotToken()).toBe(false);
    setCopilotToken(A);
    expect(stored()).toBeDefined();
    expect(hasCopilotToken()).toBe(true);
    expect(await readCopilotToken()).toEqual({ state: "stored", value: A });
    expect(clearCopilotToken()).toBe(true);
    expect(clearCopilotToken()).toBe(false);
    expect(await readCopilotToken()).toEqual({ state: "missing" });
    expect(auditLines().map((l) => [l.action, l.target, l.result])).toEqual([
      ["copilot-token-set", COPILOT_TOKEN_ACCOUNT, "ok"],
      ["copilot-token-clear", COPILOT_TOKEN_ACCOUNT, "ok"],
      ["copilot-token-clear", COPILOT_TOKEN_ACCOUNT, "ok"],
    ]);
    expect(auditText()).not.toContain(A);
  });

  it("refuses a value that cannot be a token, without storing or auditing", () => {
    for (const value of ["short77", "has a space in it", "line\nbreak-value", "bell\u0007in-the-value", "x".repeat(4097)]) {
      const message = thrown(() => setCopilotToken(value));
      expect(message).toContain("the token must");
      expect(message).not.toContain(value);
    }
    expect(stored()).toBeUndefined();
    expect(auditText()).toBe("");
  });

  it("writes a failed audit line when the secret store does not take it", () => {
    kc.fail("add");
    expect(thrown(() => setCopilotToken(A))).not.toBe("");
    expect(auditLines().map((l) => [l.action, l.result])).toEqual([["copilot-token-set", "failed"]]);
    expect(auditText()).not.toContain(A);
  });

  it("is masked after a set and after a read, also when the redaction cache was cleared", async () => {
    setCopilotToken(A);
    expect(redactText(`x ${A} y`)).not.toContain(A);
    resetRedactCache();
    await readCopilotToken();
    expect(redactText(`x ${A} y`)).not.toContain(A);
  });

  it("is not taken from the environment, and a store that cannot be read is one line", async () => {
    process.env.COPILOT_GITHUB_TOKEN = B;
    expect(await readCopilotToken()).toEqual({ state: "missing" });
    setCopilotToken(A);
    kc.fail("find");
    const log: string[] = [];
    expect(await readCopilotToken((l) => log.push(l))).toEqual({ state: "unreadable", code: "failed" });
    expect(log).toHaveLength(1);
    expect(log[0]).toContain("could not be read");
    expect(log[0]).not.toContain(A);
  });

  it("tells a stored value that is not valid from no value", async () => {
    setCopilotToken(A);
    const items = kc.items();
    writeFileSync(kc.file, JSON.stringify(Object.fromEntries(Object.keys(items).map((k) => [k, "short"]))));
    expect(await readCopilotToken()).toEqual({ state: "invalid" });
  });
});

describe("scf auth for the Copilot token", () => {
  const io = (input = A) => {
    const out: string[] = [];
    const fake: UserIo = { isTTY: false, out: (l) => void out.push(l), readStdinLine: async () => input, askHidden: async () => input };
    return { out, fake };
  };
  const run = (positionals: string[], t = io(), values: Record<string, unknown> = {}) => aiTokenCommand({ positionals, values }, t.fake);

  it("sets, shows and clears it, and never prints it", async () => {
    const before = io();
    await run(["status"], before);
    expect(before.out).toEqual(["source: none"]);
    const t = io();
    expect(await run(["set-copilot-token"], t)).toBe(0);
    expect(t.out[0]).toContain("the Copilot token is stored in the");
    expect(await run(["status"], t)).toBe(0);
    expect(t.out.slice(1)).toEqual(["source: none", "copilot token: stored"]);
    await run(["clear-copilot-token"], t);
    expect(t.out.at(-1)).toContain("removed");
    await run(["clear-copilot-token"], t);
    expect(t.out.at(-1)).toContain("there is no Copilot token");
    expect(t.out.join("\n")).not.toContain(A);
  });

  it("refuses empty input, an operand and an option", async () => {
    await expect(run(["set-copilot-token"], io(""))).rejects.toThrow(/no token on stdin/);
    await expect(run(["set-copilot-token", "now"])).rejects.toThrow(AUTH_USAGE);
    await expect(run(["clear-copilot-token", "now"])).rejects.toThrow(AUTH_USAGE);
    await expect(run(["set-copilot-token"], io(), { force: true })).rejects.toThrow(AUTH_USAGE);
    expect(stored()).toBeUndefined();
  });

  /** Runs the CLI with a stdin pipe that stays open: a command that reads it does not end, and is killed. */
  const openStdin = (args: string[]) =>
    new Promise<{ code: number | null; err: string }>((done) => {
      const env: NodeJS.ProcessEnv = { ...process.env, SCF_HOME: home };
      delete env.FACTORY_HOME;
      const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["pipe", "ignore", "pipe"] });
      let err = "";
      child.stderr.on("data", (d) => (err += d));
      const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        child.stdin.destroy();
        done({ code, err });
      });
    });

  it("set-copilot-token refuses any operand or option before it reads anything", async () => {
    const cases = [["now"], ["--force"], ["--help"], ["-h"], ["--nope"]].map((extra) => ["auth", "set-copilot-token", ...extra]);
    const results = await Promise.all([...cases, ["--help", "auth", "set-copilot-token"]].map(openStdin));
    for (const r of results) {
      expect(r.code).toBe(1);
      expect(r.err).toContain("usage: scf auth");
    }
    expect(kc.calls()).toEqual([]);
    expect(auditText()).toBe("");
  });
});

describe("on the encrypted file", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let keyFile: string;

  beforeEach(() => {
    delete process.env.SCF_SECURITY_BIN;
    keyFile = join(dir, "key");
    writeFileSync(keyFile, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
    process.env.SCF_CREDENTIAL_KEY_FILE = keyFile;
    Object.defineProperty(process, "platform", { value: "linux" });
    kc.clearLog();
  });
  afterEach(() => Object.defineProperty(process, "platform", platform));

  const everyFile = () =>
    readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => readFileSync(join(e.parentPath, e.name), "utf8"))
      .join("\n");

  it("sets, reads, replaces and clears it, never as plain text; a failed write keeps the old one", async () => {
    setCopilotToken(A);
    expect(hasCopilotToken()).toBe(true);
    expect(await readCopilotToken()).toEqual({ state: "stored", value: A });
    const out: string[] = [];
    await aiTokenCommand({ positionals: ["status"], values: {} }, { isTTY: false, out: (l) => void out.push(l), readStdinLine: async () => "", askHidden: async () => "" });
    expect(out).toContain("copilot token: stored");
    setCopilotToken(B);
    expect(await readCopilotToken()).toEqual({ state: "stored", value: B });
    expect(everyFile()).not.toContain(A);
    expect(everyFile()).not.toContain(B);

    delete process.env.SCF_CREDENTIAL_KEY_FILE;
    expect(thrown(() => setCopilotToken(A))).not.toBe("");
    expect(auditLines().at(-1)).toMatchObject({ action: "copilot-token-set", result: "failed" });
    process.env.SCF_CREDENTIAL_KEY_FILE = keyFile;
    expect(await readCopilotToken()).toEqual({ state: "stored", value: B });

    expect(clearCopilotToken()).toBe(true);
    expect(hasCopilotToken()).toBe(false);
    expect(kc.calls()).toEqual([]);
  });
});
