import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

// The real chain for the coder and reviewer: a real server, fake `claude` and `codex` programs, the real config.yaml in a temporary home.

let base: string;
let tmp: string;
let close: () => void;
let ctx: Awaited<ReturnType<typeof startTestServer>>["ctx"];
let admin: TestSession;
let user: TestSession;
let claudeAuth: string;
let codexAuth: string;
const saved: Record<string, string | undefined> = {};
const ENV = ["FACTORY_HOME", "FACTORY_CODEX_BIN", "FAKE_CLAUDE_AUTH_FILE", "FAKE_CODEX_AUTH_FILE"];
let reloaded = 0;
let realReload: () => void;

const configFile = () => join(tmp, "home", "config.yaml");
const text = () => (existsSync(configFile()) ? readFileSync(configFile(), "utf8") : "");

beforeAll(async () => {
  for (const k of ENV) saved[k] = process.env[k];
  tmp = mkdtempSync(join(tmpdir(), "roles-http-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  process.env.FACTORY_CODEX_BIN = resolve("tests/fixtures/fake-codex.mjs");
  claudeAuth = join(tmp, "claude-auth");
  codexAuth = join(tmp, "codex-auth");
  process.env.FAKE_CLAUDE_AUTH_FILE = claudeAuth;
  process.env.FAKE_CODEX_AUTH_FILE = codexAuth;
  const repo = join(tmp, "repo");
  mkdirSync(repo);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "init");
  ({ close, ctx, base } = await startTestServer({ repo, runsDir: join(tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, log: () => undefined }));
  realReload = ctx.reloadConfig;
  ctx.reloadConfig = () => {
    reloaded++;
    realReload();
  };
  admin = await signInAs(base);
  user = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
});

afterAll(() => {
  close();
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  writeFileSync(claudeAuth, "signed in\n");
  writeFileSync(codexAuth, "signed in\n");
  mkdirSync(join(tmp, "home"), { recursive: true });
  writeFileSync(configFile(), "# my comment\nconcurrency: 2\n");
  ctx.reloadConfig = () => {
    reloaded++;
    realReload();
  };
  reloaded = 0;
});

async function call(who: TestSession, method: string, path: string, body?: unknown, version?: string) {
  const r = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...who.headers(method), ...(version ? { "x-config-version": version } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await r.text();
  return { status: r.status, version: r.headers.get("x-config-version") ?? undefined, body: JSON.parse(t) as any };
}

describe("the Foundry setting", () => {
  it("shows the defaults and the choices with their readiness", async () => {
    const r = await call(admin, "GET", "/api/agent-roles");
    expect(r.status).toBe(200);
    expect(r.body.foundry).toEqual({ coder: null, reviewer: null });
    expect(r.body.defaults.reviewer.label).toBe("Default: Codex");
    const states = Object.fromEntries(r.body.choices.map((c: any) => [c.spec, c.state]));
    expect(states).toMatchObject({ sonnet: "ready", opus: "ready", codex: "ready" });
    expect(r.body.warning).toBeUndefined();
  });

  it("saves, reads back from config.yaml, keeps other text, and a repeat changes nothing", async () => {
    const first = await call(admin, "PUT", "/api/agent-roles", { coder: "sonnet", reviewer: "opus" });
    expect(first.status).toBe(200);
    expect(first.body.warning).toBe("Coder and reviewer are both Claude: the review is less independent.");
    expect(text()).toContain("# my comment");
    expect(text()).toMatch(/coder: sonnet/);
    expect(reloaded).toBe(1);
    const after = text();
    const again = await call(admin, "PUT", "/api/agent-roles", { coder: "sonnet", reviewer: "opus" });
    expect(again.status).toBe(200);
    expect(text()).toBe(after);
    expect(reloaded).toBe(2);
    const read = await call(admin, "GET", "/api/agent-roles");
    expect(read.body.foundry).toEqual({ coder: "sonnet", reviewer: "opus" });
    expect(read.version).toBe(first.version);
    const reset = await call(admin, "PUT", "/api/agent-roles", { coder: null, reviewer: null });
    expect(reset.status).toBe(200);
    expect(text()).not.toContain("coder:");
    expect(text()).toContain("concurrency: 2");
  });

  it("refuses a stale save (409) without a change", async () => {
    const read = await call(admin, "GET", "/api/agent-roles");
    expect((await call(admin, "PUT", "/api/agent-roles", { coder: "opus" }, read.version)).status).toBe(200);
    const before = text();
    const stale = await call(admin, "PUT", "/api/agent-roles", { coder: "sonnet" }, read.version);
    expect(stale.status).toBe(409);
    expect(text()).toBe(before);
  });

  it("refuses a choice that is not signed in (400), also as a reset, and leaves the file alone", async () => {
    rmSync(codexAuth);
    const before = text();
    const r = await call(admin, "PUT", "/api/agent-roles", { coder: "codex" });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("coder: Codex is not signed in");
    expect(r.body.issues).toEqual([{ path: "coder", message: "Codex is not signed in" }]);
    expect(text()).toBe(before);
    // the coder can still change while the reviewer default (Codex) is signed out: the reviewer's value does not change
    expect((await call(admin, "PUT", "/api/agent-roles", { coder: "opus" })).status).toBe(200);
    // a reviewer set to Claude, then reset to the default Codex while it is signed out: refused
    expect((await call(admin, "PUT", "/api/agent-roles", { reviewer: "sonnet" })).status).toBe(200);
    const withSonnet = text();
    const reset = await call(admin, "PUT", "/api/agent-roles", { reviewer: null });
    expect(reset.status).toBe(400);
    expect(reset.body.error).toContain("Codex is not signed in");
    expect(text()).toBe(withSonnet);
    const view = await call(admin, "GET", "/api/agent-roles");
    expect(view.body.choices.find((c: any) => c.spec === "codex")).toMatchObject({ ready: false, state: "signed-out" });
  });

  it("keeps the change on disk and says so when the running server cannot take it up, also on a retry", async () => {
    const working = ctx.reloadConfig;
    let failed = 0;
    ctx.reloadConfig = () => {
      failed++;
      throw new Error("no");
    };
    const r = await call(admin, "PUT", "/api/agent-roles", { coder: "opus" });
    expect(r.status).toBe(500);
    expect(r.body.error).toContain("saved to config.yaml");
    expect(text()).toMatch(/coder: opus/);
    const after = text();
    // the same save again writes nothing, but must not answer 200 while loading still fails
    const retry = await call(admin, "PUT", "/api/agent-roles", { coder: "opus" });
    expect(retry.status).toBe(500);
    expect(retry.body.error).toContain("saved to config.yaml");
    expect(failed).toBe(2);
    expect(text()).toBe(after);
    ctx.reloadConfig = working;
    const recovered = await call(admin, "PUT", "/api/agent-roles", { coder: "opus" });
    expect(recovered.status).toBe(200);
    expect(reloaded).toBe(1);
    expect(text()).toBe(after);
    expect(ctx.config().roles.coder).toBe("opus");
  });

  it("refuses a save when config.yaml changed while the probes ran, and keeps the other change", async () => {
    // a `claude` that rewrites config.yaml once, during its first call: the probes then describe an older file
    const wrapper = join(tmp, "claude-wrap.mjs");
    writeFileSync(wrapper, [
      "#!/usr/bin/env node",
      'import { existsSync, writeFileSync } from "node:fs";',
      'import { spawnSync } from "node:child_process";',
      "const flag = process.env.ROLES_TOUCH_FLAG;",
      'if (flag && !existsSync(flag)) { writeFileSync(flag, "x"); writeFileSync(process.env.ROLES_TOUCH_FILE, "concurrency: 3\\n"); }',
      'const r = spawnSync(process.execPath, [process.env.ROLES_REAL_CLAUDE, ...process.argv.slice(2)], { stdio: "inherit" });',
      "process.exit(r.status ?? 1);",
      "",
    ].join("\n"), { mode: 0o755 });
    const flag = join(tmp, "touched");
    rmSync(flag, { force: true });
    Object.assign(process.env, { ROLES_TOUCH_FLAG: flag, ROLES_TOUCH_FILE: configFile(), ROLES_REAL_CLAUDE: resolve("tests/fixtures/fake-claude.mjs") });
    const was = ctx.opts.claudeBin;
    ctx.opts.claudeBin = wrapper;
    try {
      const refused = await call(admin, "PUT", "/api/agent-roles", { coder: "sonnet" });
      expect(refused.status).toBe(409);
      expect(text()).toBe("concurrency: 3\n");
      expect(reloaded).toBe(0);
      // the next try probes the file as it is now and saves
      const saved = await call(admin, "PUT", "/api/agent-roles", { coder: "sonnet" });
      expect(saved.status).toBe(200);
      expect(text()).toContain("concurrency: 3");
      expect(text()).toMatch(/coder: sonnet/);
    } finally {
      ctx.opts.claudeBin = was;
      for (const k of ["ROLES_TOUCH_FLAG", "ROLES_TOUCH_FILE", "ROLES_REAL_CLAUDE"]) delete process.env[k];
    }
  });

  it("answers 400 for a bad body and 403 for a user", async () => {
    expect((await call(admin, "PUT", "/api/agent-roles", { coder: 5 })).status).toBe(400);
    expect((await call(admin, "PUT", "/api/agent-roles", {})).status).toBe(400);
    expect((await call(user, "GET", "/api/agent-roles")).status).toBe(403);
    expect((await call(user, "PUT", "/api/agent-roles", { coder: "opus" })).status).toBe(403);
  });
});

describe("one repository", () => {
  it("sets its own reviewer, then goes back to the Foundry setting; a local repository is refused", async () => {
    expect((await call(user, "POST", "/api/repos", { name: "acme/app" })).status).toBe(201);
    const all = await call(admin, "GET", "/api/admin/repos");
    const id = all.body.find((r: any) => r.url?.includes("acme/app")).id as string;
    const url = `/api/admin/repos/${id}/agent-roles`;
    const read = await call(admin, "GET", url);
    expect(read.body).toMatchObject({ repository: "acme/app", own: { coder: null, reviewer: null } });
    expect(read.body.defaults.reviewer.label).toBe("Foundry setting: Codex");
    const put = await call(admin, "PUT", url, { reviewer: "opus" }, read.version);
    expect(put.status).toBe(200);
    expect(put.body.own).toEqual({ coder: null, reviewer: "opus" });
    expect(text()).toContain("acme/app");
    expect((await call(admin, "PUT", url, { coder: null, reviewer: null })).status).toBe(200);
    expect(text()).not.toContain("acme/app");
    expect((await call(user, "GET", url)).status).toBe(403);
    expect((await call(admin, "GET", "/api/admin/repos/00000000-0000-4000-8000-000000000000/agent-roles")).status).toBe(404);
  });
});
