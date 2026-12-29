// Hosts of self-hosted plugin code platforms (#2006): the config key, its helpers and the address of a repository by platform name.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { enterpriseIdsPath } from "../src/auth/repo-enterprise.js";
import { parseRepoUrl, platformRepoAddress, platformRepoOf } from "../src/auth/repo-url.js";
import { NEEDS_TOKEN, NO_RUN_OWNER, PLATFORM_CA_UNUSABLE, PLATFORM_ENTERPRISE_RECORD, PLATFORM_METHOD_REFUSED, TOKEN_UNREADABLE, addRepo, repoAccess, reposPath } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { platformCaUsable, platformHostByName, platformHostForUrl, platformHostOf } from "../src/code-platforms/project.js";
import { ConfigSchema, parseConfigText } from "../src/config.js";
import { ENTERPRISE_RUNS_LATER, HELPER, PLATFORM_HOST_MISMATCH, githubHostRefused, repoTokenEnv, stepRepoAccess } from "../src/engine/repo-access.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { selfSignedCert } from "./helpers/self-signed-cert.js";
import { TEST_PASSWORD } from "./helpers/session.js";
import { configView, withStoredPlatformHosts } from "../src/server/config-view.js";
import { connectHosts } from "../src/server/api-repos.js";

const GL = { platform: "gitlab", host: "gitlab.example.com", ca_file: "/etc/ssl/platform-ca.pem" };
const parse = (hosts: unknown, extra: Record<string, unknown> = {}) => ConfigSchema.safeParse({ code_platform_hosts: hosts, ...extra });

describe("code_platform_hosts in ConfigSchema", () => {
  it("defaults to an empty list and accepts the example, with and without a CA file", () => {
    expect(ConfigSchema.parse({}).code_platform_hosts).toEqual([]);
    expect(parse([GL]).success).toBe(true);
    expect(parse([{ platform: "gitlab", host: "gitlab.example.com" }]).success).toBe(true);
  });

  it.each([
    ["the platform github", [{ ...GL, platform: "github" }]],
    ["an upper-case platform", [{ ...GL, platform: "GitLab" }]],
    ["an empty platform", [{ ...GL, platform: "" }]],
    ["github.com", [{ ...GL, host: "github.com" }]],
    ["a *.ghe.com host", [{ ...GL, host: "acme.ghe.com" }]],
    ["an upper-case host", [{ ...GL, host: "GitLab.example.com" }]],
    ["a host with a scheme", [{ ...GL, host: "https://gitlab.example.com" }]],
    ["a host with a port", [{ ...GL, host: "gitlab.example.com:8443" }]],
    ["a host with a path", [{ ...GL, host: "gitlab.example.com/x" }]],
    ["a relative ca_file", [{ ...GL, ca_file: "ca.pem" }]],
    ["a control character in ca_file", [{ ...GL, ca_file: "/etc/\u0007x.pem" }]],
    ["a C1 control character in ca_file", [{ ...GL, ca_file: "/etc/ssl/ca\u0085.pem" }]],
    ["a DEL character in ca_file", [{ ...GL, ca_file: "/etc/ssl/ca\u007f.pem" }]],
    ["a control-E character in ca_file", [{ ...GL, ca_file: "/etc/ssl/ca\u0005.pem" }]],
    ["the first C1 character in ca_file", [{ ...GL, ca_file: "/etc/ssl/ca\u0080.pem" }]],
    ["the last C1 character in ca_file", [{ ...GL, ca_file: "/etc/ssl/ca\u009f.pem" }]],
    ["an unknown key", [{ ...GL, token: "x" }]],
    ["the same platform twice", [GL, { ...GL, host: "other.example.com" }]],
    ["the same host twice", [GL, { ...GL, platform: "gitea" }]],
    ["21 entries", Array.from({ length: 21 }, (_, i) => ({ platform: `p${i}`, host: `h${i}.example.com` }))],
  ])("refuses %s", (_name, hosts) => {
    expect(parse(hosts).success).toBe(false);
  });

  it("refuses a C1 control character in the ca_file of github_enterprise, and accepts a plain path", () => {
    const ghe = (ca_file: string) => ConfigSchema.safeParse({ github_enterprise: [{ host: "ghe.example.com", ca_file }] }).success;
    expect(ghe("/etc/ssl/ca\u0085.pem")).toBe(false);
    expect(ghe("/etc/ssl/ghe-ca.pem")).toBe(true);
  });

  it("refuses a host that is also in github_enterprise, at the path of the host", () => {
    const r = parse([GL], { github_enterprise: [{ host: GL.host }] });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.issues.map((i) => i.path.join("."))).toContain("code_platform_hosts.0.host");
  });

  it("keeps the message of github_enterprise for github.com", () => {
    const r = ConfigSchema.safeParse({ github_enterprise: [{ host: "github.com" }] });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.issues.map((i) => i.message)).toContain("github.com and *.ghe.com are not GitHub Enterprise Server hosts");
  });
});

