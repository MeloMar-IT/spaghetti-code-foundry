// The workspace look-ups of Ask Foundry and the diff of the run page for a run that used a run container (#1473): they read the record
// the server wrote during the run, never run git on the workspace, and read a file through the one no-follow reader.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// first: loading the guard on its own would run into imports that go round
import "../src/help/store.js";
import { FIX_REFUSALS, fixRefusal } from "../src/engine/workspace-fix.js";
import type { RunSummary } from "../src/engine/state.js";
import type { ToolCall, ToolResult, ToolRunner } from "../src/help/tools.js";
import { helpTools } from "../src/server/help-tools.js";
import { CANNOT_READ, NOT_IN_WORKSPACE, NO_WORKSPACE, SECRET_FILE } from "../src/server/help-workspace.js";
import { startServer } from "../src/server/server.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { freePort } from "./helpers/remote.js";
import { signInAs, type TestSession } from "./helpers/session.js";
import { REC_AT, writeRecord } from "./workspace-record-fixture.js";

let tmp: string;
let runsDir: string;
let ws: string;
let outside: string;
let saved: string | undefined;
let kc: FakeKeychain;
let started: Awaited<ReturnType<typeof startServer>>;
let ann: TestSession;
let admin: TestSession;
let gitLog: string;
let base: string;
let tools: ToolRunner;

