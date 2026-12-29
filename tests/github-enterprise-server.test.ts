// GitHub Enterprise Server (#1729) and plugin platform hosts (#2006): the admin's lists are set in config.yaml only,
// and a repository on a listed host can be added.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signInAs, type TestSession } from "./helpers/session.js";

const CA = "/etc/ssl/ghe-ca-private.pem";
const PLATFORM_CA = "/etc/ssl/gitlab-ca-private.pem";
const PAT = `ghp_${"EXAMPLE".repeat(6)}`; // clearly fake placeholder
let tmp: string;
let home: string;
let close: () => void;
let base: string;
let admin: TestSession;
const logs: string[] = [];
let savedHome: string | undefined;

beforeAll(async () => {
  savedHome = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "factory-ghe-srv-"));
  home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  process.env.FACTORY_HOME = home; // read at import time, so import afterwards
  writeFileSync(
    join(home, "config.yaml"),
    `github_enterprise:\n  - host: ghe.example.com\n    ca_file: ${CA}\ncode_platform_hosts:\n  - platform: gitlab\n    host: gitlab.example.com\n    ca_file: ${PLATFORM_CA}\n`,
  );
  const { startTestServer } = await import("./helpers/port.js");
  ({ close, base } = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), watchers: false, claudeBin: resolve("tests/fixtures/fake-claude.mjs"), log: (m) => void logs.push(m) }));
  admin = await signInAs(base);
});
afterAll(() => {
  close();
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(tmp, { recursive: true, force: true });
});

const call = (method: string, path: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...admin.headers(method) }, body: body ? JSON.stringify(body) : undefined });

describe("github_enterprise", () => {
  it("is set in config.yaml only, and a repository on the host can be added", async () => {
    const text = await (await call("GET", "/api/config")).text();
    expect(text).not.toContain("github_enterprise");
    expect(text).not.toContain(CA);
    const settings = JSON.parse(text) as Record<string, unknown>;
    const refused = await call("PUT", "/api/config", { ...settings, github_enterprise: [] });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain("set in config.yaml only");
    expect((await call("PUT", "/api/config", { ...settings, concurrency: 2 })).status).toBe(200);
    expect(readFileSync(join(home, "config.yaml"), "utf8")).toContain(CA);
    const backups = await (await call("GET", "/api/settings/backups")).text();
    expect(backups).not.toContain(CA);

    const added = await call("POST", "/api/repos", { url: "https://ghe.example.com/acme/app", method: "github-token", token: PAT });
    expect(added.status).toBe(201);
    const shown = await added.text();
    expect(shown).not.toContain(CA);
    expect(shown).not.toContain(PAT);
    const unlisted = await call("POST", "/api/repos", { url: "https://other.example.com/acme/app", method: "github-token", token: PAT });
    expect(unlisted.status).toBe(400);
    expect(((await unlisted.json()) as { error: string }).error).toContain("github_enterprise");
  });
});

describe("code_platform_hosts", () => {
  it("is hidden, refused in a save, kept by a save, and kept by an undo", async () => {
    const text = await (await call("GET", "/api/config")).text();
    expect(text).not.toContain("code_platform_hosts");
    expect(text).not.toContain(PLATFORM_CA);
    const settings = JSON.parse(text) as Record<string, unknown>;
    const refused = await call("PUT", "/api/config", { ...settings, code_platform_hosts: [] });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain("set in config.yaml only");

    expect((await call("PUT", "/api/config", { ...settings, concurrency: 3 })).status).toBe(200);
    expect(readFileSync(join(home, "config.yaml"), "utf8")).toContain(PLATFORM_CA);
    const backups = await (await call("GET", "/api/settings/backups")).text();
    expect(backups).not.toContain(PLATFORM_CA);

    const newest = (JSON.parse(backups) as { id: string }[])[0]!;
    const undone = await call("POST", `/api/settings/backups/${newest.id}/undo`);
    expect(undone.status).toBe(200);
    const answer = await undone.text();
    expect(answer).not.toContain("code_platform_hosts");
    expect(answer).not.toContain(PLATFORM_CA);
    const file = readFileSync(join(home, "config.yaml"), "utf8");
    expect(file).toContain("code_platform_hosts:");
    expect(file).toContain(PLATFORM_CA);
  });

  it("gives the CA file to git on the connection test, and never shows the path when git names it", async () => {
    const tools = mkdtempSync(join(tmpdir(), "platform-fake-git-"));
    const caLog = join(tools, "ca.log");
    writeFileSync(
      join(tools, "git"),
      `#!/bin/sh\nprintf '%s\\t%s\\n' "\${GIT_CONFIG_KEY_0:-}" "\${GIT_CONFIG_VALUE_0:-}" >> "${caLog}"\necho "fatal: unable to access: error setting certificate file: ${PLATFORM_CA}" >&2\nexit 128\n`,
      { mode: 0o700 },
    );
    const savedPath = process.env.PATH;
    process.env.PATH = `${tools}${delimiter}${savedPath ?? ""}`;
    try {
      const added = await call("POST", "/api/repos", { platform: "gitlab", name: "group/cert", method: "https-token", username: "me", token: PAT });
      expect(added.status).toBe(201);
      const id = ((await added.json()) as { id: string }).id;
      logs.length = 0;
      const tested = await call("POST", `/api/repos/${id}/test`);
      const answer = await tested.text();
      expect(tested.status).toBe(200);
      expect(answer).toContain("bad-cert");
      expect(answer).not.toContain(PLATFORM_CA);
      expect(logs.join("\n")).not.toContain(PLATFORM_CA);
      const stored = await (await call("GET", "/api/repos")).text();
      expect(stored).not.toContain(PLATFORM_CA);
      const seen = readFileSync(caLog, "utf8").split("\n").filter(Boolean);
      expect(seen.length).toBeGreaterThan(0);
      for (const l of seen) expect(l).toBe(`http.https://gitlab.example.com/.sslCAInfo\t${PLATFORM_CA}`);
    } finally {
      process.env.PATH = savedPath;
      rmSync(tools, { recursive: true, force: true });
    }
  });
});
