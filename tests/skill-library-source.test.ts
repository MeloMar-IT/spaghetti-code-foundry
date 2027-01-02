import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { RepoRecord } from "../src/auth/repos.js";
import { addedLibrary, addLibrarySource, libraryNote, librarySource, LIBRARY_SOURCE_ID, ownLibrarySource, withLibrarySource } from "../src/skills/library-source.js";
import { sourceQualifiedId } from "../src/skills/normalize.js";
import { parseSources, type SkillLibrarySource, type SourcesRead } from "../src/skills/sources.js";
import { libraryInputFromFiles } from "../src/server/skill-gap-sweep.js";

const UUID = "11111111-1111-4111-8111-111111111111";
const record = (over: Partial<RepoRecord> = {}): RepoRecord => ({
  id: UUID,
  owner: "22222222-2222-4222-8222-222222222222",
  url: "https://github.com/acme/skills",
  method: "github-token",
  added: "2026-01-01T00:00:00.000Z",
  settings: { kind: "skill-library" },
  ...over,
});
const skills = (repository: string) => ({ authoring: { repository } });
const lib = (records: RepoRecord[] = [record()]): SkillLibrarySource => {
  const s = librarySource(skills("acme/skills"), records);
  if (!s) throw new Error("expected a source");
  return s;
};
const other = (over: Partial<SkillLibrarySource> = {}): SkillLibrarySource => ({
  ...lib(),
  id: "other",
  repository: "https://github.com/example/other",
  repositoryKey: "github.com/example/other",
  owner: "@example",
  ...over,
});
const ok = (...sources: SkillLibrarySource[]): SourcesRead => ({ state: "ok", manifest: { schema: 1, sources } });

describe("librarySource", () => {
  it("is off without a repository, a record or the skill-library kind", () => {
    expect(librarySource(skills(""), [record()])).toBeUndefined();
    expect(librarySource(skills("acme/skills"), [])).toBeUndefined();
    expect(librarySource(skills("acme/skills"), [record({ settings: {} })])).toBeUndefined();
    expect(librarySource(skills("acme/skills"), [record(), record({ id: "33333333-3333-4333-8333-333333333333", settings: {} })])).toBeUndefined();
  });

  it("gives the fixed fields for a public record", () => {
    const s = lib();
    expect(s).toEqual({
      id: "skill-library",
      repository: "https://github.com/acme/skills",
      repositoryKey: "github.com/acme/skills",
      status: "enabled",
      ref: { track: "main" },
      paths: ["skills"],
      adapter: "agent-skills",
      trust: "first-party",
      licence: expect.objectContaining({ allow: expect.arrayContaining(["MIT"]) }),
      update: { cadence: "daily" },
      owner: "@acme",
    });
    expect(s).not.toHaveProperty("access");
    expect(s.ref).not.toHaveProperty("approved");
  });

  it("sets access only for a GitHub App record", () => {
    const s = lib([record({ method: "github-app", installationId: "12345" })]);
    expect(s.access).toEqual({ repo: "acme/skills" });
  });

  it("passes parseSources once a commit is approved", () => {
    const s = lib();
    const yaml = {
      schema: 1,
      sources: [
        {
          id: s.id,
          repository: s.repository,
          status: s.status,
          ref: { track: "main", approved: "a".repeat(40) },
          paths: s.paths,
          adapter: s.adapter,
          trust: s.trust,
          licence: s.licence,
          update: s.update,
          owner: s.owner,
        },
      ],
    };
    expect(parseSources(yaml, "2027-01-01").problems).toEqual([]);
  });
});