const writeRun = (id: string, owner: string, extra: Record<string, unknown> = {}) => {
  const runDir = join(runsDir, id);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "run.json"), JSON.stringify({ runId: id, flow: "deliver", task: "Do it", vars: {}, repo: join(tmp, "origin"), workdir: ws, source: "ui", status: "succeeded", runDir, owner, startedAt: "2026-02-01T00:00:00.000Z", totalCostUsd: 0, history: [], state: { next: null, steps: {}, visits: {} }, flowDef: { name: "deliver", workspace: "empty", steps: [] }, pathsBaseSha: "b".repeat(40), ...extra }));
  return runDir;
};

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "help-container-"));
  runsDir = join(tmp, "runs");
  ws = join(tmp, "ws");
  outside = join(tmp, "outside");
  process.env.FACTORY_HOME = join(tmp, "home");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  writeFileSync(join(process.env.FACTORY_HOME, "config.yaml"), "default_model: sonnet\nhelp:\n  enabled: true\n");
  mkdirSync(join(ws, "src"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(ws, "src", "app.ts"), "const a = 1;\nconst b = 2;\n");
  writeFileSync(join(ws, ".env"), "PLAIN=env-body-4471\n");
  writeFileSync(join(outside, "note.md"), "OUTSIDE-MARKER-9137\n");
  symlinkSync(join(outside, "note.md"), join(ws, "out-file"));
  symlinkSync(outside, join(ws, "out-dir"));
  symlinkSync(join(ws, ".env"), join(ws, "env-link"));
  // a git that records each call: it must never run
  gitLog = join(tmp, "git-calls.log");
  writeFileSync(join(tmp, "git.sh"), `#!/bin/sh\necho "$@" >> '${gitLog}'\nexit 1\n`);
  chmodSync(join(tmp, "git.sh"), 0o755);
  kc = fakeKeychain();
  const port = await freePort();
  started = await startServer({ repo: tmp, runsDir, port, claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, log: () => {} });
  base = `http://127.0.0.1:${port}`;
  admin = await signInAs(base);
  ann = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
  tools = helpTools(started.ctx, { gitBin: join(tmp, "git.sh") });
  const withRecord = writeRun("run-rec", ann.user.id, { containerStarts: [{ at: "2026-02-01T00:00:00.000Z", ms: 4 }] });
  writeRecord(withRecord, { branch: "main", patch: "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1,2 @@\n const a = 1;\n+const b = 2;\n", status: { staged: [{ status: "A", path: "added.txt" }], unstaged: [{ status: "M", path: "src/app.ts" }], untracked: ["new.txt"] } });
  writeRun("run-norec", ann.user.id, { containerStarts: [{ at: "2026-02-01T00:00:00.000Z", ms: 4 }] });
  writeRun("run-nostatus", ann.user.id, { containerStarts: [{ at: "2026-02-01T00:00:00.000Z", ms: 4 }] });
  writeRecord(join(runsDir, "run-nostatus"), { status: null, log: null });
  // the checkout is gone, the record is there
  writeRun("run-gone", ann.user.id, { containerStarts: [{ at: "2026-02-01T00:00:00.000Z", ms: 4 }], workdir: join(tmp, "removed") });
  writeRecord(join(runsDir, "run-gone"));
  writeRun("run-inplace", ann.user.id, { containerStarts: [{ at: "2026-02-01T00:00:00.000Z", ms: 4 }], flowDef: { name: "deliver", workspace: "inplace", steps: [] } });
  writeRecord(join(runsDir, "run-inplace"));
});
afterAll(() => {
  started?.close();
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const asUser = () => ({ id: ann.user.id, role: "user" as const });
type Name = "workspace_status" | "workspace_diff" | "workspace_log" | "read_file";
const call = (tool: Name, id: string, args: Record<string, unknown> = {}): Promise<ToolResult> => tools(asUser(), { tool, args: { id, ...args } } as ToolCall);
const body = (r: ToolResult) => r.sources[0]?.excerpt ?? "";
const gitCalls = (): string => {
  try {
    return readFileSync(gitLog, "utf8");
  } catch {
    return "";
  }
};

describe("the look-ups of a run that used a run container", () => {
  it("answer the status from the record, with the time of the record, and start no git", async () => {
    const r = await call("workspace_status", "run-rec");
    expect(r.sources[0]).toMatchObject({ kind: "state", observedAt: REC_AT });
    expect(body(r)).toContain("Observed by the server at 2026-02-03T04:05:06.000Z.");
    expect(body(r)).toContain("1 staged, 1 not staged, 1 untracked");
    expect(body(r)).toContain(`branch: main\nHEAD: ${"a".repeat(12)}\nstaged A added.txt\nnot staged M src/app.ts\nnew, untracked new.txt`);
    expect(gitCalls()).toBe("");
  });

  it("answer the log from the record", async () => {
    const r = await call("workspace_log", "run-rec", { n: 5 });
    expect(r.sources[0]).toMatchObject({ observedAt: REC_AT });
    expect(body(r)).toContain("abc1234 2026-01-01T00:00:00+00:00 first");
    expect(gitCalls()).toBe("");
  });

  it("answer the diff from the record, for the whole run and for one path", async () => {
    const all = await call("workspace_diff", "run-rec");
    expect(all.sources[0]).toMatchObject({ observedAt: REC_AT });
    expect(body(all)).toContain("+const b = 2;");
    const one = await call("workspace_diff", "run-rec", { path: "src/app.ts" });
    expect(body(one)).toContain("+const b = 2;");
    const none = await call("workspace_diff", "run-rec", { path: "other.txt" });
    expect(none.sources).toEqual([]);
    expect(gitCalls()).toBe("");
  });

  it("need no checkout: the record is enough", async () => {
    expect(body(await call("workspace_status", "run-gone"))).toContain("branch: (none)");
    expect(body(await call("workspace_log", "run-gone"))).toContain("first");
    expect(body(await call("workspace_diff", "run-gone"))).toContain("+changed");
    // a file needs the checkout
    expect(await call("read_file", "run-gone", { path: "src/app.ts" })).toEqual({ note: NOT_IN_WORKSPACE, sources: [] });
    expect(gitCalls()).toBe("");
  });

  it("say that a part of the record that is not there could not be read, and a run with no record has no workspace", async () => {
    expect(await call("workspace_status", "run-nostatus")).toEqual({ note: CANNOT_READ, sources: [] });
    expect(await call("workspace_log", "run-nostatus")).toEqual({ note: CANNOT_READ, sources: [] });
    expect(await call("workspace_diff", "run-norec")).toEqual({ note: NO_WORKSPACE, sources: [] });
    expect(await call("workspace_status", "run-norec")).toEqual({ note: NO_WORKSPACE, sources: [] });
    expect(gitCalls()).toBe("");
  });

  it("read a file through the no-follow reader: a link out, a link to a secret and a folder link are refused", async () => {
    const plain = await call("read_file", "run-rec", { path: "src/app.ts" });
    expect(body(plain)).toContain("const b = 2;");
    expect(await call("read_file", "run-rec", { path: "out-file" })).toEqual({ note: NOT_IN_WORKSPACE, sources: [] });
    expect(await call("read_file", "run-rec", { path: "out-dir/note.md" })).toEqual({ note: NOT_IN_WORKSPACE, sources: [] });
    expect(await call("read_file", "run-rec", { path: "env-link" })).toEqual({ note: SECRET_FILE, sources: [] });
    expect(await call("read_file", "run-rec", { path: ".env" })).toEqual({ note: SECRET_FILE, sources: [] });
    expect(await call("read_file", "run-rec", { path: "../ws/src/app.ts" })).toEqual({ note: NOT_IN_WORKSPACE, sources: [] });
    expect(JSON.stringify(await call("read_file", "run-rec", { path: "out-file" }))).not.toContain("OUTSIDE-MARKER");
    expect(gitCalls()).toBe("");
  });
});

describe("the diff of the run page for a run that used a run container", () => {
  const get = async (session: TestSession, id: string) => {
    const res = await fetch(`${base}/api/runs/${id}/diff`, { headers: session.headers() });
    return { status: res.status, body: (await res.json()) as { base?: string; stat: string; patch: string; truncated: boolean } };
  };

  it("serves the recorded diff", async () => {
    const r = await get(ann, "run-rec");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ base: "b".repeat(40), truncated: false });
    expect(r.body.patch).toContain("+const b = 2;");
  });

  it("serves an empty diff when there is no record, and keeps the 403 of a run that works in place", async () => {
    expect((await get(ann, "run-norec")).body).toEqual({ stat: "", patch: "", truncated: false });
    expect((await get(ann, "run-inplace")).status).toBe(403);
    expect((await get(admin, "run-inplace")).status).toBe(200);
  });
});

describe("fixRefusal of a run that used a run container", () => {
  it("refuses with a plain message, before any other check", () => {
    const run = { workspace: "default", runDir: join(tmp, "x"), workdir: ws, flowDef: { workspace: "empty" }, containerStarts: [{ at: "2026-02-01T00:00:00.000Z", ms: 4 }] } as RunSummary;
    expect(fixRefusal(run, () => true)).toBe(FIX_REFUSALS.container);
    expect(FIX_REFUSALS.container).toBe("This run worked in a run container, so Ask Foundry does not change its workspace.");
    expect(fixRefusal({ ...run, containerStarts: undefined }, () => true)).not.toBe(FIX_REFUSALS.container);
  });
});
