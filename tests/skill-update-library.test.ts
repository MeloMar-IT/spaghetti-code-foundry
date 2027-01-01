import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LsRemoteError } from "../src/skill-import/ls-remote.js";
import { releaseWaits } from "../src/skill-import/update-auto.js";
import { updateSource } from "../src/skill-import/update-cli.js";
import { acquireLock, releaseLock } from "../src/home-migrate.js";
import { autoUpdatesSettings, GATE_MESSAGES } from "../src/skills/auto-updates.js";
import { ReleaseStoreError, releaseStoreSettings } from "../src/skills/release-store.js";
import { catalogueYaml, ghCalls, git, NOW, SENTINEL, update, branches } from "./helpers/skill-update-world.js";
import { auditLines, commit, everything, head, home, L, libRun, libReleaseNames, libraryOf, LIB_KEY, manifestOf, record, skillMd, skills, upstream, useAutoWorld, write, world, yaml } from "./helpers/skill-auto-world.js";

// The owner's skill library as a waiting release (#2147): a new commit becomes `skill-library@1.0.<n>` in the release store,
// and nothing is approved, signed or recorded as approved. Real local git, the fake gh, the real release store.

useAutoWorld();

const APPROVALS = join(home, "skill-approvals.json");
const PUBLISHED = /^skill-library: PUBLISHED skill-library@1\.0\.1 sha256:[0-9a-f]{64} 2 skills from skill-library@[0-9a-f]{12}$/;
const manifestDigest = (line: string): string => /sha256:[0-9a-f]{64}/.exec(line)?.[0] ?? "";
const bothBroken = (work: string) => {
  write(work, "skills/a/SKILL.md", skillMd("a", "x", "version: banana\n"));
  write(work, "skills/b/SKILL.md", skillMd("b", "x", "version: banana\n"));
};
const single = (w: ReturnType<typeof world>, up: ReturnType<typeof upstream>, o: Parameters<typeof update>[3] = {}) =>
  update(w, ["skill-library"], {}, { home, remote: up.bare, skills, now: NOW, resolve: async () => ({ commit: head(up) }), library: () => libraryOf(), ...o });

afterEach(() => {
  releaseStoreSettings.beforeVerify = undefined;
});

