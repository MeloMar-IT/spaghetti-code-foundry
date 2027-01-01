import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addRepo } from "../src/auth/repos.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

// A user who owns a repository only on a plugin platform host starts a published flow over HTTP (#2008).
// One server serves the whole file; the ownership decisions themselves are unit-tested in platform-host-scope.test.ts.
const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const FLOW = `name: hosted
workspace: empty
vars: {github_repo: ""}
publish:
  enabled: true
  vars:
    github_repo: {mode: input}
steps:
  - {id: a, type: shell, run: "true"}
`;
const CONFIG = `code_platform:
  repositories:
    acme/app: gitlab
code_platform_hosts:
  - {platform: gitlab, host: gitlab.example.com}
`;

let kc: FakeKeychain;
let tmp: string;
let savedHome: string | undefined;
let close: (() => void) | undefined;
let base: string;
let admin: TestSession;
let platformOwner: TestSession;
let namesakeOwner: TestSession;

beforeAll(async () => {
  kc = fakeKeychain();
  savedHome = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "host-start-"));
  const home = join(tmp, "home");
  const repo = join(tmp, "repo");
  mkdirSync(home);
  mkdirSync(repo);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "init");
  process.env.FACTORY_HOME = home;
  writeFileSync(join(home, "config.yaml"), CONFIG);
  const started = await startTestServer({ repo, runsDir: join(tmp, "runs"), claudeBin, watchers: false });
  base = started.base;
  close = () => started.close();
  admin = await signInAs(base);
  // the platform owner and the github.com-namesake owner: two accounts, so each test's records stay apart
  platformOwner = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
  namesakeOwner = await signInAs(base, { name: "Bob", email: "bob@example.com", role: "user" });
  expect((await call(admin, "PUT", "/api/flows/hosted", { yaml: FLOW, scope: "repo" })).status).toBe(200);
  addRepo(platformOwner.user.id, { url: "https://gitlab.example.com/acme/app", method: "https-token", username: "ann", token: "fake-platform-token-1" });
  addRepo(namesakeOwner.user.id, { url: "https://github.com/acme/app", method: "https-token", username: "bob", token: "fake-namesake-token-1" });
});

afterAll(() => {
  close?.();
  rmSync(tmp, { recursive: true, force: true });
  kc.remove();
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
});

async function call(who: TestSession, method: string, path: string, body?: unknown) {
  const r = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...who.headers(method) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, text: await r.text() };
}
const start = (who: TestSession) => call(who, "POST", "/api/runs", { flow: "hosted", task: "t", vars: { github_repo: "acme/app" } });

describe("POST /api/runs on a repository of a plugin platform host (#2008)", () => {
  it("starts for a user who owns the record on the host, and refuses one who owns only a github.com namesake", async () => {
    expect((await start(platformOwner)).status).toBe(201);
    const r = await start(namesakeOwner);
    expect(r.status).toBe(403);
    expect(r.text).toContain("is not one of your repositories");
  });
});
