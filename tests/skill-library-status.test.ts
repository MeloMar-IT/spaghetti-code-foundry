import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { autoFailure } from "../src/skills/auto-updates.js";
import { importDigest } from "../src/skills/import-plan.js";
import { QUARANTINE_DIR } from "../src/skills/import-stage.js";
import { failureIssueTitle } from "../src/skill-import/update-issues.js";
import { blockedIssueTitle, libraryProblems, listStagedRecords, UNUSED_STATES, unusedSkills, type LibraryStatusInput, type UnusedState } from "../src/skills/library-status.js";
import type { ReleaseRead } from "../src/skills/release.js";

// The decision of "Skills not used by runs" is pure: every case builds its input by hand. The staged lister uses a temporary folder.

const DIG = `sha256:${"a".repeat(64)}`;
const LIB = { id: "skill-library", repositoryKey: "example.invalid/lib" };

type Reg = LibraryStatusInput["registry"]["skills"][number];
const skill = (id: string, over: Partial<Reg> = {}): Reg => ({ key: `${id}@1.0.0`, id, active: true, trust: "approved", pin: "pinned", digest: DIG, ...over });
const quarantined = { state: "quarantined" as const, seq: 1, since: "2026-01-01T00:00:00Z", by: "u", reason: "a fixed reason", allowedRuns: [] };
const okRelease = (catalogue: string, version: string, ids: string[]): ReleaseRead => ({
  state: "ok",
  digest: DIG,
  manifest: {
    schema: 1,
    catalogue,
    version,
    createdAt: "2026-01-01T00:00:00Z",
    source: { repository: "https://example.invalid/x", commit: "a".repeat(40) },
    skills: ids.map((id) => ({ id, version: "1.0.0", digest: DIG })),
  },
});

/** The input with a writable manifest map, so a test can add releases to it. */
type Mutable = Omit<LibraryStatusInput, "manifests"> & { manifests: Map<string, ReleaseRead> };
function empty(): Mutable {
  return {
    ledger: { names: [] },
    autoUpdates: { state: "none" },
    releases: { releases: [], hidden: 0, unreadable: 0 },
    manifests: new Map(),
    approvals: { approved: [], conflicts: new Set(), problems: [] },
    staged: { records: [], problems: [] },
    registry: { skills: [], byKey: new Map(), problems: [] },
  };
}
/** Adds a stored release; `approved` adds it to the approvals with the digest of its manifest. */
function withRelease(i: Mutable, catalogue: string, version: string, ids: string[], approved: boolean): Mutable {
  i.releases.releases.push({ catalogue, version, dir: `/tmp/secret-root/${catalogue}/${version}` });
  i.manifests.set(`${catalogue}@${version}`, okRelease(catalogue, version, ids));
  if (approved) i.approvals.approved.push({ catalogue, version, digest: DIG });
  return i;
}
const load = (i: LibraryStatusInput, ...skills: Reg[]): void => {
  for (const s of skills) {
    i.registry.skills = [...i.registry.skills, s];
    i.registry.byKey = new Map([...i.registry.byKey, [s.key, s]]);
  }
};
const byState = (i: LibraryStatusInput): Map<UnusedState, ReturnType<typeof unusedSkills>[number]> => new Map(unusedSkills(i).map((r) => [r.state, r]));

describe("the blocked issue title", () => {
  it("is the title the automatic update gives the issue", () => {
    for (const gate of ["normalize", "licence", "scan", "profile", "evaluation", "package", "version", "source"] as const) {
      expect(blockedIssueTitle({ skill: "delta", gate })).toBe(failureIssueTitle({ skill: "delta", gate }));
    }
  });
});

