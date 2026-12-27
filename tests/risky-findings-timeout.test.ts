import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error the tool is plain JavaScript
import { createStory, followUpCreateArgs } from "../tools/risky-findings.mjs";

const STORE = resolve("dist/stories/store.js");
const FAKE_GH = resolve("tests/fixtures/fake-gh.sh");
let tmp: string;
let log: string;

beforeEach(() => {
  if (!existsSync(STORE)) throw new Error("dist/stories/store.js is missing — run `npm run build` first");
  tmp = mkdtempSync(join(tmpdir(), "risky-timeout-"));
  log = join(tmp, "gh.log");
  writeFileSync(log, "");
  vi.stubEnv("FACTORY_GH_BIN", FAKE_GH);
  vi.stubEnv("FAKE_GH_LOG", log);
  vi.stubEnv("FAKE_GH_CLI_ISSUES", "1");
  vi.stubEnv("FACTORY_VAR_GITHUB_REPO", "o/r");
  vi.stubEnv("FACTORY_VAR_ISSUE", "7");
  vi.stubEnv("FACTORY_VAR_TRIGGER_LABEL", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
};
const readPid = (file: string) => (existsSync(file) ? Number.parseInt(readFileSync(file, "utf8"), 10) : 0);

describe("follow-up issue creation has a limit on gh itself", () => {
  it("passes --timeout-sec to story create", () => {
    expect(followUpCreateArgs("T", "Factory_go")).toEqual(["create", "--title", "T", "--label", "Factory_go", "--timeout-sec", "90"]);
    expect(followUpCreateArgs("T", "")).toEqual(["create", "--title", "T", "--timeout-sec", "90"]);
    expect(followUpCreateArgs("T", undefined, 5)).toEqual(["create", "--title", "T", "--timeout-sec", "5"]);
  });

  it("still creates the issue", () => {
    const url = createStory({ title: "T", body: "x" }, 30);
    expect(url).toMatch(/^https:\/\/github\.com\/o\/r\/issues\/\d+\s*$/);
    const issues = JSON.parse(readFileSync(`${log}.cli-issues.json`, "utf8"));
    expect(issues.map((i: { title: string }) => i.title)).toEqual(["T"]);
  });

  it("stops gh and its children at the inner limit: exit 1, no outer kill, no issue", async () => {
    const hold = join(tmp, "hold");
    const pidFile = join(tmp, "gh.pid");
    const childFile = join(tmp, "child.pid");
    writeFileSync(hold, "");
    vi.stubEnv("FAKE_GH_HOLD", hold);
    vi.stubEnv("FAKE_GH_HOLD_ON", "issue create");
    vi.stubEnv("FAKE_GH_PIDFILE", pidFile);
    vi.stubEnv("FAKE_GH_CHILD_PIDFILE", childFile);
    let error: (Error & { status?: number; signal?: string | null; stderr?: unknown }) | undefined;
    try {
      try {
        createStory({ title: "T", body: "x" }, 1);
      } catch (e) {
        error = e as typeof error;
      }
      expect(error).toBeDefined();
      expect(error?.status).toBe(1);
      expect(error?.signal ?? null).toBeNull();
      expect(String(error?.stderr)).toContain("timeout");
      const pids = [readPid(pidFile), readPid(childFile)];
      expect(pids.every((p) => p > 0)).toBe(true);
      const deadline = Date.now() + 10_000;
      while (pids.some(alive) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(pids.map(alive)).toEqual([false, false]);
    } finally {
      rmSync(hold, { force: true });
      for (const p of [readPid(pidFile), readPid(childFile)]) {
        if (p > 0 && alive(p)) process.kill(p, "SIGKILL");
      }
    }
    expect(existsSync(`${log}.cli-issues.json`)).toBe(false);
  });
});