describe("a due run with the derived library", () => {
  it("publishes a release that waits, and approves and signs nothing", async () => {
    const w = world(catalogueYaml());
    const up = upstream();
    const r = await libRun(w, up);
    expect(r.rc).toBe(0);
    const i = r.lines.findIndex((l) => PUBLISHED.test(l));
    expect(i).toBeGreaterThanOrEqual(0);
    const digest = manifestDigest(r.lines[i]!);
    expect(r.lines[i + 1]).toBe(`skill-library: APPROVE skill-library 1.0.1 ${digest}`);
    expect(r.lines[i + 2]).toBe("skill-library: NOTE the release waits for the owner's approval");
    expect(r.text).toContain("1 OK");
    expect(manifestOf("skill-library", "1.0.1").skills.map((s) => s.id).sort()).toEqual([L("a"), L("b")].sort());
    expect(existsSync(APPROVALS)).toBe(false);
    expect(record()["skill-library"]).toMatchObject({ commit: head(up), result: "released", release: { catalogue: "skill-library", version: "1.0.1", digest }, failed: [] });
    expect(JSON.parse(readFileSync(join(home, "skill-auto-updates.json"), "utf8")).schema).toBe(1);
    const steps = auditLines().filter((l) => l.action === "skill-auto-update").map((l) => l.detail!.split(":")[0]);
    expect(steps).toEqual(["fetch", "import", "evaluation", "gates", "publish"]);
    expect(auditLines().filter((l) => l.action === "skill-auto-approve")).toEqual([]);
    expect(ghCalls(w).filter((c) => c.includes("pr create"))).toEqual([]);
    expect(branches(w)).toEqual([]);
    expect(everything(r.text)).not.toContain(SENTINEL);

    const one = { catalogue: "skill-library", version: "1.0.1", digest };
    expect(releaseWaits(one, { home, releases: { approved: [] } })).toBe(true);
    expect(releaseWaits(one, { home, releases: { approved: [one] } })).toBe(false);
    expect(releaseWaits(one, { home, releases: { approved: [{ ...one, digest: `sha256:${"2".repeat(64)}` }] } })).toBe(true);
    expect(releaseWaits({ ...one, version: "1.0.9" }, { home, releases: { approved: [] } })).toBe(false);
  });

  it("leaves an auto source approved and the approvals file alone for the library", async () => {
    const w = world(yaml());
    const up = upstream();
    const r = await libRun(w, up);
    expect(r.rc).toBe(0);
    expect(r.text).toContain("approved automatically");
    expect(r.lines.some((l) => PUBLISHED.test(l))).toBe(true);
    const before = readFileSync(APPROVALS, "utf8");
    expect(Object.keys(JSON.parse(before).sources)).toEqual(["ver"]);
    commit(up, (work) => write(work, "skills/a/SKILL.md", skillMd("a", "a new body")));
    const again = await single(w, up);
    expect(again.text).toContain("PUBLISHED skill-library@1.0.2");
    expect(readFileSync(APPROVALS, "utf8")).toBe(before);
    expect(record().ver).toBeDefined();
    expect(record()["skill-library"]!.release!.version).toBe("1.0.2");
  });

  it("runs with the library alone when skill-sources.yaml is not on origin", async () => {
    const w = world(catalogueYaml());
    git(w.clone, "rm", "-q", "skill-sources.yaml");
    git(w.clone, "commit", "-q", "-m", "no file");
    git(w.clone, "push", "-q", w.bare, "HEAD:main");
    const up = upstream();
    const r = await libRun(w, up);
    expect(r.rc).toBe(0);
    expect(r.lines.some((l) => PUBLISHED.test(l))).toBe(true);
    const none = await libRun(w, up, { library: () => undefined });
    expect(none.rc).toBe(1);
    expect(none.text).toContain("PROBLEM skill-sources.yaml is not on origin/");
  });
});

describe("scf skills update skill-library", () => {
  it("does the same alone and opens no pull request", async () => {
    const w = world(catalogueYaml());
    const up = upstream();
    const r = await single(w, up);
    expect(r.rc).toBe(0);
    expect(r.lines.filter((l) => /^PUBLISHED skill-library@1\.0\.1 sha256:/.test(l))).toHaveLength(1);
    expect(r.lines.some((l) => l.startsWith("APPROVE skill-library 1.0.1 sha256:"))).toBe(true);
    expect(r.lines).toContain("NOTE the release waits for the owner's approval");
    expect(existsSync(APPROVALS)).toBe(false);
    expect(ghCalls(w).filter((c) => c.includes("pr create"))).toEqual([]);
    expect(branches(w)).toEqual([]);
  });

  it("is a PROBLEM when the library is not configured", async () => {
    const w = world(catalogueYaml());
    const up = upstream();
    const r = await single(w, up, { library: () => undefined });
    expect(r.rc).toBe(1);
    expect(r.text).toContain("PROBLEM no source and no connector with the id skill-library");
  });

  it("says UNCHANGED at the same commit and repeats the approval lines while the release waits", async () => {
    const w = world(catalogueYaml());
    const up = upstream();
    await single(w, up);
    const r = await single(w, up);
    expect(r.rc).toBe(0);
    expect(r.lines[0]).toBe(`UNCHANGED skill-library is at ${head(up).slice(0, 12)} (already released); nothing to release`);
    expect(r.lines.some((l) => l.startsWith("APPROVE skill-library 1.0.1 sha256:"))).toBe(true);
    expect(r.lines).toContain("NOTE the release waits for the owner's approval");
    expect(libReleaseNames()).toEqual(["1.0.1"]);
  });

  it("says UNCHANGED for a commit that changes no skill, and publishes a new release for new skill text", async () => {
    const w = world(catalogueYaml());
    const up = upstream();
    await single(w, up);
    const c = commit(up, (work) => write(work, "docs/readme.md", "not a skill\n"));
    const r = await single(w, up);
    expect(r.lines).toContain(`UNCHANGED skill-library@${c.slice(0, 12)}: no skill changed since skill-library@1.0.1; nothing to release`);
    expect(libReleaseNames()).toEqual(["1.0.1"]);
    expect(record()["skill-library"]).toMatchObject({ commit: c, result: "unchanged", release: { version: "1.0.1" } });

    commit(up, (work) => write(work, "skills/a/SKILL.md", skillMd("a", "new text")));
    const next = await single(w, up);
    expect(next.text).toContain("PUBLISHED skill-library@1.0.2");
    expect(libReleaseNames()).toEqual(["1.0.1", "1.0.2"]);
    expect(existsSync(APPROVALS)).toBe(false);
  });
});