describe("unusedSkills: the seven states", () => {
  it("gives one row for each state, with its next step", () => {
    const i = empty();
    i.library = LIB;
    withRelease(i, "lib", "1.0.1", ["alpha"], false);
    withRelease(i, "lib", "1.0.2", ["beta"], true);
    withRelease(i, "lib", "1.0.3", ["gamma"], true);
    load(i, skill("beta", { pin: "unpinned" }), skill("gamma", { lifecycle: { ...quarantined, replacement: "gamma@2.0.0" } }));
    i.approvals.approved.push({ catalogue: "gone", version: "1.0.0", digest: DIG });
    i.autoUpdates = { state: "ok", sources: { "skill-library": { at: "2026-01-01T00:00:00Z", commit: "c".repeat(40), result: "blocked", failed: [autoFailure("delta", "scan")] } } };
    i.staged = { records: [{ source: "acme", commit: "b".repeat(40), repositoryKey: "example.invalid/acme", names: ["epsilon"] }], problems: [] };
    i.ledger = { names: ["zeta"] };
    const rows = byState(i);
    expect([...rows.keys()].sort()).toEqual([...UNUSED_STATES].sort());
    expect(rows.get("unapproved")).toMatchObject({ name: "alpha@1.0.0", source: "lib@1.0.1", next: `approve lib@1.0.1 ${DIG} under Approved releases` });
    expect(rows.get("unpinned")).toMatchObject({ name: "beta", next: `run "scf skills pin beta@1.0.0 ${DIG}"` });
    expect(rows.get("ineligible")).toMatchObject({ name: "gamma", next: "gamma@1.0.0 is quarantined; use gamma@2.0.0 instead" });
    expect(rows.get("missing")).toMatchObject({ name: "gone@1.0.0", next: expect.stringContaining('scf skills release adopt gone@1.0.0') });
    expect(rows.get("blocked")).toMatchObject({ name: "delta", source: "skill-library", next: expect.stringContaining('Skill delta failed the scan gate') });
    expect(rows.get("staged")).toMatchObject({ source: "acme", next: expect.stringContaining("scf skills promote check acme") });
    expect(rows.get("staged")?.name.startsWith("acme-epsilon-")).toBe(true);
    expect(rows.get("published")).toMatchObject({ name: "zeta", source: "skill-library", next: expect.stringContaining("scf skills update skill-library") });
    expect(unusedSkills(i).map((r) => r.state)).toEqual([...UNUSED_STATES]);
  });

  it("lists nothing, and no problem, when every skill can be selected", () => {
    const i = withRelease(empty(), "lib", "1.0.1", ["alpha"], true);
    i.library = LIB;
    i.ledger = { names: ["alpha"] };
    load(i, skill("alpha"));
    expect(unusedSkills(i)).toEqual([]);
    expect(libraryProblems(i)).toEqual([]);
  });

  it("judges the active version: an ineligible one gives a row although an older one is healthy", () => {
    const i = empty();
    i.library = LIB;
    i.ledger = { names: ["beta"] };
    load(i, skill("beta", { key: "beta@2.0.0", lifecycle: quarantined }), skill("beta", { active: false }));
    expect(unusedSkills(i)).toEqual([expect.objectContaining({ name: "beta", state: "ineligible" })]);
  });

  it("gives an unpinned row for a ledger skill whose active entry is not pinned", () => {
    const i = empty();
    i.library = LIB;
    i.ledger = { names: ["beta"] };
    load(i, skill("beta", { pin: "unpinned" }));
    expect(unusedSkills(i)).toEqual([expect.objectContaining({ name: "beta", state: "unpinned" })]);
  });

  it("does not list a skill of a repository folder as selectable", () => {
    const i = empty();
    i.library = LIB;
    i.ledger = { names: ["beta"] };
    load(i, skill("beta", { trust: "unapproved" }));
    expect(unusedSkills(i)).toEqual([expect.objectContaining({ state: "published" })]);
  });

  it("turns every release skill into ineligible when the lifecycle record cannot be read", () => {
    const i = withRelease(empty(), "lib", "1.0.1", ["alpha"], true);
    load(i, skill("alpha"));
    i.registry = { ...i.registry, problems: [{ kind: "lifecycle" }] };
    expect(unusedSkills(i)).toEqual([expect.objectContaining({ name: "alpha", state: "ineligible", next: "the skill lifecycle record cannot be read" })]);
    expect(libraryProblems(i)).toEqual([expect.stringContaining("skill lifecycle record cannot be read")]);
  });

  it("hides a blocked skill that is selectable and a staged skill that is in a release", () => {
    const i = withRelease(empty(), "lib", "1.0.1", ["alpha"], true);
    load(i, skill("alpha"), skill("delta"));
    i.autoUpdates = { state: "ok", sources: { s: { at: "2026-01-01T00:00:00Z", commit: "c".repeat(40), result: "blocked", failed: [autoFailure("delta", "scan")] } } };
    expect(unusedSkills(i)).toEqual([]);
  });

  it("reports a revoked skill as ineligible, although the registry leaves it out of its skills", () => {
    const i = withRelease(empty(), "lib", "1.0.1", ["alpha"], true);
    // the registry keeps no entry for a revoked package: only the revocation map names it
    i.registry = { ...i.registry, skills: [], byKey: new Map(), revoked: new Map([["alpha@1.0.0", { by: "lib@1.0.1" }]]) };
    expect(unusedSkills(i)).toEqual([expect.objectContaining({ name: "alpha@1.0.0", source: "lib@1.0.1", state: "ineligible" })]);
    expect(unusedSkills(i)[0]?.next).toContain("revoked by release lib@1.0.1");
    expect(libraryProblems(i)).toEqual([]);
  });

  it("names a release-only problem instead of a row: another digest, or skills that are not loaded", () => {
    const i = withRelease(empty(), "lib", "1.0.1", ["alpha"], false);
    i.approvals.approved.push({ catalogue: "lib", version: "1.0.1", digest: `sha256:${"b".repeat(64)}` });
    withRelease(i, "lib", "1.0.2", ["beta"], true);
    expect(unusedSkills(i)).toEqual([]);
    expect(libraryProblems(i)).toEqual([
      'release lib@1.0.2 is approved but its skills are not loaded; see "scf skills release list"',
      "release lib@1.0.1 does not match its approved digest, so it is not loaded",
    ].sort());
  });
});

