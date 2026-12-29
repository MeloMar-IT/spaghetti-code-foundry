// GitHub Enterprise Server (#1729): the connection test on an Enterprise host, with the fake gh. No real host.
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type ConnectInput, type ConnectOpts, testConnection } from "../src/repos/connect.js";
import { fakeGithub } from "./helpers/fake-github.js";

const HOST = "ghe.example.com";
const CA = "/etc/ssl/ghe-ca.pem";
const URL = `https://${HOST}/acme/app`;
const TOKEN = `ghp_${"EXAMPLE".repeat(6)}`;
const KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nZmFrZSBrZXkgbGluZQ==\n-----END OPENSSH PRIVATE KEY-----";
const ENT = { host: HOST, caFile: CA };
// the variables a test may change; each is put back after the test
const TOUCHED = ["TMPDIR", "SCF_CONNECT_REMOTE", "FAKE_GH_HOST_LOG", "FAKE_GH_AUTH_LOG", "FACTORY_GH_BIN", "GH_TOKEN", "GITHUB_TOKEN", "GH_HOST", "GH_CONFIG_DIR"] as const;

// fakeGithub() builds one git remote and swaps process.env for a copy: built once for the file, restored at the end
const realEnv = process.env;
let fg: ReturnType<typeof fakeGithub>;
let logs: string;
let scratch: string;
// the folder of the logs of one test
let saved: Record<string, string | undefined>;
let hostLog: string;
let authLog: string;

beforeAll(() => {
  fg = fakeGithub();
});
afterAll(() => {
  fg.restore();
  process.env = realEnv;
});

beforeEach(() => {
  saved = Object.fromEntries(TOUCHED.map((k) => [k, process.env[k]]));
  logs = mkdtempSync(join(tmpdir(), "ghe-logs-"));
  scratch = mkdtempSync(join(tmpdir(), "ghe-tmp-"));
  hostLog = join(logs, "host.log");
  authLog = join(logs, "auth.log");
  writeFileSync(hostLog, "");
  writeFileSync(authLog, "");
  Object.assign(process.env, {
    TMPDIR: scratch,
    SCF_CONNECT_REMOTE: fg.remote,
    FAKE_GH_HOST_LOG: hostLog,
    FAKE_GH_AUTH_LOG: authLog,
    FACTORY_GH_BIN: join(process.cwd(), "tests/fixtures/fake-gh.sh"),
  });
  delete process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;
  delete process.env.GH_HOST;
  delete process.env.GH_CONFIG_DIR;
});
afterEach(() => {
  for (const k of TOUCHED) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(scratch, { recursive: true, force: true });
  rmSync(logs, { recursive: true, force: true });
});

const run = (input: Partial<ConnectInput> = {}, opts: ConnectOpts = {}) => testConnection({ url: URL, method: "github-token", secret: TOKEN, ...input }, opts);
const lines = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean);
const leftovers = () => readdirSync(scratch);

describe("testConnection on an Enterprise host", () => {
  it("github-token: every gh call goes to the host with its CA file and the token, and no github.com token is passed", async () => {
    process.env.GH_TOKEN = "ambient-canary";
    process.env.GITHUB_TOKEN = "ambient-canary";
    const r = await run({ url: URL }, { enterprise: ENT });
    expect(r.checks.map((c) => [c.check, c.ok])).toEqual([["clone", true], ["push", true], ["github-api", true]]);
    const calls = lines(hostLog);
    expect(calls).toHaveLength(3);
    for (const l of calls) {
      const [h, ca, args] = l.split("\t");
      expect(h).toBe(HOST);
      expect(ca).toBe(CA);
      expect(args).toContain(`--hostname ${HOST}`);
    }
    expect(calls.filter((l) => l.includes("/issues?"))).toHaveLength(1);
    expect(calls.filter((l) => l.includes("/pulls?"))).toHaveLength(1);
    const auth = lines(authLog);
    expect(auth).toHaveLength(3);
    for (const l of auth) expect(l.split("\t").slice(0, 3)).toEqual(["-", "-", TOKEN]);
    expect(JSON.stringify(r)).not.toContain(CA);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(leftovers()).toEqual([]);
  });

  it("none: gh gets the host and no github.com token", async () => {
    process.env.GH_TOKEN = "ambient-canary";
    const r = await run({ url: URL, method: "none", secret: undefined }, { enterprise: { host: HOST } });
    expect(r.ok).toBe(true);
    const calls = lines(hostLog);
    expect(calls).toHaveLength(3);
    for (const l of calls) expect(l.split("\t").slice(0, 2)).toEqual([HOST, "-"]);
    for (const l of lines(authLog)) expect(l.split("\t")[0]).toBe("-");
  });

  it("https-token and ssh-deploy-key are git only: no gh process", async () => {
    const a = await run({ url: URL, method: "https-token", username: "bob", secret: TOKEN }, { enterprise: ENT });
    expect(a.checks.map((c) => c.check)).toEqual(["clone", "push"]);
    const b = await run({ url: `git@${HOST}:acme/app.git`, method: "ssh-deploy-key", secret: KEY }, { enterprise: ENT });
    expect(b.checks.find((c) => c.check === "github-api")).toMatchObject({ skipped: true, code: "deploy-key" });
    expect(lines(hostLog)).toEqual([]);
  });

  it("a github-token host that is no longer listed: no gh call, and the API check fails with its own code", async () => {
    const r = await run({ url: URL });
    expect(lines(hostLog)).toEqual([]);
    expect(r.checks.find((c) => c.check === "github-api")).toMatchObject({ ok: false, code: "host-not-listed" });
    expect(JSON.stringify(r)).not.toContain(CA);
  });

  it("none on another host without enterprise has no API check, as before", async () => {
    const r = await run({ url: URL, method: "none", secret: undefined });
    expect(r.checks.map((c) => c.check)).toEqual(["clone", "push"]);
    expect(lines(hostLog)).toEqual([]);
  });
});

