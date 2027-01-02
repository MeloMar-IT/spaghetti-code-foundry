import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { StoreError } from "../src/auth/store.js";
import { ensureSkillLock, skillSession } from "../src/engine/skill-lock.js";
import type { RunSummary, StepRecord } from "../src/engine/state.js";
import {
  LIBRARY_CHOICES_FILE, LIBRARY_FALLBACK_CODES, LIBRARY_FALLBACK_TEXT, LIBRARY_RELEASE_LABEL, LIBRARY_SOURCE, MAX_LIBRARY_CHOICES_BYTES,
  libraryChoicesPath, libraryCopy, libraryCopyId, libraryLogLines, libraryPayloadFailures, planLibraryCopies, readLibraryChoices, setLibraryChoice, withLibraryCopies,
  type LibraryChoicesRead, type LibraryFallbackCode,
} from "../src/skills/library-versions.js";
import { LIBRARY_SOURCE_ID } from "../src/skills/library-source.js";
import { normalizeSkill, sourceQualifiedId } from "../src/skills/normalize.js";
import { foundryPackageFiles, parseSkillPackage } from "../src/skills/package.js";
import type { RegisteredSkill } from "../src/skills/registry.js";
import { resolveSkills, type ResolveOptions } from "../src/skills/resolve.js";
import { RUN_SKILL_LOCK_FILE } from "../src/skills/run-lock.js";
import { ToolPolicySchema, type SkillPackage } from "../src/skills/schema.js";
import { libraryVersionRows } from "../src/server/api-skills.js";
import { runSkillView } from "../src/server/skill-view.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      chmodSync(d, 0o700);
    } catch {
      // gone already
    }
    rmSync(d, { recursive: true, force: true });
  }
});
const tmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

const REPO = "o/lib";
/** The review block must stay below the coding block, so a skill with reviewer checks needs a body of a real size. */
const LONG = "Some guidance for the agent. ".repeat(100);
const ORIGIN = { source: LIBRARY_SOURCE, repository: "https://github.com/o/lib", repositoryKey: "github.com/o/lib", commit: "a".repeat(40) };
const copyIdOf = (id: string) => libraryCopyId(REPO, id)!;
const TOOLS = ToolPolicySchema.parse({});
const OPTS: ResolveOptions = { role: "coder", include: [], exclude: [] };
const ok = (ids: Record<string, { by: string; at: string }>): LibraryChoicesRead => ({ state: "ok", ids });
const chosen = (...ids: string[]): LibraryChoicesRead => ok(Object.fromEntries(ids.map((i) => [i, { by: "admin", at: "2026-01-01T00:00:00.000Z" }])));

/** A copy as the library's release gives it: normalized from files, packaged as a Foundry package and read again. */
function copyPackage(name: string, o: { review?: string; text?: string; deps?: string; network?: boolean } = {}): SkillPackage {
  const front = `name: ${name}\ndescription: Library copy of ${name}.\n${o.deps ? `metadata:\n  dependencies: ${o.deps}\n` : ""}`;
  const files = [{ path: "SKILL.md", content: Buffer.from(`---\n${front}---\n\n${o.text ?? (o.review !== undefined ? LONG : "Library text.")}\n`) }];
  if (o.review !== undefined) files.push({ path: "REVIEW.md", content: Buffer.from(o.review) });
  const r = normalizeSkill(ORIGIN, { root: `skills/${name}`, files });
  if (!r.ok) throw new Error(r.reasons.join("; "));
  const parsed = parseSkillPackage(foundryPackageFiles(r.skill.package));
  return o.network ? ({ ...parsed, tool_profile: { ...parsed.tool_profile, network: true } } as SkillPackage) : parsed;
}