describe("configView and withStoredPlatformHosts", () => {
  it("configView shows neither the key nor the CA path", () => {
    const view = configView(ConfigSchema.parse({ code_platform_hosts: [GL] }));
    expect(Object.hasOwn(view, "code_platform_hosts")).toBe(false);
    expect(JSON.stringify(view)).not.toContain(GL.ca_file);
  });

  it("puts the stored list back without changing the body", () => {
    const body = { concurrency: 3 };
    const out = withStoredPlatformHosts(body, [GL]);
    expect(out).toEqual({ concurrency: 3, code_platform_hosts: [GL] });
    expect(body).toEqual({ concurrency: 3 });
  });

  it("returns the same body when the list is empty or the body is not an object", () => {
    const body = { concurrency: 3 };
    expect(withStoredPlatformHosts(body, [])).toBe(body);
    expect(withStoredPlatformHosts(null, [GL])).toBeNull();
  });
});

describe("platformRepoOf and platformRepoAddress", () => {
  it.each(["group/app", "group/sub/app", "Group/App.git"])("accepts %s", (n) => {
    expect(platformRepoOf(n)).toBe(n);
  });

  it.each(["app", "", "a//b", "/a/b", "a/b/", "a/../b", "a/./b", "a/%2e/b", "a/b?x", "a/b\u0000", "a/b\u0085", " a/b", 7, null, `a/${"b".repeat(299)}`])("refuses %j", (n) => {
    expect(platformRepoOf(n)).toBeUndefined();
  });

  it("writes the https and the ssh form, and both parse to the same repository", () => {
    const https = platformRepoAddress("gitlab.example.com", "group/app", "https-token");
    const ssh = platformRepoAddress("gitlab.example.com", "group/app", "ssh-deploy-key");
    expect(https).toBe("https://gitlab.example.com/group/app");
    expect(ssh).toBe("git@gitlab.example.com:group/app");
    expect(parseRepoUrl(https).key).toBe(parseRepoUrl(ssh).key);
  });
});

describe("platformHostByName and platformHostForUrl", () => {
  const config = ConfigSchema.parse({ code_platform_hosts: [GL] });

  it("finds a listed platform by name only", () => {
    expect(platformHostByName(config, "gitlab")).toEqual(GL);
    expect(platformHostByName(config, "jira")).toBeUndefined();
    expect(platformHostByName(config, "github")).toBeUndefined();
    expect(platformHostByName(config, null)).toBeUndefined();
    expect(platformHostByName(config, 7)).toBeUndefined();
  });

  it("finds the entry of an https or ssh address on its host", () => {
    expect(platformHostForUrl(config, "https://gitlab.example.com/a/b")).toEqual(GL);
    expect(platformHostForUrl(config, "git@gitlab.example.com:a/b")).toEqual(GL);
    expect(platformHostForUrl(config, "https://other.example.com/a/b")).toBeUndefined();
    expect(platformHostForUrl(config, "acme/app")).toBeUndefined();
    expect(platformHostForUrl(config, "not an address")).toBeUndefined();
  });
});

