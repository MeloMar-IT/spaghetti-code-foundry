// Hosts of self-hosted plugin code platforms (#2006): the config key, its helpers and the address of a repository by platform name.
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { parseRepoUrl, platformRepoAddress, platformRepoOf } from "../src/auth/repo-url.js";
import { platformHostByName, platformHostForUrl } from "../src/code-platforms/project.js";
import { ConfigSchema, parseConfigText } from "../src/config.js";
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
