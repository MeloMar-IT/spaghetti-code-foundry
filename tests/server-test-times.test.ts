import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localRepoName } from "../src/auth/local-name.js";
import { addRepo } from "../src/auth/repos.js";
import { TEST_TIMES_MAX_BYTES } from "../src/server/api-test-times.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

let base: string;
let tmp: string;
let runsDir: string;
let close: () => void;
let kc: FakeKeychain;
let saved: string | undefined;
let admin: TestSession;
let ann: TestSession;
let bob: TestSession;
let annLocal: string;
let bobLocal: string;
/** How the card names a local project: its folder and a part of its id. */
let annName: string;
let bobName: string;

/** A run folder with a run.json and, unless `report` is null, a test-times.json. A local project is named by `repoId`. */
function writeRun(id: string, o: { owner?: string; repo?: string; repoId?: string; report?: string | null }): string {
  const dir = join(runsDir, id);
  mkdirSync(dir, { recursive: true });
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const vars = o.repoId ? { repo_id: o.repoId } : { github_repo: o.repo };
  writeFileSync(join(dir, "run.json"), JSON.stringify({
    runId: id, flow: "build", task: "t", vars, repo: "", status: "succeeded", runDir: dir,
    startedAt: at, finishedAt: at, totalCostUsd: 0, history: [], state: { next: null, steps: {}, visits: {} },
    ...(o.owner ? { owner: o.owner } : {}),
  }));
  if (o.report !== null) writeFileSync(join(dir, "test-times.json"), o.report ?? JSON.stringify({ version: 1, at, files: [{ file: `${id}.test.ts`, time: 1 }] }));
  return dir;
}

async function get(who: TestSession) {
  const r = await fetch(`${base}/api/test-times`, { headers: who.headers("GET") });
  expect(r.status).toBe(200);
  return (await r.json()) as { window: { days: number }; reports: number; unreadable: number; repos: { repo: string; files: { file: string }[] }[] };
}
/** The repositories and their files, by name, so the order of the answer does not matter. */
const listed = (j: Awaited<ReturnType<typeof get>>) => j.repos.map((r) => [r.repo, r.files.map((f) => f.file).sort()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "test-times-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  kc = fakeKeychain();
  const repo = join(tmp, "repo");
  runsDir = join(tmp, "runs");
  mkdirSync(repo);
  const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd, stdio: "ignore" });
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  ({ close, base } = await startTestServer({ repo, runsDir, claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false }));
  admin = await signInAs(base);
  ann = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
  bob = await signInAs(base, { name: "Bob", email: "bob@example.com", role: "user" });
  for (const [who, name] of [[ann, "acme/app"], [bob, "bob/tool"]] as const) {
    const r = await fetch(`${base}/api/repos`, { method: "POST", headers: { "content-type": "application/json", ...who.headers("POST") }, body: JSON.stringify({ name }) });
    expect(r.status).toBe(201);
  }
  // Local projects: a git folder each, added for one account.
  const localDir = (name: string) => {
    const dir = join(tmp, name);
    mkdirSync(dir);
    git(dir, "init", "-q");
    git(dir, "commit", "-q", "--allow-empty", "-m", "init");
    return dir;
  };
  const annRec = addRepo(ann.user.id, { url: localDir("ann-local-app"), method: "local" }, { ownerOk: () => true });
  const bobRec = addRepo(bob.user.id, { url: localDir("bob-local-tool"), method: "local" }, { ownerOk: () => true });
  annLocal = annRec.id;
  bobLocal = bobRec.id;
  annName = localRepoName(annRec);
  bobName = localRepoName(bobRec);
  writeRun("a1", { owner: ann.user.id, repo: "acme/app" });
  writeRun("a2", { owner: ann.user.id, repo: "acme/app", report: "{" });
  writeRun("a3", { owner: ann.user.id, repo: "acme/app", report: null });
  truncateSync(join(writeRun("a4", { owner: ann.user.id, repo: "acme/app" }), "test-times.json"), TEST_TIMES_MAX_BYTES + 1);
  writeRun("b1", { owner: bob.user.id, repo: "bob/tool" });
  writeRun("b2", { owner: bob.user.id, repo: "acme/app" });
  writeRun("x1", { repo: "other/thing" });
  writeRun("l1", { owner: ann.user.id, repoId: annLocal });
  writeRun("l2", { owner: bob.user.id, repoId: annLocal });
  writeRun("l3", { owner: bob.user.id, repoId: bobLocal });
});
afterAll(() => {
  close();
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

describe("GET /api/test-times", () => {
  it("shows an admin every repository, local projects by their folder name, and counts the reports it cannot read", async () => {
    const j = await get(admin);
    expect(j.window.days).toBe(7);
    expect(listed(j)).toEqual([
      ["acme/app", ["a1.test.ts", "b2.test.ts"]],
      ["bob/tool", ["b1.test.ts"]],
      [annName, ["l1.test.ts", "l2.test.ts"]],
      [bobName, ["l3.test.ts"]],
      ["other/thing", ["x1.test.ts"]],
    ]);
    expect(j.reports).toBe(7);
    expect(j.unreadable).toBe(2);
  });

  it("shows a user only their own runs on their own repositories and local projects", async () => {
    const a = await get(ann);
    expect(listed(a)).toEqual([["acme/app", ["a1.test.ts"]], [annName, ["l1.test.ts"]]]);
    expect(a.unreadable).toBe(2);
    const b = await get(bob);
    expect(listed(b)).toEqual([["bob/tool", ["b1.test.ts"]], [bobName, ["l3.test.ts"]]]);
    expect(b.unreadable).toBe(0);
  });
});