describe("unusedSkills: unreadable inputs give a problem and hide no skill", () => {
  const cases: [string, (i: Mutable) => void, string][] = [
    ["skill-auto-updates.json", (i) => void (i.autoUpdates = { state: "unreadable", reason: "is not valid JSON" }), "skill-auto-updates.json in the data folder is not valid JSON"],
    ["the approvals", (i) => void (i.approvals.problems = [{ kind: "unreadable", text: "skill-approvals.json in the data folder is not valid JSON; its approvals are not used" }]), "skill-approvals.json"],
    ["the release store", (i) => void (i.releases = { ...i.releases, refused: "not a plain folder, not scanned" }), "the release store is not a plain folder"],
    ["a catalogue folder of the store", (i) => void (i.releases = { ...i.releases, unreadable: 2 }), "2 catalogue folders"],
    ["a release manifest", (i) => i.manifests.set("bad@1.0.0", { state: "invalid", reason: "has the wrong format" }), "release bad@1.0.0 in the release store has the wrong format"],
    ["the quarantine", (i) => void (i.staged = { records: [], problems: ["the quarantine is not a plain folder with mode 0700, so staged imports are not listed"] }), "the quarantine"],
    ["the lifecycle record", (i) => void (i.registry = { ...i.registry, problems: [{ kind: "lifecycle" }] }), "lifecycle record"],
    ["the skill lock", (i) => void (i.registry = { ...i.registry, problems: [{ kind: "lock" }] }), "skill lock"],
    ["skill-gaps.json", (i) => void (i.ledger = { names: [], problem: "skill-gaps.json in the data folder cannot be read" }), "skill-gaps.json"],
  ];
  it.each(cases)("%s", (_name, breakIt, text) => {
    const i = withRelease(empty(), "lib", "1.0.1", ["alpha"], false);
    i.releases.releases.push({ catalogue: "bad", version: "1.0.0", dir: "/tmp/secret-root/bad/1.0.0" });
    breakIt(i);
    expect(libraryProblems(i).join("\n")).toContain(text);
    // the release that could be read is still listed
    expect(unusedSkills(i).map((r) => r.name)).toContain("alpha@1.0.0");
  });

  it("gives no problem for a missing ledger and a problem when ledger names have no library source", () => {
    const i = empty();
    expect(libraryProblems(i)).toEqual([]);
    i.ledger = { names: ["zeta"] };
    expect(libraryProblems(i)).toEqual([expect.stringContaining("not set up as a source")]);
  });
});

describe("unusedSkills: what leaves the module", () => {
  it("replaces a problem text that looks like a credential by a count, and hides an invalid name", () => {
    const i = withRelease(empty(), "lib", "1.0.1", ["Not A Slug", "alpha"], false);
    i.approvals.problems = [{ kind: "conflict", text: "redis://cache.acme-internal.net/0 is approved with different digests" }];
    expect(unusedSkills(i).map((r) => r.name)).toEqual(["alpha@1.0.0"]);
    const out = JSON.stringify({ skills: unusedSkills(i), problems: libraryProblems(i) });
    expect(libraryProblems(i)).toEqual(["2 entries have a name that looks like a credential or is not valid; they are not shown"]);
    expect(out).not.toContain("acme-internal");
    expect(out).not.toContain("Not A Slug");
  });

  it("never holds a release folder path", () => {
    const i = withRelease(empty(), "lib", "1.0.1", ["alpha"], false);
    i.manifests.set("bad@1.0.0", { state: "none" });
    i.releases.releases.push({ catalogue: "bad", version: "1.0.0", dir: "/tmp/secret-root/bad/1.0.0" });
    expect(JSON.stringify({ skills: unusedSkills(i), problems: libraryProblems(i) })).not.toContain("secret-root");
  });

  it("caps nothing: 501 skills, 60 releases of one catalogue", () => {
    const many = withRelease(empty(), "lib", "1.0.1", Array.from({ length: 501 }, (_, n) => `skill-${n}`), false);
    expect(unusedSkills(many)).toHaveLength(501);
    expect(libraryProblems(many)).toEqual([]);
    const i = empty();
    for (let n = 0; n < 60; n++) withRelease(i, "lib", `1.0.${n}`, [`only-${n}`], false);
    expect(unusedSkills(i)).toHaveLength(60);
  });

  it("orders rows by state, then by name", () => {
    const i = withRelease(empty(), "lib", "1.0.1", ["zed", "abe"], false);
    i.approvals.approved.push({ catalogue: "gone", version: "1.0.0", digest: DIG });
    expect(unusedSkills(i).map((r) => `${r.state}:${r.name}`)).toEqual(["unapproved:abe@1.0.0", "unapproved:zed@1.0.0", "missing:gone@1.0.0"]);
  });
});