describe("skills that fail and a fetch that fails", () => {
  it("records a failed skill with its fixed sentence, opens one issue and keeps the release", async () => {
    const w = world(catalogueYaml(), { FAKE_GH_CLI_ISSUES: "1" });
    const up = upstream();
    await single(w, up);
    commit(up, (work) => write(work, "skills/b/SKILL.md", skillMd("b", `${SENTINEL} broken`, "version: banana\n")));
    const r = await single(w, up);
    expect(r.rc).toBe(0);
    expect(r.text).toContain(`BLOCKED ${L("b")} normalize: ${GATE_MESSAGES.normalize}`);
    expect(manifestOf("skill-library", "1.0.2").skills.map((s) => s.id)).toEqual([L("a")]);
    expect(record()["skill-library"]).toMatchObject({ result: "released", failed: [{ skill: L("b"), gate: "normalize", message: GATE_MESSAGES.normalize }] });
    const issues = JSON.parse(readFileSync(`${w.log}.cli-issues.json`, "utf8")) as { repo: string; title: string }[];
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ repo: "example/library", title: `Skill ${L("b")} failed the normalize gate` });
    expect(everything(r.text)).not.toContain(SENTINEL);
    expect(everything(r.text)).not.toContain("banana");
  });

  it("keeps the last release in the record when every skill fails, and later releases again", async () => {
    const w = world(catalogueYaml());
    const up = upstream();
    await single(w, up);
    commit(up, bothBroken);
    const blocked = await single(w, up);
    expect(blocked.rc).toBe(1);
    expect(blocked.text).toContain("PROBLEM no skill of skill-library@");
    expect(record()["skill-library"]).toMatchObject({ result: "blocked", release: { catalogue: "skill-library", version: "1.0.1" } });
    expect(libReleaseNames()).toEqual(["1.0.1"]);
    commit(up, (work) => {
      write(work, "skills/a/SKILL.md", skillMd("a", "restored a"));
      write(work, "skills/b/SKILL.md", skillMd("b", "restored b"));
    });
    const r = await single(w, up);
    expect(r.text).toContain("PUBLISHED skill-library@1.0.2");
    expect(record()["skill-library"]).toMatchObject({ result: "released", release: { version: "1.0.2" } });
    expect(libReleaseNames()).toEqual(["1.0.1", "1.0.2"]);
  });

  it("is a PROBLEM that releases nothing when every skill fails at the first run", async () => {
    const w = world(catalogueYaml());
    const up = upstream();
    commit(up, bothBroken);
    const r = await single(w, up);
    expect(r.rc).toBe(1);
    expect(libReleaseNames()).toEqual([]);
    expect(record()["skill-library"]).toMatchObject({ result: "blocked" });
    expect(record()["skill-library"]!.release).toBeUndefined();
  });

  it("is a PROBLEM that writes nothing when the upstream cannot be reached", async () => {
    const w = world(catalogueYaml());
    const up = upstream();
    const r = await libRun(w, up, {
      resolve: async () => {
        throw new LsRemoteError("unreachable");
      },
    });
    expect(r.rc).toBe(1);
    expect(r.lines).toContain(`skill-library: PROBLEM the upstream repository ${LIB_KEY} could not be reached; nothing was released`);
    for (const f of ["skill-releases", "skill-auto-updates.json", "skill-approvals.json"]) expect(existsSync(join(home, f))).toBe(false);
    expect(JSON.parse(readFileSync(join(home, "skill-update-checks.json"), "utf8")).sources["skill-library"].outcome).toBe("PROBLEM");
  });
});

