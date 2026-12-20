// A Copilot token change that stops partway (#1668). The two kill cases run dist/cli.js (`npm run build` first).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearCopilotToken, COPILOT_TOKEN_ACCOUNT, COPILOT_TOKEN_SERVICE, resolveCopilotTokenPending, setCopilotToken, UNKNOWN_COPILOT_OUTCOME } from "../src/auth/copilot-token.js";
import { copilotTokenPendingPath, pendingRef, type CopilotTokenAction } from "../src/auth/copilot-token-pending.js";
import { writeAudit } from "../src/auth/audit.js";
import { StoreError } from "../src/auth/store.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const CLI = resolve("dist/cli.js");
const KILL = pathToFileURL(resolve("tests/fixtures/kill-copilot-write.mjs")).href;
// Built at run time, so this file holds no token-shaped string.
const A = "fake-" + "Aq7".repeat(10);

let dir: string;
let home: string;
let kc: FakeKeychain;
let savedHome: string | undefined;

beforeEach(() => {
  savedHome = process.env.FACTORY_HOME;
  dir = mkdtempSync(join(tmpdir(), "copilot-pending-"));
  home = join(dir, "data");
  mkdirSync(home);
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
});
afterEach(() => {
  kc.remove();
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
});

const stored = () => kc.items()[`${COPILOT_TOKEN_SERVICE}\0${COPILOT_TOKEN_ACCOUNT}`];
const auditFile = () => join(home, "audit.jsonl");
const auditText = () => (existsSync(auditFile()) ? readFileSync(auditFile(), "utf8") : "");
const auditLines = () => auditText().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, string>);
const pendingText = () => readFileSync(copilotTokenPendingPath(), "utf8");
const settle = () => {
  const log: string[] = [];
  resolveCopilotTokenPending((m) => log.push(m));
  return log;
};

/** Leaves the record of a change that has no audit line. */
function plant(action: CopilotTokenAction, id = randomUUID(), time = new Date().toISOString()): string {
  writeFileSync(copilotTokenPendingPath(), JSON.stringify({ version: 1, id, action, by: "cli", time }));
  return pendingRef(id);
}

// two ids that share their first eight characters
const FIRST = "1a2b3c4d-0000-4000-8000-000000000001";
const SECOND = "1a2b3c4d-0000-4000-8000-000000000002";

/** Runs `scf auth set-copilot-token` and lets the preload kill it at `at`. Gives the signal it ended with. */
const killedSet = (at: "before-audit" | "before-clear") =>
  new Promise<NodeJS.Signals | null>((done) => {
    const env: NodeJS.ProcessEnv = { ...process.env, SCF_HOME: home, SCF_TEST_KILL_AT: at };
    delete env.FACTORY_HOME;
    const child = spawn(process.execPath, ["--import", KILL, CLI, "auth", "set-copilot-token"], { env, stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => child.kill("SIGTERM"), 15_000);
    child.on("close", (_code, signal) => {
      clearTimeout(timer);
      done(signal);
    });
    child.stdin.end(`${A}\n`);
  });

describe("a killed Copilot token change", () => {
  it("after the store write: one failed line is written, once", async () => {
    expect(await killedSet("before-audit")).toBe("SIGKILL");
    expect(stored()).toBeDefined();
    expect(JSON.parse(pendingText())).toMatchObject({ action: "copilot-token-set" });
    expect(pendingText()).not.toContain(A);
    expect(existsSync(join(home, "auth.lock"))).toBe(true);
    expect(auditLines()).toEqual([]);
    const ref = pendingRef((JSON.parse(pendingText()) as { id: string }).id);

    expect(settle()).toEqual(["audit: the outcome of an unfinished Copilot token change was written"]);
    expect(auditLines()).toMatchObject([{ action: "copilot-token-set", result: "failed", detail: `${UNKNOWN_COPILOT_OUTCOME["copilot-token-set"]} ${ref}` }]);
    expect(auditLines()[0]!.detail).toMatch(/^outcome not known/);
    expect(existsSync(copilotTokenPendingPath())).toBe(false);
    expect(settle()).toEqual([]);
    expect(auditLines()).toHaveLength(1);
    expect(auditText()).not.toContain(A);
  });

  it("after the audit line: the record is dropped and no line is added", async () => {
    expect(await killedSet("before-clear")).toBe("SIGKILL");
    expect(auditLines()).toMatchObject([{ action: "copilot-token-set", result: "ok" }]);
    expect(existsSync(copilotTokenPendingPath())).toBe(true);
    const before = auditText();

    expect(settle()).toEqual([]);
    expect(existsSync(copilotTokenPendingPath())).toBe(false);
    expect(settle()).toEqual([]);
    expect(auditText()).toBe(before);
  });
});

describe("a leftover Copilot token change", () => {
  it("is written with the text of its action", () => {
    const ref = plant("copilot-token-clear");
    settle();
    expect(auditLines()).toMatchObject([{ action: "copilot-token-clear", result: "failed", detail: `${UNKNOWN_COPILOT_OUTCOME["copilot-token-clear"]} ${ref}` }]);
  });

  it("is settled by the next change, before that change's line", () => {
    plant("copilot-token-set");
    clearCopilotToken();
    expect(auditLines().map((l) => [l.action, l.result])).toEqual([
      ["copilot-token-set", "failed"],
      ["copilot-token-clear", "ok"],
    ]);
    expect(existsSync(copilotTokenPendingPath())).toBe(false);
  });

  it("is not left by a normal change, whose line has a reference", () => {
    setCopilotToken(A);
    expect(existsSync(copilotTokenPendingPath())).toBe(false);
    expect(auditLines()[0]!.detail).toMatch(/^ref=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("is not settled by a line of another change that shares the first eight characters of its id", () => {
    writeAudit("cli", { action: "copilot-token-set", result: "ok", target: COPILOT_TOKEN_ACCOUNT, detail: pendingRef(SECOND) }, 0);
    const ref = plant("copilot-token-set", FIRST);
    expect(settle()).toEqual(["audit: the outcome of an unfinished Copilot token change was written"]);
    expect(auditLines().map((l) => l.detail)).toEqual([pendingRef(SECOND), `${UNKNOWN_COPILOT_OUTCOME["copilot-token-set"]} ${ref}`]);
  });

  it("keeps the time of the change that stopped, not the time of the recovery", () => {
    const time = "2026-01-02T03:04:05.000Z";
    plant("copilot-token-clear", randomUUID(), time);
    settle();
    expect(auditLines()).toMatchObject([{ time, action: "copilot-token-clear", result: "failed" }]);
  });

  it("stops the change when the record cannot be saved", () => {
    mkdirSync(`${copilotTokenPendingPath()}.tmp`);
    expect(() => setCopilotToken(A)).toThrow(StoreError);
    expect(stored()).toBeUndefined();
    expect(auditLines()).toEqual([]);
  });

  it("that is broken blocks a change and stays as it is", () => {
    writeFileSync(copilotTokenPendingPath(), "{ not json");
    expect(() => setCopilotToken(A)).toThrow(StoreError);
    expect(pendingText()).toBe("{ not json");
    expect(stored()).toBeUndefined();
    expect(settle()).toEqual(["audit: an unfinished Copilot token change could not be resolved (copilot-token-pending.json not-json)"]);
  });

  it("stays when the audit log cannot be used", () => {
    plant("copilot-token-set");
    mkdirSync(auditFile());
    expect(settle()).toEqual(["audit: an unfinished Copilot token change could not be resolved (audit.jsonl unreadable)"]);
    expect(existsSync(copilotTokenPendingPath())).toBe(true);
  });
});