describe("connectHosts", () => {
  const config = ConfigSchema.parse({
    github_enterprise: [{ host: "ghe.example.com", ca_file: "/etc/ssl/ghe.pem" }],
    code_platform_hosts: [GL, { platform: "gitea", host: "gitea.example.com" }],
  });

  it("picks the Enterprise options, the platform CA, or nothing", () => {
    expect(connectHosts(config, "https://ghe.example.com/acme/app")).toEqual({ enterprise: { host: "ghe.example.com", caFile: "/etc/ssl/ghe.pem" } });
    expect(connectHosts(config, "https://gitlab.example.com/group/app")).toEqual({ platformCa: { host: GL.host, caFile: GL.ca_file } });
    expect(connectHosts(config, "https://gitea.example.com/group/app")).toEqual({});
    expect(connectHosts(config, "https://other.example.com/group/app")).toEqual({});
  });
});

describe("going back to an older version", () => {
  // The top-level keys the config schema had before #2006 (commit 26a71a9c, the parent of ed58351a), cut down to the keys of
  // this text. Like then, the object is strict: an unknown top-level key, such as code_platform_hosts, refuses the whole file.
  const OLD_TOP_KEYS = z
    .object({
      concurrency: z.number(),
      github_enterprise: z.array(z.object({ host: z.string(), ca_file: z.string().optional() }).strict()),
      code_platform: z.object({ repositories: z.record(z.string(), z.string()) }).strict(),
    })
    .strict();
  const TOP = "concurrency: 3\ngithub_enterprise:\n  - host: ghe.example.com\n";
  const BLOCK = "code_platform_hosts:\n  - platform: gitlab\n    host: gitlab.example.com\n    ca_file: /etc/ssl/platform-ca.pem\n";
  const BOTTOM = "code_platform:\n  repositories:\n    acme/app: gitlab\n";

  it("is refused by the older schema with the block, accepted without it, and restoring the block keeps every other setting", () => {
    const withBlock = OLD_TOP_KEYS.safeParse(parseYaml(TOP + BLOCK + BOTTOM));
    expect(withBlock.success).toBe(false);
    expect(JSON.stringify(withBlock.error?.issues)).toContain("code_platform_hosts");
    expect(OLD_TOP_KEYS.safeParse(parseYaml(TOP + BOTTOM)).success).toBe(true);

    const without = parseConfigText(TOP + BOTTOM);
    expect(without.code_platform_hosts).toEqual([]);
    const full = parseConfigText(TOP + BLOCK + BOTTOM);
    expect(full.code_platform_hosts).toEqual([GL]);
    expect({ ...full, code_platform_hosts: [] }).toEqual(without);
    expect(full.concurrency).toBe(3);
    expect(full.code_platform.repositories["acme/app"]).toBe("gitlab");
  });
});

// ---- runs on a code platform host (#2007) ----
const HOSTED = ConfigSchema.parse({ code_platform: { repositories: { "acme/app": "gitlab", "acme/plain": "github" } }, code_platform_hosts: [GL, { platform: "gitea", host: "gitea.example.com" }] });
const NO_HOST = ConfigSchema.parse({ code_platform: { repositories: { "acme/app": "other" } } });

describe("platformHostOf", () => {
  it("gives the host of a mapped platform, also for a mixed-case name with .git", () => {
    expect(platformHostOf(HOSTED, "acme/app")).toEqual(GL);
    expect(platformHostOf(HOSTED, "Acme/App.git")).toEqual(GL);
  });

  it("gives nothing for github, an unmapped repository, a platform with no host or no repository", () => {
    expect(platformHostOf(HOSTED, "acme/plain")).toBeUndefined();
    expect(platformHostOf(HOSTED, "acme/unmapped")).toBeUndefined();
    expect(platformHostOf(NO_HOST, "acme/app")).toBeUndefined();
    expect(platformHostOf(HOSTED, undefined)).toBeUndefined();
  });
});

