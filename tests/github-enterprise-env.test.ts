// GitHub Enterprise Server (#1729): pure checks of the gh and git environments and of the certificate codes. No repository, no process.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CODES, classifyGh, classifyGit, enterpriseGhEnv, enterpriseGitEnv, messageFor } from "../src/repos/connect.js";

const HOST = "ghe.example.com";
const CA = "/etc/ssl/ghe-ca.pem";
// clearly fake: a prefix and a length that pass the validation, nothing else
const TOKEN = `ghp_${"EXAMPLE".repeat(6)}`;
const AMBIENT = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ghe-env-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The environment a child gets: the process environment with the Enterprise overrides applied, as gh.ts merges them. */
const merged = (over: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const out: NodeJS.ProcessEnv = { ...process.env, ...over };
  for (const [k, v] of Object.entries(over)) if (v === undefined) delete out[k];
  return out;
};

describe("enterpriseGhEnv", () => {
  it("a stored token goes in GH_ENTERPRISE_TOKEN; the other Enterprise variable is removed, and the github.com ones too", () => {
    const t = enterpriseGhEnv(HOST, "github-token", TOKEN, dir, CA);
    expect(t.GH_HOST).toBe(HOST);
    expect(t.GH_ENTERPRISE_TOKEN).toBe(TOKEN);
    expect(t.SSL_CERT_FILE).toBe(CA);
    expect(readdirSync(t.GH_CONFIG_DIR!)).toEqual([]);
    for (const k of ["GH_TOKEN", "GITHUB_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const) {
      expect(k in t, k).toBe(true); // given as undefined: the call removes the inherited value
      expect(t[k], k).toBeUndefined();
    }
    expect(enterpriseGhEnv(HOST, "github-token", TOKEN, dir).SSL_CERT_FILE).toBeUndefined();
  });

  it("with a stored token, ambient canaries of every token variable never reach the call", () => {
    const canaries = Object.fromEntries(AMBIENT.map((k) => [k, `canary-${k}`])) as NodeJS.ProcessEnv;
    const env = merged({ ...canaries, ...enterpriseGhEnv(HOST, "github-token", TOKEN, dir, CA) });
    expect(env.GH_ENTERPRISE_TOKEN).toBe(TOKEN);
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.GITHUB_ENTERPRISE_TOKEN).toBeUndefined();
  });

  it("none keeps the host's own login: both Enterprise variables are inherited, only the github.com ones are removed", () => {
    const canaries = Object.fromEntries(AMBIENT.map((k) => [k, `canary-${k}`])) as NodeJS.ProcessEnv;
    const n = enterpriseGhEnv(HOST, "none", undefined, dir);
    expect(n.GH_HOST).toBe(HOST);
    expect(n.GH_CONFIG_DIR).toBeUndefined();
    expect("GH_ENTERPRISE_TOKEN" in n).toBe(false);
    expect("GITHUB_ENTERPRISE_TOKEN" in n).toBe(false);
    const env = merged({ ...canaries, ...n });
    expect(env.GH_ENTERPRISE_TOKEN).toBe("canary-GH_ENTERPRISE_TOKEN");
    expect(env.GITHUB_ENTERPRISE_TOKEN).toBe("canary-GITHUB_ENTERPRISE_TOKEN");
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });
});

describe("enterpriseGitEnv", () => {
  it("git gets the CA file for that host only", () => {
    expect(enterpriseGitEnv(HOST, undefined)).toEqual({});
    expect(enterpriseGitEnv(HOST, CA)).toEqual({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.https://${HOST}/.sslCAInfo`, GIT_CONFIG_VALUE_0: CA });
  });
});

describe("certificate failures", () => {
  it("are bad-cert, and the message holds no path", () => {
    expect(classifyGit("clone", `fatal: unable to access 'https://${HOST}/acme/app/': SSL certificate problem: unable to get local issuer certificate`, { method: "github-token" })).toBe("bad-cert");
    expect(classifyGit("clone", "server certificate verification failed. CAfile: /x/ca.pem", { method: "none" })).toBe("bad-cert");
    expect(classifyGit("clone", `fatal: unable to access 'https://${HOST}/x/': SSL: certificate verification failed (result: 5)`, { method: "https-token" })).toBe("bad-cert");
    expect(classifyGit("clone", `fatal: unable to access 'https://${HOST}/x/': SSL peer certificate or SSH remote key was not OK`, { method: "https-token" })).toBe("bad-cert");
    expect(classifyGh("repo", { stderr: `error connecting to ${HOST}: Get "https://${HOST}/api/v3/": tls: failed to verify certificate: x509: certificate signed by unknown authority` }, "github-token")).toBe("bad-cert");
    expect(classifyGh("repo", { stderr: "error connecting to api.github.com" }, "github-token")).toBe("unreachable");
    expect(CODES).toContain("bad-cert");
    expect(messageFor("bad-cert", "github-token")).not.toContain("/");
    expect(messageFor("bad-cert", "github-token")).toContain("github_enterprise");
  });
});
