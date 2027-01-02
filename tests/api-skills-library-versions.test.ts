import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearSkillRegistryCache } from "../src/skills/registry.js";
import { LIBRARY_CHOICES_FILE, readLibraryChoices } from "../src/skills/library-versions.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs } from "./helpers/session.js";

// The admin routes GET and POST /api/skills/library-versions, against a server with the built-in skills.

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");

describe("skill library version routes", () => {
  const savedHome = process.env.FACTORY_HOME;
  let kc: FakeKeychain;
  beforeAll(() => void (kc = fakeKeychain()));
  afterAll(() => {
    kc.remove();
    if (savedHome === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = savedHome;
  });

  it("sets and undoes a choice, and refuses an unknown id, an unreadable file and a busy data folder", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "api-libver-"));
    const repo = join(tmp, "repo");
    mkdirSync(repo);
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: repo, stdio: "ignore" });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "init");
    const home = join(tmp, "home");
    process.env.FACTORY_HOME = home;
    mkdirSync(home, { recursive: true });
    const s = await startTestServer({ repo, runsDir: join(tmp, "runs"), claudeBin, watchers: false, accountSweepMs: 3_600_000 });
    try {
      const admin = await signInAs(s.base);
      const call = async (method: string, body?: unknown) => {
        const r = await fetch(`${s.base}/api/skills/library-versions`, {
          method,
          headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...admin.headers(method) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await r.text();
        return { status: r.status, text, json: () => JSON.parse(text) };
      };
      const file = join(home, LIBRARY_CHOICES_FILE);

      expect((await call("GET")).json()).toEqual({ rows: [] });
      const set = await call("POST", { id: "nodejs", use: "library" });
      expect(set.status, set.text).toBe(200);
      expect(set.json()).toEqual({ id: "nodejs", choice: "library", changed: true });
      expect((await call("POST", { id: "nodejs", use: "library" })).json().changed).toBe(false);
      const rows = (await call("GET")).json().rows;
      expect(rows).toMatchObject([{ id: "nodejs", choice: "library", uses: "built-in", code: "no-library" }]);
      expect(JSON.stringify(rows)).not.toContain(admin.user.id);

      expect((await call("POST", { id: "no-such-skill", use: "library" })).status).toBe(404);
      expect((await call("POST", { id: "nodejs", use: "maybe" })).status).toBe(400);

      // a busy data folder answers at once
      mkdirSync(join(home, "skill-library-choices.lock"));
      expect((await call("POST", { id: "typescript", use: "library" })).status).toBe(503);
      rmSync(join(home, "skill-library-choices.lock"), { recursive: true });

      const undone = await call("POST", { id: "nodejs", use: "built-in" });
      expect(undone.json()).toEqual({ id: "nodejs", choice: "built-in", changed: true });
      expect(readLibraryChoices({ home })).toEqual({ state: "ok", ids: {} });

      writeFileSync(file, "{nope");
      const refused = await call("POST", { id: "nodejs", use: "library" });
      expect(refused.status).toBe(409);
      expect(readFileSync(file, "utf8")).toBe("{nope");
      expect((await call("GET")).json().problem).toContain(LIBRARY_CHOICES_FILE);
    } finally {
      s.close();
      clearSkillRegistryCache();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