describe("listStagedRecords", () => {
  const DEV = "b".repeat(40);
  function record(source: string, commit: string, names: string[], retrievedAt?: string): string {
    const skills = names.map((n) => ({ root: `skills/${n}`, name: n, digest: DIG, files: 1, bytes: 1 }));
    const r = {
      schema: 1, source, repository: "https://example.invalid/x", repositoryKey: "example.invalid/x", commit, paths: ["skills"], adapter: "agent-skills",
      digest: importDigest(skills), skills, rejected: [], ...(retrievedAt ? { retrievedAt, licenceFiles: [] } : {}),
    };
    return JSON.stringify(r, null, 2) + "\n";
  }
  function dir(p: string, mode = 0o700): string {
    mkdirSync(p, { recursive: true });
    chmodSync(p, mode);
    return p;
  }
  function withHome(run: (home: string) => void): void {
    const home = mkdtempSync(join(tmpdir(), "library-status-"));
    try {
      run(home);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  const stage = (home: string, source: string, commit: string, text: string, mode = 0o700): string => {
    dir(join(home, QUARANTINE_DIR), 0o700);
    dir(join(home, QUARANTINE_DIR, source), 0o700);
    const d = dir(join(home, QUARANTINE_DIR, source, commit), mode);
    writeFileSync(join(d, "import.json"), text);
    return d;
  };

  it("gives an empty listing when there is no quarantine", () => {
    withHome((home) => expect(listStagedRecords({ home })).toEqual({ records: [], problems: [] }));
  });

  it("reads one staged import", () => {
    withHome((home) => {
      stage(home, "acme", DEV, record("acme", DEV, ["epsilon", "zeta"], "2026-01-02T00:00:00.000Z"));
      expect(listStagedRecords({ home })).toEqual({
        records: [{ source: "acme", commit: DEV, repositoryKey: "example.invalid/x", retrievedAt: "2026-01-02T00:00:00.000Z", names: ["epsilon", "zeta"] }],
        problems: [],
      });
    });
  });

  it("keeps the newest record of a source and reads every folder (250 of them)", () => {
    withHome((home) => {
      for (let n = 0; n < 250; n++) stage(home, "acme", n.toString(16).padStart(40, "0"), record("acme", n.toString(16).padStart(40, "0"), ["one"]));
      const newest = "f".repeat(40);
      stage(home, "acme", newest, record("acme", newest, ["newest"]));
      const got = listStagedRecords({ home });
      expect(got.problems).toEqual([]);
      expect(got.records.map((r) => r.commit)).toEqual([newest]);
    });
  });

  it("reports a wrong mode, a linked record, bad JSON and a record of another commit, without the path", () => {
    withHome((home) => {
      stage(home, "mode", DEV, record("mode", DEV, ["a"]), 0o755);
      const linked = stage(home, "link", DEV, record("link", DEV, ["a"]));
      rmSync(join(linked, "import.json"));
      symlinkSync(join(home, "elsewhere"), join(linked, "import.json"));
      stage(home, "json", DEV, "{ not json");
      stage(home, "other", DEV, record("other", "c".repeat(40), ["a"]));
      const got = listStagedRecords({ home });
      expect(got.records).toEqual([]);
      expect(got.problems.sort()).toEqual(["json", "link", "mode", "other"].map((s) => `the staged import ${s}@${DEV.slice(0, 12)} cannot be read`).sort());
      expect(JSON.stringify(got)).not.toContain(home);
    });
  });

  it("skips dot folders and folders that are not commits, and refuses a loose quarantine", () => {
    withHome((home) => {
      stage(home, "acme", DEV, record("acme", DEV, ["a"]));
      dir(join(home, QUARANTINE_DIR, "acme", ".old-x"));
      dir(join(home, QUARANTINE_DIR, "acme", "not-a-commit"));
      dir(join(home, QUARANTINE_DIR, ".tmp"));
      expect(listStagedRecords({ home })).toMatchObject({ records: [{ commit: DEV }], problems: [] });
      chmodSync(join(home, QUARANTINE_DIR), 0o755);
      const loose = listStagedRecords({ home });
      expect(loose.records).toEqual([]);
      expect(loose.problems).toEqual([expect.stringContaining("the quarantine is not a plain folder")]);
    });
  });
});
