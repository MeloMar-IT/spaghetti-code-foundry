// Plugin platform hosts (#2059, follow-up of #2006): real git over local HTTPS. The listed CA is trusted, another CA is refused,
// an unlisted host never gets the CA, and git itself keeps the CA to its own host. Nothing leaves this computer: git reaches the
// local server through a local CONNECT proxy, and every host name ends in `.invalid`.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Egress } from "../src/engine/egress.js";
import { hasHttpBackend, makeBareRepo, startHttpsGit, type HttpsGit } from "./helpers/https-git.js";
import { signInAs, type TestSession } from "./helpers/session.js";
import { selfSignedCert } from "./helpers/self-signed-cert.js";

const GITLAB = "gitlab.scf-test.invalid";
const GITEA = "gitea.scf-test.invalid";
const OTHER = "other.scf-test.invalid";
const TOKEN = "fake-token-for-test"; // clearly fake placeholder
const ENV_KEYS = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "SCF_CONNECT_REMOTE", "FACTORY_HOME"] as const;

const backend = hasHttpBackend();
const inCi = Boolean(process.env.CI);

if (!backend && inCi) {
  it("needs git-http-backend in CI (the real-git test cannot be skipped there)", () => {
    expect(backend, "this git has no git-http-backend: install the full git package").toBe(true);
  });
}