// a plugin code platform host (#2006): the CA file goes to git for that host only, and never into an answer
describe("testConnection on a plugin platform host", () => {
  const PHOST = "gitlab.example.com";
  const CA2 = "/etc/ssl/platform-ca-private.pem";
  const PCA = { host: PHOST, caFile: CA2 };
  let tools: string;
  let caLog: string;
  let wrapper: string;
  let certFail: string;

  beforeAll(() => {
    tools = mkdtempSync(join(tmpdir(), "platform-git-"));
    wrapper = join(tools, "git-wrapper");
    writeFileSync(wrapper, '#!/bin/sh\nprintf \'%s\\t%s\\n\' "${GIT_CONFIG_KEY_0:-}" "${GIT_CONFIG_VALUE_0:-}" >> "$GITCA_LOG"\nexec git "$@"\n', { mode: 0o700 });
    certFail = join(tools, "git-cert-fail");
    writeFileSync(certFail, `#!/bin/sh\nprintf '%s\\t%s\\n' "\${GIT_CONFIG_KEY_0:-}" "\${GIT_CONFIG_VALUE_0:-}" >> "$GITCA_LOG"\necho "fatal: unable to access: error setting certificate file: ${CA2}" >&2\nexit 128\n`, { mode: 0o700 });
  });
  afterAll(() => {
    rmSync(tools, { recursive: true, force: true });
  });
  beforeEach(() => {
    caLog = join(logs, "ca.log");
    writeFileSync(caLog, "");
    process.env.GITCA_LOG = caLog;
  });
  afterEach(() => {
    delete process.env.GITCA_LOG;
  });

  it("gives every git process the CA file of that host only, and runs no gh", async () => {
    const r = await run({ url: `https://${PHOST}/group/app`, method: "https-token", username: "bob", secret: TOKEN }, { platformCa: PCA, git: wrapper });
    expect(r.checks.map((c) => [c.check, c.ok])).toEqual([["clone", true], ["push", true]]);
    const seen = lines(caLog);
    expect(seen.length).toBeGreaterThan(0);
    for (const l of seen) expect(l).toBe(`http.https://${PHOST}/.sslCAInfo\t${CA2}`);
    expect(lines(hostLog)).toEqual([]);
    expect(JSON.stringify(r)).not.toContain(CA2);
  });

  it("gives git no CA file for another host", async () => {
    const r = await run({ url: "https://other.example.com/group/app", method: "https-token", username: "bob", secret: TOKEN }, { platformCa: PCA, git: wrapper });
    expect(r.ok).toBe(true);
    const seen = lines(caLog);
    expect(seen.length).toBeGreaterThan(0);
    for (const l of seen) expect(l).toBe("\t");
  });

  it("a certificate error naming the CA path is bad-cert and the path is not in the result", async () => {
    const r = await run({ url: `https://${PHOST}/group/app`, method: "https-token", username: "bob", secret: TOKEN }, { platformCa: PCA, git: certFail });
    expect(r.ok).toBe(false);
    expect(r.checks[0]).toMatchObject({ check: "clone", ok: false, code: "bad-cert" });
    expect(lines(caLog)[0]).toBe(`http.https://${PHOST}/.sslCAInfo\t${CA2}`);
    expect(JSON.stringify(r)).not.toContain(CA2);
    expect(r.checks[0]?.message).toContain("code_platform_hosts");
  });
});