describe("a run that stops halfway", () => {
  const storeClean = () => {
    const dir = join(home, "skill-releases", "skill-library");
    return !existsSync(dir) || readdirSync(dir).length === 0;
  };
  const lock = join(home, "skill-auto-update-skill-library.lock");

  it("leaves no version folder, no temporary folder and no lock after an abort", async () => {
    const w = world(catalogueYaml());
    const up = upstream();
    const ac = new AbortController();
    const lines: string[] = [];
    const outcome = await updateSource("skill-library", {}, (l) => lines.push(l), {
      cwd: w.clone,
      home,
      remote: up.bare,
      skills,
      now: NOW,
      env: w.env,
      library: () => libraryOf(),
      resolve: async () => {
        ac.abort();
        return { commit: head(up) };
      },
    }, ac.signal);
    expect(outcome).toBe("PROBLEM");
    expect(lines.join("\n")).toContain("interrupted");
    expect(storeClean()).toBe(true);
    expect(existsSync(lock)).toBe(false);
    const r = await single(w, up);
    expect(r.text).toContain("PUBLISHED skill-library@1.0.1");
  });

  it("leaves no folder when the publish fails while writing", async () => {
    const w = world(catalogueYaml());
    const up = upstream();
    releaseStoreSettings.beforeVerify = () => {
      throw new ReleaseStoreError("stopped in the test");
    };
    const r = await single(w, up);
    expect(r.rc).toBe(1);
    expect(r.text).toContain("PROBLEM stopped in the test; nothing was released");
    expect(storeClean()).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(join(home, "skill-auto-updates.json"))).toBe(false);
  });

  it("stops with a PROBLEM when the record cannot be written after publishing, and reuses the release next time", async () => {
    const w = world(catalogueYaml());
    const up = upstream();
    // The record is written under its own lock: while another process holds it, the write fails with a StoreError.
    const recordLock = join(home, "skill-auto-updates.lock");
    const waited = autoUpdatesSettings.waitMs;
    autoUpdatesSettings.waitMs = 0;
    expect(acquireLock(recordLock, 0)).toBe(true);
    let r: Awaited<ReturnType<typeof single>>;
    try {
      r = await single(w, up);
    } finally {
      releaseLock(recordLock);
      autoUpdatesSettings.waitMs = waited;
    }
    expect(r.rc).toBe(1);
    expect(r.text).toContain("PROBLEM skill-library@1.0.1 was published but skill-auto-updates.json could not be written");
    expect(r.text).not.toContain("PUBLISHED");
    expect(libReleaseNames()).toEqual(["1.0.1"]);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(APPROVALS)).toBe(false);

    expect(existsSync(join(home, "skill-auto-updates.json"))).toBe(false);

    // A retry while the record is still unwritable finds the stored release, but must not report success or skip the record.
    autoUpdatesSettings.waitMs = 0;
    expect(acquireLock(recordLock, 0)).toBe(true);
    let held: Awaited<ReturnType<typeof single>>;
    try {
      held = await single(w, up);
    } finally {
      releaseLock(recordLock);
      autoUpdatesSettings.waitMs = waited;
    }
    expect(held.rc).toBe(1);
    expect(held.text).toContain("PROBLEM skill-library@1.0.1 is in the release store but skill-auto-updates.json could not be written");
    expect(held.text).not.toContain("nothing to release");
    expect(existsSync(join(home, "skill-auto-updates.json"))).toBe(false);
    expect(libReleaseNames()).toEqual(["1.0.1"]);

    const again = await single(w, up);
    expect(again.rc).toBe(0);
    expect(again.text).toContain("skill-library@1.0.1 already holds these skills; nothing to release");
    expect(again.lines.some((l) => l.startsWith("APPROVE skill-library 1.0.1 sha256:"))).toBe(true);
    expect(libReleaseNames()).toEqual(["1.0.1"]);
    expect(record()["skill-library"]).toMatchObject({ result: "released", release: { version: "1.0.1" } });
  });
});