describe("platformCaUsable", () => {
  let dir: string;
  let pem: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ca-usable-"));
    pem = selfSignedCert().cert;
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, text: string): string => {
    const p = join(dir, name);
    writeFileSync(p, text);
    return p;
  };

  it("accepts a PEM certificate", () => {
    expect(platformCaUsable(file("good.pem", pem))).toBe(true);
  });

  it("refuses a missing file, a folder, text without a block, a garbage block and a file over 1 MiB", () => {
    expect(platformCaUsable(join(dir, "missing.pem"))).toBe(false);
    expect(platformCaUsable(dir)).toBe(false);
    expect(platformCaUsable(file("text.pem", "just text"))).toBe(false);
    expect(platformCaUsable(file("garbage.pem", "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n"))).toBe(false);
    expect(platformCaUsable(file("big.pem", `${pem}${"#".repeat(1024 * 1024)}`))).toBe(false);
  });

  it("refuses a link and a FIFO without waiting on it", () => {
    const good = file("target.pem", pem);
    symlinkSync(good, join(dir, "link.pem"));
    expect(platformCaUsable(join(dir, "link.pem"))).toBe(false);
    const fifo = join(dir, "fifo.pem");
    try {
      execFileSync("mkfifo", [fifo]);
    } catch {
      return; // no mkfifo here
    }
    expect(platformCaUsable(fifo)).toBe(false);
  });
});

