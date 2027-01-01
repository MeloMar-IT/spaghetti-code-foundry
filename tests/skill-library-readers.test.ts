import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import type { RepoRecord } from "../src/auth/repos.js";
import { skillEvaluateCommand } from "../src/skill-import/evaluate-cli.js";
import { librarySource } from "../src/skills/library-source.js";
import { skillsCommand } from "../src/skills/cli.js";
import type { SkillLibrarySource } from "../src/skills/sources.js";

// The readers that add the derived library source: scan, review, promote check (through stagedImport) and evaluate.
// `ownLibrarySource` is replaced by a fixed source; the real rules are tested in skill-library-source.test.ts.

const record: RepoRecord = {
  id: "11111111-1111-4111-8111-111111111111",
  owner: "22222222-2222-4222-8222-222222222222",
  url: "https://github.com/acme/skills",
  method: "github-token",
  added: "2026-01-01T00:00:00.000Z",
  settings: { kind: "skill-library" },
};
const fixed = vi.hoisted(() => ({ source: undefined as SkillLibrarySource | undefined }));
vi.mock("../src/skills/library-source.js", async (orig) => ({
  ...(await orig<typeof import("../src/skills/library-source.js")>()),
  ownLibrarySource: () => fixed.source,
}));

const entry = (id: string, repo: string) => ({
  id,
  repository: `https://github.com/${repo}`,
  status: "enabled",
  ref: { track: "main", approved: "a".repeat(40) },
  paths: ["skills"],
  adapter: "agent-skills",
  trust: "first-party",
  licence: { allow: ["MIT"] },
  update: { cadence: "manual" },
  owner: "@example",
});

let plain: string;
let colliding: string;
beforeAll(() => {
  fixed.source = librarySource({ authoring: { repository: "acme/skills" } }, [record]);
  plain = mkdtempSync(join(tmpdir(), "skill-library-readers-"));
  writeFileSync(join(plain, "skill-sources.yaml"), stringify({ schema: 1, sources: [entry("example", "example/skills")] }));
  colliding = mkdtempSync(join(tmpdir(), "skill-library-readers-"));
  writeFileSync(join(colliding, "skill-sources.yaml"), stringify({ schema: 1, sources: [entry("skill-library", "example/other")] }));
});
afterAll(() => {
  rmSync(plain, { recursive: true, force: true });
  rmSync(colliding, { recursive: true, force: true });
});

const run = async (positionals: string[], cwd: string) => {
  const lines: string[] = [];
  const code = await skillsCommand({ positionals, values: {} }, (l) => lines.push(l), { cwd, today: "2027-01-01", home: join(cwd, "home") });
  return { code, lines };
};
const NO_COMMIT = "PROBLEM source skill-library has no approved commit (ref.approved)";

describe("readers of the derived skill library source", () => {
  it("scan, review and promote check find the source", async () => {
    for (const positionals of [["scan", "skill-library"], ["review", "skill-library"], ["promote", "check", "skill-library"]]) {
      const r = await run(positionals, plain);
      expect(r.lines, positionals.join(" ")).toContain(NO_COMMIT);
      expect(r.code).toBe(1);
    }
  });

  it("evaluate finds the source", async () => {
    const lines: string[] = [];
    const code = await skillEvaluateCommand({ positionals: ["skill-library"], values: {} }, (l) => lines.push(l), { cwd: plain, home: join(plain, "home") });
    expect(lines).toContain("PROBLEM the source skill-library has no approved commit (ref.approved)");
    expect(code).toBe(1);
  });

  it("sources check does not list the library", async () => {
    const r = await run(["sources", "check"], plain);
    expect(r.lines.some((l) => l.includes("skill-library"))).toBe(false);
  });

  it("uses the file entry and prints a NOTE when the id names another repository", async () => {
    const r = await run(["scan", "skill-library"], colliding);
    expect(r.lines.filter((l) => l.startsWith("NOTE "))).toHaveLength(1);
    expect(r.lines.some((l) => l.includes("unknown source"))).toBe(false);
    expect(r.lines.some((l) => l.includes("no staged import of skill-library"))).toBe(true);
  });

  it("does not add anything without the source", async () => {
    const saved = fixed.source;
    fixed.source = undefined;
    try {
      const r = await run(["scan", "skill-library"], plain);
      expect(r.lines).toContain("PROBLEM unknown source skill-library");
    } finally {
      fixed.source = saved;
    }
  });
});
