import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signInAs } from "./helpers/session.js";

// The approved connectors over the API (#1738): shown without secrets, set in config.yaml only.

let tmp: string;
let home: string;
let startTestServer: typeof import("./helpers/port.js").startTestServer;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "factory-connectors-srv-"));
  home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  process.env.FACTORY_HOME = home; // read at import time, so import afterwards
  ({ startTestServer } = await import("./helpers/port.js"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const CONFIG = `connectors:
  - id: jira
    title: Jira
    transport: { type: stdio, command: jira-mcp, args: ["--flag", "FAKE-ARG"] }
    hosts: [jira.example.invalid]
    tools:
      - { name: jira/search_issues, access: read }
      - { name: jira/create_issue, access: write }
    credential: jira-cred
  - id: wiki
    title: Wiki
    transport: { type: http, url: "https://mcp.example.invalid/token/FAKE-PATH" }
    hosts: []
    tools: [{ name: wiki/get_page, access: read }]
`;

describe("GET /api/connectors", () => {
  it("shows the list without secrets, is not part of /api/config, and survives a save", async () => {
    writeFileSync(join(home, "config.yaml"), CONFIG);
    const s = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), watchers: false, claudeBin: resolve("tests/fixtures/fake-claude.mjs") });
    try {
      const admin = await signInAs(s.base);
      const call = (method: string, path: string, body?: unknown) =>
        fetch(`${s.base}/api/${path}`, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...admin.headers(method) }, body: body ? JSON.stringify(body) : undefined });

      const r = await call("GET", "connectors");
      expect(r.status).toBe(200);
      const text = await r.text();
      expect(text).not.toContain("FAKE-ARG");
      expect(text).not.toContain("FAKE-PATH");
      const body = JSON.parse(text) as { connectors: { id: string; transport: Record<string, unknown>; credential?: string }[] };
      expect(body.connectors[0]).toMatchObject({ id: "jira", credential: "jira-cred", transport: { type: "stdio", arg_count: 2 } });
      expect(body.connectors[1]!.transport).toEqual({ type: "http", origin: "https://mcp.example.invalid" });

      const settings = (await (await call("GET", "config")).json()) as Record<string, unknown>;
      expect(settings).not.toHaveProperty("connectors");
      const refused = await call("PUT", "config", { ...settings, connectors: [] });
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toContain("set in config.yaml only");
      expect((await call("PUT", "config", { ...settings, concurrency: 2 })).status).toBe(200);
      const file = readFileSync(join(home, "config.yaml"), "utf8");
      expect(file).toContain("id: jira");
      expect(file).toContain("FAKE-PATH");
    } finally {
      s.close();
    }
  });
});
