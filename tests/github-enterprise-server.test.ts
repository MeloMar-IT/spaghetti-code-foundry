// GitHub Enterprise Server (#1729): the admin's list is set in config.yaml only, and a repository on a listed host can be added.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signInAs } from "./helpers/session.js";

const CA = "/etc/ssl/ghe-ca-private.pem";
const PAT = `ghp_${"EXAMPLE".repeat(6)}`; // clearly fake placeholder
let tmp: string;
let home: string;
let startTestServer: typeof import("./helpers/port.js").startTestServer;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "factory-ghe-srv-"));
  home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  process.env.FACTORY_HOME = home; // read at import time, so import afterwards
  ({ startTestServer } = await import("./helpers/port.js"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("github_enterprise", () => {
  it("is set in config.yaml only, and a repository on the host can be added", async () => {
    writeFileSync(join(home, "config.yaml"), `github_enterprise:\n  - host: ghe.example.com\n    ca_file: ${CA}\n`);
    const s = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), watchers: false, claudeBin: resolve("tests/fixtures/fake-claude.mjs") });
    try {
      const admin = await signInAs(s.base);
      const call = (method: string, path: string, body?: unknown) =>
        fetch(`${s.base}${path}`, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...admin.headers(method) }, body: body ? JSON.stringify(body) : undefined });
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
    } finally {
      s.close();
    }
  });
});