function registered(pkg: SkillPackage, o: { source: "builtin" | "catalogue"; label: string; pin?: string }): RegisteredSkill {
  return {
    key: `${pkg.id}@${pkg.version}`, id: pkg.id, version: pkg.version, source: o.source, label: o.label, dir: "/x", active: true,
    trust: o.source === "builtin" ? "builtin" : "approved", pin: o.pin ?? "pinned", digest: pkg.digest, pkg,
  } as unknown as RegisteredSkill;
}
function builtin(id: string, o: { review?: string; text?: string; deps?: string[]; roles?: string[] } = {}): RegisteredSkill {
  const pkg = {
    id, version: "1.0.0", description: `About ${id}.`, instructions: o.text ?? (o.review ? LONG : "Built-in text."), roles: o.roles ?? [], dependencies: (o.deps ?? []).map((d) => ({ id: d })), conflicts: [],
    capabilities: [], risk: "low", digest: `sha256:${"b".repeat(64)}`, ...(o.review ? { review: o.review } : {}),
  } as unknown as SkillPackage;
  return registered(pkg, { source: "builtin", label: "built-in" });
}
function copy(name: string, o: Parameters<typeof copyPackage>[1] & { pin?: string; label?: string } = {}): RegisteredSkill {
  return registered(copyPackage(name, o), { source: "catalogue", label: o.label ?? `${LIBRARY_RELEASE_LABEL}1.0.1`, ...(o.pin ? { pin: o.pin } : {}) });
}
interface FakeReg {
  skills: RegisteredSkill[];
  byKey: Map<string, RegisteredSkill>;
  problems: { kind: string; source: string; label: string; root: string; reason: string }[];
  revoked?: Map<string, { by: string; on: string; reason: string }>;
}
const reg = (...skills: RegisteredSkill[]): FakeReg => ({ skills, byKey: new Map(skills.map((s) => [s.key, s])), problems: [] });
const regOf = (r: FakeReg) => r as unknown as Parameters<typeof planLibraryCopies>[0];
const plan = (r: FakeReg, ids: string[], choices: LibraryChoicesRead, opts: ResolveOptions = OPTS, repository = REPO) =>
  planLibraryCopies(regOf(r), ids, { choices, repository, tools: TOOLS, opts });