describe("a repository on a code platform host", () => {
  const URL_HOSTED = "https://gitlab.example.com/acme/app";
  // the github.com namesake is an https-token record: a fake token, so no GitHub-shaped secret is in the test data
  const NAMESAKE_TOKEN = "fake-namesake-token-1";
  const PLATFORM_TOKEN = "fake-platform-token-1";
  const STEP = { id: "s", type: "shell", repo_access: true };
  let tmp: string;
  let kc: FakeKeychain;
  let ann: { id: string };
  let bob: { id: string };
  let ca: string;
  let saved: string | undefined;
  const cfg = () => ConfigSchema.parse({ code_platform: { repositories: { "acme/app": "gitlab" } }, code_platform_hosts: [{ ...GL, ca_file: ca }] });
  const host = () => ({ host: GL.host, ca_file: ca });
  const refusedReason = (a: { kind: string; reason?: string }): string | undefined => (a.kind === "refused" ? a.reason : undefined);
  const editRecords = (edit: (r: Record<string, unknown>) => void) => {
    const file = JSON.parse(readFileSync(reposPath(), "utf8")) as { repos: Record<string, unknown>[] };
    for (const r of file.repos) edit(r);
    writeFileSync(reposPath(), JSON.stringify(file));
  };

  beforeAll(async () => {
    saved = process.env.FACTORY_HOME;
    tmp = mkdtempSync(join(tmpdir(), "platform-access-"));
    process.env.FACTORY_HOME = join(tmp, "home");
    mkdirSync(process.env.FACTORY_HOME, { recursive: true });
    kc = fakeKeychain();
    ann = await createUser({ name: "Ann", email: "ann@example.com", password: TEST_PASSWORD, role: "user" });
    bob = await createUser({ name: "Bob", email: "bob@example.com", password: TEST_PASSWORD, role: "user" });
    ca = join(tmp, "ca.pem");
    writeFileSync(ca, selfSignedCert().cert);
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = saved;
    kc.remove();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("gives an https-token record as git-only access, and never the github.com namesake", () => {
    addRepo(ann.id, { url: "https://github.com/acme/app", method: "https-token", username: "ann", token: NAMESAKE_TOKEN });
    addRepo(ann.id, { url: URL_HOSTED, method: "https-token", username: "ann", token: PLATFORM_TOKEN });
    expect(repoAccess(ann.id, "acme/app", { host: host() })).toEqual({ kind: "token", token: PLATFORM_TOKEN, url: URL_HOSTED, username: "ann", gitOnly: true, caFile: ca });
    const plainAccess = repoAccess(ann.id, "acme/app");
    expect(plainAccess).toMatchObject({ kind: "token", token: NAMESAKE_TOKEN });
    expect(plainAccess).not.toHaveProperty("gitOnly");
  });

  it("gives no CA file when the host has none", () => {
    const a = repoAccess(ann.id, "acme/app", { host: { host: GL.host } });
    expect(a.kind).toBe("token");
    expect(a).not.toHaveProperty("caFile");
  });

  it("refuses with only a github.com record, and for an owner with no record", () => {
    expect(repoAccess(bob.id, "acme/app", { host: host(), unlisted: "admin-server" })).toEqual({ kind: "refused", reason: NEEDS_TOKEN });
    expect(repoAccess(bob.id, "acme/app", { host: host(), unlisted: "refuse" })).toEqual({ kind: "refused", reason: '"acme/app" is not one of your repositories' });
    addRepo(bob.id, { url: "https://github.com/acme/namesake", method: "https-token", username: "bob", token: NAMESAKE_TOKEN });
    expect(repoAccess(bob.id, "acme/namesake")).toMatchObject({ kind: "token", token: NAMESAKE_TOKEN });
    expect(repoAccess(bob.id, "acme/namesake", { host: host() })).toEqual({ kind: "refused", reason: NEEDS_TOKEN });
  });

  it("does not match a record on another port", () => {
    addRepo(bob.id, { url: "https://gitlab.example.com:8443/acme/ported", method: "https-token", username: "bob", token: PLATFORM_TOKEN });
    expect(repoAccess(bob.id, "acme/ported", { host: host() })).toEqual({ kind: "refused", reason: NEEDS_TOKEN });
  });

  it("refuses a record marked as Enterprise", () => {
    addRepo(ann.id, { url: "https://gitlab.example.com/acme/marked", method: "https-token", username: "ann", token: PLATFORM_TOKEN }, { enterpriseHosts: [GL.host] });
    expect(repoAccess(ann.id, "acme/marked", { host: host() })).toEqual({ kind: "refused", reason: PLATFORM_ENTERPRISE_RECORD });
  });

  it("fails closed when the marks cannot be settled or read", () => {
    const text = readFileSync(enterpriseIdsPath(), "utf8");
    try {
      rmSync(enterpriseIdsPath());
      expect(refusedReason(repoAccess(ann.id, "acme/app", { host: host() }))).toBe(TOKEN_UNREADABLE);
      writeFileSync(enterpriseIdsPath(), "{ not json");
      expect(refusedReason(repoAccess(ann.id, "acme/app", { host: host() }))).toBe(TOKEN_UNREADABLE);
    } finally {
      writeFileSync(enterpriseIdsPath(), text);
    }
    expect(repoAccess(ann.id, "acme/app", { host: host() }).kind).toBe("token");
  });

  it("refuses a GitHub method on the host (a record edited by hand)", () => {
    const id = addRepo(ann.id, { url: "https://gitlab.example.com/acme/edited", method: "https-token", username: "ann", token: PLATFORM_TOKEN }).id;
    editRecords((r) => {
      if (r.id === id) {
        r.method = "github-token";
        delete r.username;
      }
    });
    // a file the schema refuses is unreadable, which refuses just as well
    expect([PLATFORM_METHOD_REFUSED, TOKEN_UNREADABLE]).toContain(refusedReason(repoAccess(ann.id, "acme/edited", { host: host() })));
  });

  it("gives a deploy key record as a key", () => {
    addRepo(ann.id, { url: "git@gitlab.example.com:acme/keyed", method: "ssh-deploy-key" });
    expect(repoAccess(ann.id, "acme/keyed", { host: host() }).kind).toBe("key");
  });

  it("refuses a missing or invalid CA file with a fixed text that does not hold the path", () => {
    const missing = join(tmp, "missing-ca.pem");
    const bad = join(tmp, "bad-ca.pem");
    writeFileSync(bad, "not a certificate");
    for (const path of [missing, bad]) {
      const a = repoAccess(ann.id, "acme/app", { host: { host: GL.host, ca_file: path } });
      expect(a).toEqual({ kind: "refused", reason: PLATFORM_CA_UNUSABLE });
      expect(JSON.stringify(a)).not.toContain(path);
    }
  });

  it("refuses an ownerless run on the host before any record is read", () => {
    expect(stepRepoAccess(STEP, 0, "f", { source: undefined, owner: undefined }, { github_repo: "acme/app" }, cfg())).toEqual({ kind: "refused", reason: NO_RUN_OWNER });
    // without the config the run is a GitHub run with no owner: no sign-in at all, as before
    expect(stepRepoAccess(STEP, 0, "f", { source: undefined, owner: undefined }, { github_repo: "acme/app" })).toBeUndefined();
  });

  it("gives a step the git-only token, and refuses a github_host of another host", () => {
    const summary = { source: undefined, owner: ann.id };
    expect(stepRepoAccess(STEP, 0, "f", summary, { github_repo: "acme/app" }, cfg())).toMatchObject({ kind: "token", gitOnly: true, url: URL_HOSTED });
    expect(stepRepoAccess(STEP, 0, "f", summary, { github_repo: "acme/app", github_host: GL.host }, cfg())).toMatchObject({ kind: "token", gitOnly: true });
    expect(stepRepoAccess(STEP, 0, "f", summary, { github_repo: "acme/app", github_host: "github.com" }, cfg())).toEqual({ kind: "refused", reason: PLATFORM_HOST_MISMATCH });
    // without the config the namesake on github.com is used, as before
    expect(stepRepoAccess(STEP, 0, "f", summary, { github_repo: "acme/app" })).toMatchObject({ kind: "token", token: NAMESAKE_TOKEN });
  });
});

describe("githubHostRefused with a platform host", () => {
  const never = (): boolean => {
    throw new Error("the records must not be looked at");
  };

  it("passes an empty github_host and the host itself, and refuses any other value without looking at records", () => {
    for (const given of [undefined, "", " GitLab.Example.com "]) {
      expect(githubHostRefused({ github_repo: "acme/app", github_host: given }, "u1", never, undefined, GL.host)).toBeUndefined();
    }
    for (const given of ["github.com", "other.example.com"]) {
      const r = githubHostRefused({ github_repo: "acme/app", github_host: given }, "u1", never, undefined, GL.host);
      expect(r).toBe(PLATFORM_HOST_MISMATCH);
      expect(r).not.toContain(given);
    }
  });

  it("is as before without a platform host", () => {
    expect(githubHostRefused({ github_repo: "acme/app", github_host: "other.example.com" }, "u1", never)).toBe(ENTERPRISE_RUNS_LATER);
    expect(githubHostRefused({ github_repo: "acme/app" }, undefined, never)).toBeUndefined();
  });
});

describe("repoTokenEnv of a git-only token", () => {
  const base = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null" };
  const token = { kind: "token" as const, token: "fake-platform-token-1", url: "https://gitlab.example.com/acme/app", username: "ann", gitOnly: true as const };

  it("has no GitHub token variable, a helper for the host only and the CA file", () => {
    const env = repoTokenEnv({ ...token, caFile: "/etc/ssl/platform-ca.pem" }, base);
    for (const k of ["GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_TOKEN", "GIT_SSL_NO_VERIFY", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH"]) {
      expect(env).toHaveProperty(k, undefined);
    }
    expect(env.GIT_CONFIG_COUNT).toBe("5");
    expect(env.GIT_CONFIG_KEY_2).toBe("credential.https://gitlab.example.com.helper");
    expect(env.GIT_CONFIG_VALUE_2).toBe(HELPER);
    expect(env.GIT_CONFIG_KEY_4).toBe("http.https://gitlab.example.com/.sslCAInfo");
    expect(env.GIT_CONFIG_VALUE_4).toBe("/etc/ssl/platform-ca.pem");
    expect(env.SCF_GIT_PASSWORD).toBe(token.token);
  });

  it("adds three entries and no CA entry without a CA file", () => {
    const env = repoTokenEnv(token, base);
    expect(env.GIT_CONFIG_COUNT).toBe("4");
    expect(Object.values(env)).not.toContain("http.https://gitlab.example.com/.sslCAInfo");
  });

  it("gives the no-credential env for an address that is not plain https", () => {
    const env = repoTokenEnv({ ...token, url: "https://gitlab.example.com:8443/acme/app" }, base);
    expect(env).not.toHaveProperty("SCF_GIT_PASSWORD");
    expect(env.GIT_CONFIG_COUNT).toBe("3");
  });

  it("leaves the env of a plain token as it was", () => {
    const env = repoTokenEnv({ kind: "token", token: "t", url: "https://github.com/acme/app", username: "x-access-token" }, base);
    expect(env.GH_TOKEN).toBe("t");
    expect(env.GIT_CONFIG_COUNT).toBe("4");
    expect(env.GIT_CONFIG_KEY_2).toBe("credential.https://github.com.helper");
  });
});