describe.skipIf(!backend)(`real git over HTTPS${backend ? "" : " (skipped: this git has no git-http-backend)"}`, () => {
  const saved: Record<string, string | undefined> = {};
  let tmp = "";
  let caGood = "";
  let caWrong = "";
  let srv: HttpsGit | undefined;
  let proxy: Egress | undefined;
  let connects = 0;
  let stopServer: (() => Promise<void>) | undefined;
  let base = "";
  let admin: TestSession;
  const logs: string[] = [];
  let connectMod: typeof import("../src/repos/connect.js");

  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    try {
      for (const k of ["NO_PROXY", "no_proxy", "ALL_PROXY", "all_proxy", "SCF_CONNECT_REMOTE"]) delete process.env[k];
      tmp = mkdtempSync(join(tmpdir(), "factory-platform-https-"));
      const names = [GITLAB, GITEA, OTHER];
      const good = selfSignedCert({ names });
      const wrong = selfSignedCert({ names });
      caGood = join(tmp, "ca-good.pem");
      caWrong = join(tmp, "ca-wrong.pem");
      writeFileSync(caGood, good.cert);
      writeFileSync(caWrong, wrong.cert);
      const root = join(tmp, "repos");
      makeBareRepo(root, "group/app");
      srv = await startHttpsGit({ key: good.key, cert: good.cert, root });
      const port = srv.port;
      const { startEgress } = await import("../src/engine/egress.js");
      proxy = await startEgress(["*.scf-test.invalid"], {
        lookup: async () => ["93.184.216.34"],
        connect: () => {
          connects++;
          return netConnect({ port, host: "127.0.0.1" });
        },
      });
      process.env.HTTPS_PROXY = `http://127.0.0.1:${proxy.port}`;
      process.env.https_proxy = process.env.HTTPS_PROXY;
      const home = join(tmp, "home");
      mkdirSync(home, { recursive: true });
      process.env.FACTORY_HOME = home; // read at import time, so import afterwards
      writeFileSync(join(home, "config.yaml"), `code_platform_hosts:\n  - platform: gitlab\n    host: ${GITLAB}\n    ca_file: ${caGood}\n  - platform: gitea\n    host: ${GITEA}\n    ca_file: ${caWrong}\n`);
      connectMod = await import("../src/repos/connect.js");
      const { startTestServer } = await import("./helpers/port.js");
      const started = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), watchers: false, claudeBin: resolve("tests/fixtures/fake-claude.mjs"), log: (m) => void logs.push(m) });
      stopServer = started.close;
      base = started.base;
      admin = await signInAs(base);
    } catch (e) {
      await cleanup();
      throw e;
    }
  }, 60_000);

  async function cleanup(): Promise<void> {
    const errors: unknown[] = [];
    const step = async (fn: () => Promise<void> | undefined) => {
      try {
        await fn();
      } catch (e) {
        errors.push(e);
      }
    };
    try {
      await step(() => stopServer?.());
      await step(() => proxy?.close());
      await step(() => srv?.close());
    } finally {
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    }
    if (errors.length > 0) throw errors[0];
  }
  afterAll(cleanup, 30_000);

  const call = (method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...admin.headers(method) }, body: body ? JSON.stringify(body) : undefined });

  /** Real git `clone` with the environment `env` adds; the answer is classified like the connection test does. */
  const realClone = (url: string, extra: Record<string, string>) =>
    new Promise<{ code: number; stderr: string }>((done, fail) => {
      const env: NodeJS.ProcessEnv = {};
      for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
      Object.assign(env, { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "https", ...extra });
      const into = join(mkdtempSync(join(tmpdir(), "factory-platform-clone-")), "repo");
      const child = execFile("git", ["clone", "--depth", "1", "--quiet", "--", url, into], { env, timeout: 20_000, killSignal: "SIGKILL" }, (err, _out, stderr) => {
        rmSync(join(into, ".."), { recursive: true, force: true });
        if (!err) return done({ code: 0, stderr });
        const e = err as NodeJS.ErrnoException;
        if (e.code === "ENOENT") return fail(err);
        done({ code: typeof e.code === "number" ? e.code : -1, stderr });
      });
      child.stdin?.end();
    });

  const codes = (r: { checks: { check: string; code: string }[] }) => r.checks.map((c) => [c.check, c.code]);

  describe("host scoping of the CA (enterpriseGitEnv, real git)", () => {
    it("trusts the CA on its own host", async () => {
      const before = connects;
      const r = await realClone(`https://${GITLAB}/group/app`, connectMod.enterpriseGitEnv(GITLAB, caGood));
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      expect(connects).toBeGreaterThan(before); // the proxy was used, so the answer came through the local server
    });

    it("does not trust it on another host", async () => {
      const r = await realClone(`https://${OTHER}/group/app`, connectMod.enterpriseGitEnv(GITLAB, caGood));
      expect(r.code).not.toBe(0);
      expect(connectMod.classifyGit("clone", r.stderr, { method: "https-token" })).toBe("bad-cert");
    });
  });

  describe("testConnection", () => {
    const input = (host: string) => ({ url: `https://${host}/group/app`, method: "https-token" as const, username: "me", secret: TOKEN });

    it("reads and writes with the listed CA", async () => {
      const r = await connectMod.testConnection(input(GITLAB), { platformCa: { host: GITLAB, caFile: caGood } });
      expect(r.checks.map((c) => [c.check, c.ok])).toEqual([["clone", true], ["push", true]]);
    });

    it("sends no CA to another host (git's own scoping is the case above)", async () => {
      const r = await connectMod.testConnection(input(OTHER), { platformCa: { host: GITLAB, caFile: caGood } });
      expect(codes(r)[0]).toEqual(["clone", "bad-cert"]);
    });

    it("refuses a different CA, and the answer holds no path", async () => {
      const r = await connectMod.testConnection(input(GITLAB), { platformCa: { host: GITLAB, caFile: caWrong } });
      expect(codes(r)[0]).toEqual(["clone", "bad-cert"]);
      expect(JSON.stringify(r)).not.toContain(tmp);
    });
  });

  describe("API", () => {
    /** Adds a repository, tests it, and always removes it again. */
    async function viaApi(body: Record<string, unknown>) {
      const added = await call("POST", "/api/repos", { method: "https-token", username: "me", token: TOKEN, ...body });
      const addedText = await added.text();
      expect(added.status, addedText).toBe(201);
      const id = (JSON.parse(addedText) as { id: string }).id;
      try {
        logs.length = 0;
        const tested = await call("POST", `/api/repos/${id}/test`);
        const text = await tested.text();
        expect(tested.status, text).toBe(200);
        const listed = await (await call("GET", "/api/repos")).text();
        const all = [addedText, text, listed, logs.join("\n")].join("\n");
        for (const secret of [tmp, caGood, caWrong, TOKEN]) expect(all).not.toContain(secret);
        return JSON.parse(text) as { ok: boolean; checks: { check: string; code: string; ok: boolean }[] };
      } finally {
        const removed = await call("DELETE", `/api/repos/${id}`);
        expect(removed.status).toBe(200);
      }
    }

    it("a platform name with the right CA: clone and push work", async () => {
      const r = await viaApi({ platform: "gitlab", name: "group/app" });
      expect(r.ok).toBe(true);
      expect(r.checks.map((c) => [c.check, c.ok])).toEqual([["clone", true], ["push", true]]);
    });

    it("a platform name with a different CA: the certificate is refused", async () => {
      const r = await viaApi({ platform: "gitea", name: "group/app" });
      expect(r.ok).toBe(false);
      expect(codes(r)[0]).toEqual(["clone", "bad-cert"]);
    });

    it("an unlisted host: the certificate is refused", async () => {
      const r = await viaApi({ url: `https://${OTHER}/group/app` });
      expect(r.ok).toBe(false);
      expect(codes(r)[0]).toEqual(["clone", "bad-cert"]);
    });
  });

  describe("the server", () => {
    it("answers a missing repository without a certificate error, and leaves no child running", async () => {
      const r = await connectMod.testConnection({ url: `https://${GITLAB}/group/missing`, method: "https-token", username: "me", secret: TOKEN }, { platformCa: { host: GITLAB, caFile: caGood } });
      const clone = r.checks[0];
      expect(clone?.ok).toBe(false);
      expect(clone?.code).not.toBe("bad-cert");
      expect(srv?.liveChildren()).toBe(0);
    });
  });
});