describe("the choices file", () => {
  const file = (home: string) => libraryChoicesPath(home);
  it("reads none, ok and the unreadable forms without throwing", () => {
    const home = tmp("libchoice-");
    expect(readLibraryChoices({ home })).toEqual({ state: "none" });
    writeFileSync(file(home), "{nope");
    expect(readLibraryChoices({ home })).toEqual({ state: "unreadable", reason: "is not valid JSON" });
    writeFileSync(file(home), JSON.stringify({ schema: 1, ids: { nodejs: { by: "a", at: "x" } } }));
    expect(readLibraryChoices({ home }).state).toBe("unreadable");
    writeFileSync(file(home), JSON.stringify({ schema: 2, ids: {} }));
    expect(readLibraryChoices({ home })).toEqual({ state: "unreadable", reason: "has the wrong format" });
    writeFileSync(file(home), " ".repeat(MAX_LIBRARY_CHOICES_BYTES + 1));
    expect(readLibraryChoices({ home })).toEqual({ state: "unreadable", reason: `is larger than ${MAX_LIBRARY_CHOICES_BYTES} bytes` });
    rmSync(file(home));
    writeFileSync(join(home, "real.json"), "{}");
    symlinkSync(join(home, "real.json"), file(home));
    expect(readLibraryChoices({ home })).toEqual({ state: "unreadable", reason: "is a symbolic link" });
  });

  it("sets, repeats and undoes a choice, in a private file", () => {
    const home = tmp("libchoice-");
    const now = new Date("2026-02-03T04:05:06.000Z");
    expect(setLibraryChoice("nodejs", "library", { by: "admin@x", waitMs: 0, now, home })).toBe("set");
    expect(setLibraryChoice("nodejs", "library", { by: "admin@x", waitMs: 0, now, home })).toBe("unchanged");
    expect(readLibraryChoices({ home })).toEqual({ state: "ok", ids: { nodejs: { by: "admin@x", at: now.toISOString() } } });
    expect(statSync(file(home)).mode & 0o777).toBe(0o600);
    expect(setLibraryChoice("nodejs", "built-in", { by: "admin@x", waitMs: 0, home })).toBe("removed");
    expect(setLibraryChoice("nodejs", "built-in", { by: "admin@x", waitMs: 0, home })).toBe("unchanged");
    expect(readLibraryChoices({ home })).toEqual({ state: "ok", ids: {} });
  });

  it("never overwrites an unreadable file", () => {
    const home = tmp("libchoice-");
    writeFileSync(file(home), "{nope");
    let error: unknown;
    try {
      setLibraryChoice("nodejs", "library", { by: "admin", waitMs: 0, home });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(StoreError);
    expect((error as StoreError).kind).toBe("unreadable");
    expect((error as StoreError).message).toContain(LIBRARY_CHOICES_FILE);
    expect(readFileSync(file(home), "utf8")).toBe("{nope");
  });

  it("answers at once when the data folder is locked", () => {
    const home = tmp("libchoice-");
    mkdirSync(join(home, "skill-library-choices.lock"));
    const t0 = Date.now();
    let kind: string | undefined;
    try {
      setLibraryChoice("nodejs", "library", { by: "admin", waitMs: 0, home });
    } catch (e) {
      kind = e instanceof StoreError ? e.kind : "other";
    }
    expect(kind).toBe("locked");
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(existsSync(file(home))).toBe(false);
  });
});

describe("libraryCopyId and libraryCopy", () => {
  it("is the source-qualified id of the derived library source", () => {
    expect(LIBRARY_SOURCE).toBe(LIBRARY_SOURCE_ID);
    expect(libraryCopyId(REPO, "nodejs")).toBe(sourceQualifiedId({ source: "skill-library", repositoryKey: "github.com/o/lib" }, "nodejs"));
    expect(libraryCopyId("", "nodejs")).toBeUndefined();
    expect(libraryCopyId("not a repository", "nodejs")).toBeUndefined();
  });
  it("finds only a copy from an approved release of the library", () => {
    const good = copy("nodejs");
    expect(good.id).toBe(copyIdOf("nodejs"));
    expect(libraryCopy(regOf(reg(good)), good.id)).toBe(good);
    expect(libraryCopy(regOf(reg(copy("nodejs", { label: "data folder" }))), good.id)).toBeUndefined();
    expect(LIBRARY_FALLBACK_CODES.every((c) => typeof LIBRARY_FALLBACK_TEXT[c] === "string")).toBe(true);
  });
});

describe("REVIEW.md of a library skill", () => {
  it("goes from normalization through the package and the lock to the reviewer block", () => {
    const pkg = copyPackage("nodejs", { review: "Check that every promise is awaited.\n" });
    expect(pkg.review).toBe("Check that every promise is awaited.");
    const files = foundryPackageFiles(pkg);
    expect(files.some((f) => f.path === "REVIEW.md")).toBe(true);
    const t = lockSetup({ registry: reg(builtin("nodejs", { review: "Built-in checks." }), copy("nodejs", { review: "Check that every promise is awaited.\n" })), choices: chosen("nodejs") });
    expect(ensureSkillLock(t.engine, t.deps)).toBeUndefined();
    const s = skillSession(t.engine, t.deps, "reviewer");
    expect("payload" in s && s.payload?.text).toContain("Check that every promise is awaited.");
    expect("payload" in s && s.payload?.text).not.toContain("Built-in checks.");
  });
});

describe("planLibraryCopies", () => {
  const b = () => builtin("nodejs", { review: "Built-in checks." });
  it("changes nothing without a choice, for a missing repository or an unreadable file", () => {
    const r = reg(b(), copy("nodejs", { review: "Library checks." }));
    for (const p of [plan(r, ["nodejs"], { state: "none" }), plan(r, ["nodejs"], chosen("other"))]) {
      expect(p.ids).toEqual(["nodejs"]);
      expect(p.uses).toEqual([]);
      expect(p.swaps.size).toBe(0);
    }
    const unreadable = plan(r, ["nodejs"], { state: "unreadable", reason: "is not valid JSON" });
    expect(unreadable.ids).toEqual(["nodejs"]);
    expect(unreadable.unreadable).toBe("is not valid JSON");
    expect(plan(r, ["nodejs"], chosen("nodejs"), OPTS, "").uses[0]).toMatchObject({ use: "built-in", code: "no-library" });
  });

  it("swaps a chosen id in the request and in the mandatory list; ignores an id that is not built-in", () => {
    const r = reg(b(), builtin("reliability-checklist"), copy("nodejs", { review: "Library checks." }), copy("reliability-checklist"), copy("x"));
    const p = plan(r, ["nodejs", "other"], chosen("nodejs", "reliability-checklist", "x"), { ...OPTS, include: ["reliability-checklist"] });
    expect(p.ids).toEqual([copyIdOf("nodejs"), "other"]);
    expect(p.include).toEqual([copyIdOf("reliability-checklist")]);
    expect(p.baseIds).toEqual(["nodejs", "other"]);
    expect(p.uses.map((u) => [u.builtin, u.use])).toEqual([["nodejs", "library"], ["reliability-checklist", "library"]]);
  });

  const code = (r: FakeReg, opts: ResolveOptions = OPTS) => plan(r, ["nodejs"], chosen("nodejs"), opts).uses[0]?.code;
  it("gives the reason code of a copy that cannot be used", () => {
    expect(code(reg(b()))).toBe("not-released");
    expect(code(reg(b(), copy("nodejs", { label: "data folder", review: "r" })))).toBe("not-released");
    expect(code(reg(b(), copy("nodejs", { pin: "unpinned", review: "r" })))).toBe("unpinned");
    expect(code(reg(b(), copy("nodejs", { review: "r" })), { ...OPTS, exclude: ["nodejs"] })).toBe("excluded");
    expect(code(reg(b(), copy("nodejs", { review: "r" })), { ...OPTS, exclude: [copyIdOf("nodejs")] })).toBe("excluded");
    expect(code(reg(b(), copy("nodejs", { review: "r", text: "x".repeat(800) })), { ...OPTS, limits: { maxSkillTokens: 100 } })).toBe("too-large");
    expect(code(reg(b(), copy("nodejs", { review: "r", network: true })))).toBe("tools");
    expect(code(reg(b(), copy("nodejs")))).toBe("no-review-checks");
    const revoked = reg(b());
    revoked.revoked = new Map([[`${copyIdOf("nodejs")}@0.1.0`, { by: "skill-library@1.0.2", on: "2026-01-01", reason: "bad" }]]);
    expect(code(revoked)).toBe("revoked");
  });

  it("reports a tampered approved release as a digest mismatch, not as missing", () => {
    const r = reg(b());
    r.problems.push({ kind: "root-refused", source: "catalogue", label: `${LIBRARY_RELEASE_LABEL}1.0.1`, root: "x", reason: "does not match" });
    expect(code(r)).toBe("digest-mismatch");
  });
});

describe("withLibraryCopies", () => {
  /** The selection of the plain resolver, as skill-lock.ts runs it. */
  function run(r: FakeReg, ids: string[], choices: LibraryChoicesRead, opts: ResolveOptions = OPTS, more: { payloadFailures?: () => { copyId: string; code: LibraryFallbackCode }[] } = {}) {
    const p = plan(r, ids, choices, opts);
    const rounds: string[][] = [];
    const out = withLibraryCopies(regOf(r), p, {
      round: (i, include) => (rounds.push(i), resolveSkills(regOf(r), i, { ...opts, include })),
      selectedOf: (x) => (x.ok ? x.selected : undefined),
      codeOf: (x, id) => x.decisions.find((d) => d.id === id && d.outcome === "rejected")?.code as LibraryFallbackCode | undefined,
      ...(more.payloadFailures ? { payloadFailures: more.payloadFailures } : {}),
    });
    return { out, rounds, p };
  }
  const big = (n: number) => "x".repeat(n);

  it("runs the selection once, as before, when nothing is swapped", () => {
    const { out, rounds } = run(reg(builtin("a")), ["a"], { state: "none" });
    expect(rounds).toEqual([["a"]]);
    expect(out.uses).toEqual([]);
    expect(out.result.selected.map((s) => s.id)).toEqual(["a"]);
  });

  it("keeps a copy that fits", () => {
    const { out } = run(reg(builtin("nodejs"), copy("nodejs")), ["nodejs"], chosen("nodejs"));
    expect(out.result.selected.map((s) => s.id)).toEqual([copyIdOf("nodejs")]);
    expect(out.uses).toMatchObject([{ builtin: "nodejs", use: "library", id: copyIdOf("nodejs") }]);
  });

  it("moves a copy back to the built-in skill when it does not fit the budget with the others", () => {
    const limits = { maxTokens: 100 };
    const r = reg(builtin("b", { text: big(200) }), builtin("nodejs"), copy("nodejs", { text: big(280) }));
    const { out } = run(r, ["b", "nodejs"], chosen("nodejs"), { ...OPTS, limits });
    expect(out.result.selected.map((s) => s.id)).toEqual(["b", "nodejs"]);
    expect(out.uses).toMatchObject([{ builtin: "nodejs", use: "built-in", id: "nodejs", code: "over-budget", copy: copyIdOf("nodejs") }]);
  });

  it("moves back only the copy that lost its slot when two are chosen", () => {
    const limits = { maxTokens: 100 };
    const r = reg(builtin("nodejs"), builtin("typescript"), copy("nodejs"), copy("typescript", { text: big(400) }));
    const { out, rounds } = run(r, ["nodejs", "typescript"], chosen("nodejs", "typescript"), { ...OPTS, limits });
    expect(out.uses.map((u) => [u.builtin, u.use])).toEqual([["nodejs", "library"], ["typescript", "built-in"]]);
    expect(out.result.selected.map((s) => s.id).sort()).toEqual([copyIdOf("nodejs"), "typescript"].sort());
    expect(rounds.length).toBeLessThanOrEqual(2 * 2 + 2);
  });

  it("finds the copy that displaced another requested skill", () => {
    const limits = { maxTokens: 100 };
    const r = reg(builtin("nodejs"), builtin("zzz", { text: big(200) }), copy("nodejs", { text: big(300) }));
    const { out } = run(r, ["nodejs", "zzz"], chosen("nodejs"), { ...OPTS, limits });
    expect(out.result.selected.map((s) => s.id).sort()).toEqual(["nodejs", "zzz"]);
    expect(out.uses[0]).toMatchObject({ use: "built-in", code: "over-budget" });
  });

  it("returns a copy whose dependencies bring in a skill the built-in run did not have", () => {
    const r = reg(builtin("nodejs"), builtin("helper"), copy("nodejs", { deps: "[helper]" }));
    const { out } = run(r, ["nodejs"], chosen("nodejs"));
    expect(out.result.selected.map((s) => s.id)).toEqual(["nodejs"]);
    expect(out.uses[0]).toMatchObject({ use: "built-in" });
  });

  it("moves back a copy the real payload would not carry", () => {
    const failures = vi.fn().mockReturnValueOnce([{ copyId: copyIdOf("nodejs"), code: "over-budget" }]).mockReturnValue([]);
    const { out } = run(reg(builtin("nodejs"), copy("nodejs")), ["nodejs"], chosen("nodejs"), OPTS, { payloadFailures: failures });
    expect(out.result.selected.map((s) => s.id)).toEqual(["nodejs"]);
    expect(out.uses[0]).toMatchObject({ use: "built-in", code: "over-budget" });
  });

  it("keeps the mandatory built-in skill when its copy is too large", () => {
    const r = reg(builtin("reliability-checklist"), copy("reliability-checklist", { text: big(800) }));
    const { out } = run(r, [], chosen("reliability-checklist"), { ...OPTS, include: ["reliability-checklist"], limits: { maxSkillTokens: 100 } });
    expect(out.result.ok).toBe(true);
    expect(out.result.selected).toMatchObject([{ id: "reliability-checklist", reason: "mandatory" }]);
    expect(out.uses[0]).toMatchObject({ use: "built-in", code: "too-large" });
  });

  it("uses the reason of the caller when a canonical choice drops the copy, and always ends", () => {
    const p = plan(reg(builtin("a"), builtin("b"), copy("a"), copy("b")), ["a", "b"], chosen("a", "b"));
    let calls = 0;
    const out = withLibraryCopies(regOf(reg()), p, {
      round: (ids) => (calls++, ids),
      selectedOf: (ids) => (ids.some((i) => i === copyIdOf("a")) ? ids.filter((i) => i !== copyIdOf("a")).map((id) => ({ id })) : ids.map((id) => ({ id }))),
      codeOf: () => "not-canonical",
    });
    expect(out.uses.find((u) => u.builtin === "a")).toMatchObject({ use: "built-in", code: "not-canonical" });
    expect(out.uses.find((u) => u.builtin === "b")).toMatchObject({ use: "library" });
    expect(calls).toBeLessThanOrEqual(6);
  });

  it("writes the log lines with the code and its sentence", () => {
    const lines = libraryLogLines(
      [
        { builtin: "nodejs", use: "library", id: copyIdOf("nodejs"), version: "0.1.0", digest: `sha256:${"a".repeat(64)}` },
        { builtin: "typescript", use: "built-in", id: "typescript", version: "1.0.0", digest: "", code: "revoked" },
      ],
      "skill library",
    );
    expect(lines[0]).toContain("· skill library: nodejs uses the library copy");
    expect(lines[1]).toContain("! skill library: typescript uses the built-in skill typescript@1.0.0: revoked");
    expect(lines[1]).toContain(LIBRARY_FALLBACK_TEXT.revoked);
  });
});

describe("libraryPayloadFailures", () => {
  it("names a copy whose reviewer checks do not fit the reviewer limits", () => {
    const c = copy("nodejs", { review: "y".repeat(2000) });
    const selected = [{ id: c.id, version: c.version, digest: c.digest, reason: "requested" as const, requiredBy: [], estimatedTokens: 10 }];
    const bad = libraryPayloadFailures(reg(c), selected, new Map([[c.id, { review: true }]]), { maxTokens: 15000, reviewMaxTokens: 5000, reviewMaxSkillTokens: 100 });
    expect(bad).toEqual([{ copyId: c.id, code: "no-review-checks" }]);
    const good = libraryPayloadFailures(reg(c), selected, new Map([[c.id, { review: true }]]), { maxTokens: 15000, reviewMaxTokens: 5000, reviewMaxSkillTokens: 3000 });
    expect(good).toEqual([]);
  });
});

/** An engine like the one of tests/engine-skill-lock.test.ts, with the library repository set. */
function lockSetup(o: { registry: FakeReg; choices?: LibraryChoicesRead; ids?: string[]; config?: Record<string, unknown> }) {
  const runDir = tmp("libenginelock-");
  const logs: string[] = [];
  const ids = o.ids ?? ["nodejs"];
  const output = `READY\nSKILL_REQUEST: ${JSON.stringify({ version: 1, skills: ids.map((id) => ({ id, reason: "Needed", evidence: ["catalogue:" + id] })) })}\n`;
  const gate: StepRecord = { id: "risk_gate", type: "shell", visit: 1, ok: true, output, startedAt: "", durationMs: 0, logFile: "" };
  const summary = {
    runId: "run-1", runDir, history: [gate], workdir: runDir, flowDef: { steps: [{ id: "risk_gate", type: "shell", run: 'x | node "$FACTORY_TOOLS/skill-request" # /skill-request' }] },
  } as unknown as RunSummary;
  const save = vi.fn();
  const config = ConfigSchema.parse({ skills: { authoring: { repository: REPO }, ...o.config } });
  const engine = { summary, config, log: (m: string) => logs.push(m), save };
  const deps = {
    discover: () => o.registry as unknown as ReturnType<NonNullable<Parameters<typeof ensureSkillLock>[1]>["discover"] & (() => never)>,
    commitOf: () => "f".repeat(40), now: new Date("2026-01-01T00:00:00.000Z"),
    ...(o.choices ? { libraryChoices: o.choices } : {}),
  } as Parameters<typeof ensureSkillLock>[1];
  return { engine, summary, runDir, logs, save, deps };
}
const lockBytes = (runDir: string) => readFileSync(join(runDir, RUN_SKILL_LOCK_FILE));

describe("ensureSkillLock with a library choice", () => {
  const regular = () => reg(builtin("nodejs", { review: "Built-in checks." }), copy("nodejs", { review: "Library checks." }));

  it("locks the copy, records it and logs it", () => {
    const t = lockSetup({ registry: regular(), choices: chosen("nodejs") });
    expect(ensureSkillLock(t.engine, t.deps)).toBeUndefined();
    const lock = JSON.parse(lockBytes(t.runDir).toString("utf8"));
    const c = regular().skills[1]!;
    expect(lock.skills).toMatchObject([{ id: c.id, version: c.version, digest: c.digest, source: "catalogue", selection: "requested", reason: "Needed" }]);
    expect(t.summary.skillLibrary).toMatchObject({ planHash: lock.planHash, uses: [{ builtin: "nodejs", use: "library", id: c.id }] });
    expect(t.logs.some((l) => l.includes("· skill library: nodejs uses the library copy"))).toBe(true);
    expect(t.save).toHaveBeenCalled();
  });

  it("uses the built-in skill and says why when the copy is revoked", () => {
    const r = reg(builtin("nodejs", { review: "Built-in checks." }));
    r.revoked = new Map([[`${copyIdOf("nodejs")}@0.1.0`, { by: "skill-library@1.0.2", on: "2026-01-01", reason: "bad" }]]);
    const t = lockSetup({ registry: r, choices: chosen("nodejs") });
    expect(ensureSkillLock(t.engine, t.deps)).toBeUndefined();
    expect(JSON.parse(lockBytes(t.runDir).toString("utf8")).skills).toMatchObject([{ id: "nodejs", source: "builtin" }]);
    expect(t.logs.some((l) => l.includes("! skill library: nodejs uses the built-in skill nodejs@1.0.0: revoked"))).toBe(true);
    expect(t.summary.skillLibrary?.uses[0]).toMatchObject({ use: "built-in", code: "revoked" });
  });

  it("falls back for an oversized copy and for a copy without tools", () => {
    const limits = { selection: { max_skill_tokens: 100 } };
    const big = lockSetup({ registry: reg(builtin("nodejs", { review: "r", text: "Small." }), copy("nodejs", { review: "r", text: "x".repeat(800) })), choices: chosen("nodejs"), config: limits });
    expect(ensureSkillLock(big.engine, big.deps)).toBeUndefined();
    expect(big.summary.skillLibrary?.uses[0]).toMatchObject({ use: "built-in", code: "too-large" });
    const net = lockSetup({ registry: reg(builtin("nodejs", { review: "r" }), copy("nodejs", { review: "r", network: true })), choices: chosen("nodejs") });
    expect(ensureSkillLock(net.engine, net.deps)).toBeUndefined();
    expect(net.summary.skillLibrary?.uses[0]).toMatchObject({ use: "built-in", code: "tools" });
  });

  it("applies the choice to skills.selection.include", () => {
    const r = reg(builtin("reliability-checklist"), builtin("other"), copy("reliability-checklist"));
    const t = lockSetup({ registry: r, choices: chosen("reliability-checklist"), ids: ["other"], config: { selection: { include: ["reliability-checklist"] } } });
    expect(ensureSkillLock(t.engine, t.deps)).toBeUndefined();
    const lock = JSON.parse(lockBytes(t.runDir).toString("utf8"));
    expect(lock.skills.map((s: { id: string; selection: string }) => [s.id, s.selection])).toEqual(
      expect.arrayContaining([[copyIdOf("reliability-checklist"), "mandatory"], ["other", "requested"]]),
    );
  });

  it("keeps the copy of a lock when the choice is undone, and gives the built-in skill to a new lock", () => {
    const t = lockSetup({ registry: regular(), choices: chosen("nodejs") });
    expect(ensureSkillLock(t.engine, t.deps)).toBeUndefined();
    const before = lockBytes(t.runDir);
    const later = { ...t.deps, libraryChoices: { state: "none" } as LibraryChoicesRead };
    expect(ensureSkillLock(t.engine, later)).toBeUndefined();
    expect(Buffer.compare(lockBytes(t.runDir), before)).toBe(0);
    expect(t.logs.at(-1)).toMatch(/verified 1 skill$/);
    expect(t.summary.skillLibrary?.uses[0]?.use).toBe("library");
    const fresh = lockSetup({ registry: regular(), choices: { state: "none" } });
    expect(ensureSkillLock(fresh.engine, fresh.deps)).toBeUndefined();
    expect(JSON.parse(lockBytes(fresh.runDir).toString("utf8")).skills).toMatchObject([{ id: "nodejs", source: "builtin" }]);
  });

  it("writes the same lock and no record without a choice", () => {
    const plain = lockSetup({ registry: regular(), choices: { state: "none" } });
    const unreadable = lockSetup({ registry: regular(), choices: { state: "unreadable", reason: "is not valid JSON" } });
    const other = lockSetup({ registry: regular(), choices: chosen("typescript") });
    for (const t of [plain, unreadable, other]) expect(ensureSkillLock(t.engine, t.deps)).toBeUndefined();
    expect(Buffer.compare(lockBytes(plain.runDir), lockBytes(other.runDir))).toBe(0);
    expect(Buffer.compare(lockBytes(plain.runDir), lockBytes(unreadable.runDir))).toBe(0);
    expect(plain.summary.skillLibrary).toBeUndefined();
    expect(other.summary.skillLibrary).toBeUndefined();
    expect(plain.logs.some((l) => l.includes("skill library"))).toBe(false);
    expect(unreadable.logs.some((l) => l.includes("choices-unreadable"))).toBe(true);
  });

  it("gives the reviewer the checks of the copy from the lock", () => {
    const t = lockSetup({ registry: regular(), choices: chosen("nodejs") });
    expect(ensureSkillLock(t.engine, t.deps)).toBeUndefined();
    const s = skillSession(t.engine, t.deps, "reviewer");
    const text = "payload" in s ? s.payload?.text : undefined;
    expect(text).toContain("Library checks.");
    expect(text).not.toContain("Built-in checks.");
  });

  it("keeps a copy only when it also carries the reviewer checks of the built-in skill", () => {
    const t = lockSetup({ registry: reg(builtin("nodejs", { review: "Built-in checks." }), copy("nodejs")), choices: chosen("nodejs") });
    expect(ensureSkillLock(t.engine, t.deps)).toBeUndefined();
    expect(t.summary.skillLibrary?.uses[0]).toMatchObject({ use: "built-in", code: "no-review-checks" });
  });
});

describe("runSkillView and the rows of the Skills card", () => {
  function locked(admin: boolean) {
    const registry = reg(builtin("nodejs", { review: "Built-in checks." }), copy("nodejs", { review: "Library checks." }));
    const t = lockSetup({ registry, choices: chosen("nodejs") });
    expect(ensureSkillLock(t.engine, t.deps)).toBeUndefined();
    return { t, view: runSkillView(t.summary, { admin }) };
  }
  it("shows which one was used; the digest only to an administrator", () => {
    const a = locked(true);
    expect(a.view?.library).toMatchObject([{ builtin: "nodejs", use: "library", id: copyIdOf("nodejs") }]);
    expect(a.view?.library?.[0]?.digest).toMatch(/^sha256:/);
    expect(a.view?.resolved[0]?.replaces).toBe("nodejs");
    expect(a.view?.requested[0]).toMatchObject({ id: "nodejs", state: "selected" });
    const u = locked(false);
    expect(u.view?.library?.[0]?.digest).toBeUndefined();
    expect(JSON.stringify(u.view)).not.toContain("sha256:");
  });
  it("ignores a record of another plan and drops an unknown code", () => {
    const { t } = locked(true);
    t.summary.skillLibrary = { planHash: "sha256:" + "0".repeat(64), uses: t.summary.skillLibrary!.uses };
    expect(runSkillView(t.summary, { admin: true })?.library).toBeUndefined();
    t.summary.skillLibrary = {
      planHash: JSON.parse(lockBytes(t.runDir).toString("utf8")).planHash,
      uses: [{ builtin: "nodejs", use: "built-in", id: "nodejs", version: "1.0.0", digest: "", code: "made-up" as LibraryFallbackCode }],
    };
    const v = runSkillView(t.summary, { admin: true })?.library;
    expect(v).toEqual([{ builtin: "nodejs", use: "built-in", id: "nodejs", version: "1.0.0" }]);
  });

  const skills = ConfigSchema.parse({ skills: { authoring: { repository: REPO } } }).skills;
  it("lists a built-in with a copy, and a choice without a copy, and nothing else", () => {
    const r = reg(builtin("nodejs", { review: "b" }), builtin("typescript"), builtin("java"), copy("nodejs", { review: "l" }));
    const rows = libraryVersionRows(skills, regOf(r), chosen("typescript"));
    expect(rows.map((x) => x.id)).toEqual(["nodejs", "typescript"]);
    expect(rows[0]).toMatchObject({ id: "nodejs", choice: "built-in", uses: "built-in", library: { id: copyIdOf("nodejs"), release: "skill-library@1.0.1" } });
    expect(rows[1]).toMatchObject({ id: "typescript", choice: "library", uses: "built-in", code: "not-released" });
    const used = libraryVersionRows(skills, regOf(r), chosen("nodejs"));
    expect(used[0]).toMatchObject({ choice: "library", uses: "library" });
    expect(used[0]?.code).toBeUndefined();
  });
});

describe("libraryPayloadFailures against the baseline (#2179 review)", () => {
  const sel = (s: RegisteredSkill, reason: "mandatory" | "requested" = "requested") => ({ id: s.id, version: s.version, digest: s.digest, reason, requiredBy: [], estimatedTokens: 0 });
  const copies = (c: RegisteredSkill, builtin: string, review: boolean) => new Map([[c.id, { review, builtin }]]);

  it("names a copy that pushes a mandatory built-in out of the coding block", () => {
    const m = builtin("m", { text: "Mandatory text. ".repeat(20) });
    const c = copy("nodejs", { text: "Library text. ".repeat(50) });
    const limits = { maxTokens: 400, reviewMaxTokens: 400, reviewMaxSkillTokens: 2000 };
    const current = [sel(c), sel(m, "mandatory")];
    const baseline = [sel(m, "mandatory")];
    // alone the copy fits; its place first in the selection pushes the mandatory skill out
    expect(libraryPayloadFailures(regOf(reg(m, c)), current, copies(c, "nodejs", false), limits)).toEqual([]);
    expect(libraryPayloadFailures(regOf(reg(m, c)), current, copies(c, "nodejs", false), limits, baseline)).toEqual([{ copyId: c.id, code: "over-budget" }]);
  });

  it("names a copy that pushes a built-in reviewer block out of the reviewer block", () => {
    // the built-in review block fits the cap alone; the copy (short) fits alone and, first in order, leaves no room for it
    const r = builtin("r", { review: "Small review checks. ".repeat(40) });
    const c = copy("nodejs", { review: "Library checks." });
    const limits = { maxTokens: 15000, reviewMaxTokens: 430, reviewMaxSkillTokens: 2000 };
    const current = [sel(c), sel(r)];
    const baseline = [sel(r)];
    expect(libraryPayloadFailures(regOf(reg(r, c)), current, copies(c, "nodejs", true), limits)).toEqual([]);
    expect(libraryPayloadFailures(regOf(reg(r, c)), current, copies(c, "nodejs", true), limits, baseline)).toEqual([{ copyId: c.id, code: "over-budget" }]);
  });
});
