import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RepoRecord } from "../src/auth/repos.js";
import { skillImportCommand } from "../src/skill-import/cli.js";
import type { GitCredential } from "../src/skill-import/git-tree.js";
import { librarySource } from "../src/skills/library-source.js";
import type { SkillLibrarySource } from "../src/skills/sources.js";

// `scf skills import skill-library` against a local bare repository: no network, a private temporary folder.

const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
const git = (cwd: string, args: string[]): string => execFileSync("git", args, { cwd, env, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] }).trim();

const MIT = `MIT License\n\nCopyright (c) 2026 Example\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software and associated documentation files (the "Software"), to deal\nin the Software without restriction, including without limitation the rights\nto use, copy, modify, merge, publish, distribute, sublicense, and/or sell\ncopies of the Software.\n`;
const record = (over: Partial<RepoRecord> = {}): RepoRecord => ({
  id: "11111111-1111-4111-8111-111111111111",
  owner: "22222222-2222-4222-8222-222222222222",
  url: "https://github.com/acme/skills",
  method: "github-token",
  added: "2026-01-01T00:00:00.000Z",
  settings: { kind: "skill-library" },
  ...over,
});
const make = (records: RepoRecord[] = [record()]) => (): SkillLibrarySource | undefined => librarySource({ authoring: { repository: "acme/skills" } }, records);
const SYNTHETIC = "synthetic-credential-value";
const credential: GitCredential = { username: "x-access-token", password: SYNTHETIC };

let fix: string;
let remote: string;
let head = "";
let saved: string | undefined;
let n = 0;
const fresh = () => {
  const d = join(fix, `case-${n++}`);
  mkdirSync(d);
  return d;
};
const quarantine = (home: string) => {
  const d = join(home, "skill-quarantine");
  return existsSync(d) ? readdirSync(d) : [];
};

beforeAll(() => {
  saved = process.env.TMPDIR;
  fix = realpathSync(mkdtempSync(join(tmpdir(), "skill-library-import-")));
  const root = join(fix, "tmp");
  mkdirSync(root);
  const work = join(fix, "work");
  mkdirSync(join(work, "skills/a"), { recursive: true });
  git(work, ["init", "-q", "-b", "main"]);
  writeFileSync(join(work, "skills/a/SKILL.md"), "---\nname: a\ndescription: A skill called a.\n---\n\nBody\n");
  writeFileSync(join(work, "LICENSE"), MIT);
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "-m", "one"]);
  head = git(work, ["rev-parse", "HEAD"]);
  remote = join(fix, "remote.git");
  git(fix, ["init", "-q", "--bare", remote]);
  git(remote, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  git(work, ["push", "-q", remote, "main"]);
  process.env.TMPDIR = root;
}, 30_000);
afterAll(() => {
  if (saved === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = saved;
  rmSync(fix, { recursive: true, force: true });
});

const run = async (home: string, library: () => SkillLibrarySource | undefined, extra: Record<string, unknown> = {}) => {
  const lines: string[] = [];
  const code = await skillImportCommand({ positionals: ["skill-library"], values: {} }, (l) => lines.push(l), { cwd: fresh(), home, remote, library, ...extra });
  return { code, lines };
};

describe("scf skills import skill-library", { timeout: 20_000 }, () => {
  it("stages the commit the track points at now", async () => {
    const home = fresh();
    const r = await run(home, make());
    expect(r.code, r.lines.join("\n")).toBe(0);
    expect(r.lines).toContain(`NOTE the source skill-library has no approved commit; importing ${head.slice(0, 12)}, the commit main points at now`);
    expect(r.lines.some((l) => l.startsWith(`OK 1 skills staged from github.com/acme/skills@${head.slice(0, 12)}`))).toBe(true);
    expect(existsSync(join(home, "skill-quarantine", "skill-library", head, "import.json"))).toBe(true);
  });

  it("hands the App credential to the lookup and the staging, and never prints or stores it", async () => {
    const home = fresh();
    const calls: SkillLibrarySource[] = [];
    const opened: (GitCredential | undefined)[] = [];
    const { openGitTree } = await import("../src/skill-import/git-tree.js");
    const r = await run(home, make([record({ method: "github-app", installationId: "12345" })]), {
      access: async (s: SkillLibrarySource) => {
        calls.push(s);
        return { ok: true as const, credential };
      },
      open: (s: SkillLibrarySource, c: string, o: Parameters<typeof openGitTree>[2]) => {
        opened.push(o?.credential);
        return openGitTree(s, c, o);
      },
    });
    expect(r.code, r.lines.join("\n")).toBe(0);
    expect(calls).toHaveLength(1);
    expect(opened).toEqual([credential]);
    expect(r.lines.join("\n")).not.toContain(SYNTHETIC);
    expect(readFileSync(join(home, "skill-quarantine", "skill-library", head, "import.json"), "utf8")).not.toContain(SYNTHETIC);
  });

  it("stops with a PROBLEM when the credential cannot be made", async () => {
    const home = fresh();
    const r = await run(home, make([record({ method: "github-app", installationId: "12345" })]), { access: async () => ({ ok: false as const, problem: "no token" }) });
    expect(r.code).toBe(1);
    expect(r.lines).toEqual(["PROBLEM no token"]);
    expect(quarantine(home)).toEqual([]);
  });

  it("stops when the track names nothing", async () => {
    const home = fresh();
    const src = make()();
    const r = await run(home, () => (src ? { ...src, ref: { track: "nope" } } : undefined));
    expect(r.code).toBe(1);
    expect(r.lines).toContain("PROBLEM the upstream repository has no branch or tag named nope; nothing was staged");
    expect(quarantine(home)).toEqual([]);
  });

  it("says there is no source when the library is not configured", async () => {
    const r = await run(fresh(), () => undefined);
    expect(r.code).toBe(1);
    expect(r.lines.some((l) => l.startsWith("PROBLEM"))).toBe(true);
  });
});