describe("addedLibrary", () => {
  it("returns the library when it was added, also to an absent file", () => {
    const s = lib();
    const added = addedLibrary(ok(other()), s);
    expect(added.library).toBe(s);
    expect(added.read.state === "ok" && added.read.manifest.sources.map((x) => x.id)).toEqual(["other", "skill-library"]);
    const none = addedLibrary({ state: "none" }, s);
    expect(none.library).toBe(s);
    expect(none.read.state === "ok" && none.read.manifest.sources).toEqual([s]);
  });

  it("returns no library when a file entry wins, when the read is invalid or when there is no source", () => {
    const byRepo = ok(other({ repository: lib().repository, repositoryKey: lib().repositoryKey }));
    expect(addedLibrary(byRepo, lib()).library).toBeUndefined();
    const lines: string[] = [];
    expect(addedLibrary(ok(other({ id: LIBRARY_SOURCE_ID })), lib(), (l) => lines.push(l)).library).toBeUndefined();
    expect(lines).toHaveLength(1);
    const bad: SourcesRead = { state: "invalid", problems: [{ where: "x", message: "y" }] };
    expect(addedLibrary(bad, lib())).toEqual({ read: bad });
    expect(addedLibrary(ok(other()), undefined).library).toBeUndefined();
  });
});

describe("withLibrarySource and libraryNote", () => {
  it("builds a manifest with only the library when there is no file", () => {
    const r = withLibrarySource({ state: "none" }, lib());
    expect(r.state === "ok" && r.manifest.sources.map((s) => s.id)).toEqual(["skill-library"]);
  });

  it("appends the library and keeps the file entries", () => {
    const o = other();
    const r = withLibrarySource(ok(o), lib());
    expect(r.state === "ok" && r.manifest.sources.map((s) => s.id)).toEqual(["other", "skill-library"]);
  });

  it("lets a file entry for the same repository win, also a disabled one", () => {
    const mine = other({ repository: lib().repository, repositoryKey: lib().repositoryKey, status: "disabled" });
    const read = ok(mine);
    expect(withLibrarySource(read, lib())).toBe(read);
    expect(libraryNote(read, lib())).toBeUndefined();
  });

  it("lets the id skill-library on another repository win, with a note", () => {
    const read = ok(other({ id: LIBRARY_SOURCE_ID }));
    expect(withLibrarySource(read, lib())).toBe(read);
    expect(libraryNote(read, lib())).toContain("another repository");
    const lines: string[] = [];
    addLibrarySource(read, lib(), (l) => lines.push(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^NOTE /);
    const quiet: string[] = [];
    addLibrarySource(ok(other()), lib(), (l) => quiet.push(l));
    expect(quiet).toEqual([]);
  });

  it("leaves an invalid read and a missing source alone", () => {
    const bad: SourcesRead = { state: "invalid", problems: [{ where: "x", message: "y" }] };
    expect(withLibrarySource(bad, lib())).toBe(bad);
    const read = ok(other());
    expect(withLibrarySource(read, undefined)).toBe(read);
  });
});

describe("ownLibrarySource", () => {
  it("fails closed when the repository list throws", () => {
    const repos = (): RepoRecord[] => {
      throw new Error("unreadable");
    };
    expect(ownLibrarySource({ config: () => ({ skills: skills("acme/skills") as never }), repos })).toBeUndefined();
  });

  it("gives the source for an injected config and list", () => {
    const s = ownLibrarySource({ config: () => ({ skills: skills("acme/skills") as never }), repos: () => [record()] });
    expect(s?.id).toBe("skill-library");
  });
});

describe("libraryInputFromFiles with the library", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const empty = () => {
    const d = mkdtempSync(join(tmpdir(), "skill-library-sweep-"));
    dirs.push(d);
    return d;
  };

  it("finds the library without a skill-sources.yaml", () => {
    const s = lib();
    const input = libraryInputFromFiles("acme/skills", empty(), "2027-01-01", s);
    expect(input.qualify("x")).toBe(sourceQualifiedId({ source: "skill-library", repositoryKey: s.repositoryKey }, "x"));
    expect(libraryInputFromFiles("acme/skills", empty(), "2027-01-01").qualify("x")).toBe("x");
  });
});
