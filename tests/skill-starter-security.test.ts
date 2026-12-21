import { cpSync, appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { skillSession } from "../src/engine/skill-lock.js";
import { buildSkillCatalogue, profileTechnologies } from "../src/skills/catalogue.js";
import { CATALOGUE_DETAIL } from "../src/skills/catalogue-rules.js";
import { credentialProblem } from "../src/skills/credential-scan.js";
import { loadSkillPackage } from "../src/skills/package.js";
import { renderReviewPayload, renderSkillPayload } from "../src/skills/payload.js";
import { BUILTIN_SKILLS, clearSkillRegistryCache, discoverSkills, findSkill, pinBuiltinSkills, selectSkill, SkillSelectError } from "../src/skills/registry.js";
import { buildRepoProfile } from "../src/skills/repo-profile.js";
import { skillContextTokens } from "../src/skills/resolve.js";
import { RESOLVE_DEFAULTS, UNRESOLVED_HIGH_RISK_DEFAULT } from "../src/skills/resolve-rules.js";
import { runSkillCatalogue } from "../src/skills/run-catalogue.js";
import { REVIEW_DEFAULTS } from "../src/skills/schema.js";
import { TEXT_RULES } from "../src/skills/scan-rules.js";
import { securitySignals } from "../src/skills/security-rules.js";
import { skillRisk } from "../src/skills/unresolved.js";

const ID = "security";
const tmps: string[] = [];
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "skillsec-")));
  tmps.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
  clearSkillRegistryCache();
});

const config = ConfigSchema.parse({});
const pkg = loadSkillPackage(join(BUILTIN_SKILLS, ID));
const registry = () => discoverSkills(config.skills, { env: {}, userHome: tmp() });
const pinned = () => {
  pinBuiltinSkills(registry());
  return registry();
};
const budget = (key: string): number => {
  const v = Number(pkg.metadata?.[key]);
  expect(Number.isInteger(v) && v > 0).toBe(true);
  return v;
};

function write(files: Record<string, string>): string {
  const root = tmp();
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  return root;
}
const profileOf = (files: Record<string, string>) => buildRepoProfile(write(files));
function ranked(files: Record<string, string>, opts: { task?: string; modules?: string[] } = {}) {
  const cat = buildSkillCatalogue(registry(), { profile: profileOf(files), ...opts });
  const ids = cat.entries.map((e) => e.id);
  return { entry: cat.entries.find((e) => e.id === ID), ids, at: (id: string) => ids.indexOf(id) };
}

const TS = {
  "package.json": JSON.stringify({ engines: { node: ">=20" }, devDependencies: { typescript: "5", "@types/node": "20" } }),
  "tsconfig.json": "{}",
  "src/index.ts": "export {};",
};
const POM = "<project><dependencies/></project>";
const JAVA = { "pom.xml": POM, "src/main/java/app/App.java": "package app;\nclass App {}" };
const MONO = {
  "billing/pom.xml": POM, "billing/src/A.java": "class A {}",
  "mobile/build.gradle.kts": "plugins { kotlin(\"jvm\") }", "mobile/src/Main.kt": "fun main() {}",
};

describe("security skill: schema", () => {
  it("loads with the declared manifest, active, built in and pinned", () => {
    expect([pkg.id, pkg.version, pkg.category, pkg.risk]).toEqual([ID, "1.0.0", "quality", "low"]);
    expect([...pkg.roles].sort()).toEqual(["coder", "reviewer"]);
    expect([...pkg.capabilities].sort()).toEqual(["access-control", "injection-prevention", "input-validation", "safe-deserialization", "secrets-handling", "secure-coding"]);
    expect(pkg.review).toBeDefined();
    expect(pkg.files.scripts).toEqual([]);
    expect(pkg.dependencies).toEqual([]);
    const reg = pinned();
    expect(reg.problems).toEqual([]);
    expect([findSkill(reg, ID)?.active, findSkill(reg, ID)?.trust]).toEqual([true, "builtin"]);
    expect(selectSkill(reg, ID, "1.0.0").digest).toBe(pkg.digest);
  });

  it("counts as high risk by its id (today's behaviour)", () => {
    expect(skillRisk(ID, registry(), UNRESOLVED_HIGH_RISK_DEFAULT)).toBe("high");
  });

  it("a changed file is a mismatch", () => {
    const root = tmp();
    cpSync(join(BUILTIN_SKILLS, ID), join(root, ID), { recursive: true });
    cpSync(join(BUILTIN_SKILLS, "small-changes"), join(root, "small-changes"), { recursive: true });
    pinBuiltinSkills(registry());
    appendFileSync(join(root, ID, "SKILL.md"), "\n- extra\n");
    const reg = discoverSkills(config.skills, { env: {}, userHome: tmp(), builtinRoot: root });
    expect(findSkill(reg, ID)?.pin).toBe("mismatch");
  });

  it("without a pin it is refused as unpinned", () => {
    const reg = discoverSkills(config.skills, { env: {}, userHome: tmp(), home: tmp() });
    try {
      selectSkill(reg, ID, "1.0.0");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(SkillSelectError);
      expect((e as SkillSelectError).code).toBe("unpinned");
    }
  });
});

describe("security skill: content and safety", () => {
  it("has every section", () => {
    for (const h of [
      "When this applies", "Follow the repository first", "Input validation", "Sign-in and permissions", "Secrets",
      "Injection: shell, SQL and paths", "Unsafe deserialisation", "TypeScript and Node.js", "Java", "Tests",
    ]) expect(pkg.instructions).toContain(`## ${h}`);
  });

  const SCENARIOS: [string, RegExp, RegExp][] = [
    ["authentication framework reuse", /reuse the repository's authentication framework/i, /repository's authentication framework/],
    ["session or token validated", /Validate the session or token \(signature, expiry, audience\)/, /session or token validated/],
    ["expired credentials rejected", /Reject invalid, expired or missing credentials/, /expired credentials rejected/],
    ["authorisation on the server per object", /check on the server for every request and every object[^]*Deny by default/, /on the server for each request and object, denying by default/],
    ["shell without a shell", /argument array and no `shell: true`/, /shell command/],
    ["parameterised SQL", /parameterised queries[^]*PreparedStatement/, /SQL query/],
    ["deserialisation", /ObjectInputStream/, /deserialised into objects/],
    ["secrets out of logs", /Keep secrets out of code, tests, logs/, /secret in code, tests, logs/],
    ["no Math.random for tokens", /not `Math.random`/, /secret/],
    ["separator-aware containment", /root plus the separator[^]*bare string prefix[^]*`root-evil`/, /not a bare prefix/],
    ["separator in Node.js", /`path\.sep`/, /separator-aware/],
    ["symlinks and real paths", /real paths[^]*symlink/, /symlinks \(real paths\)/],
    ["realpath in Node.js and Java", /`fs\.realpath`[^]*`toRealPath\(\)`/, /real paths/],
    ["normalize does not resolve symlinks", /`normalize\(\)` does not resolve symlinks/, /symlinks/],
    ["check then use race", /race between check and use/, /check-then-use race/],
    ["write checked before truncation", /before the file is created or truncated[^]*never open with truncation or creation before the check/i, /before it is created or truncated/],
    ["refused-case tests", /Test each refused case/, /test cover a refused case/],
  ];
  it.each(SCENARIOS)("covers: %s", (_n, rule, check) => {
    expect(pkg.instructions).toMatch(rule);
    expect(pkg.review).toMatch(check);
  });

  it("coder and reviewer get their own text", () => {
    const coder = renderSkillPayload(
      [{ id: ID, version: pkg.version, digest: pkg.digest, selection: "requested", requiredBy: [], description: pkg.description, instructions: pkg.instructions }],
      { maxTokens: RESOLVE_DEFAULTS.maxTokens },
    );
    const reviewer = renderReviewPayload(
      [{ id: ID, version: pkg.version, digest: pkg.digest, description: pkg.description, review: pkg.review! }],
      { maxTokens: REVIEW_DEFAULTS.maxTokens, maxSkillTokens: REVIEW_DEFAULTS.maxSkillTokens },
    );
    expect(coder.text).toContain("## Java");
    expect(coder.text).not.toContain("# Security review checks");
    expect(reviewer.text).toContain("# Security review checks");
    expect(reviewer.text).not.toContain("## Java");
  });

  it.each(["SKILL.md", "REVIEW.md", "skill.yaml"])("%s passes the credential scan and the scan text rules", (file) => {
    const text = readFileSync(join(BUILTIN_SKILLS, ID, file), "utf8");
    expect(credentialProblem(text)).toBeUndefined();
    for (const rule of TEXT_RULES.filter((r) => r.scope === "any")) {
      expect(new RegExp(rule.re.source, rule.re.flags.replace("g", "")).test(text), rule.id).toBe(false);
    }
  });
});

describe("security skill: budgets", () => {
  it("planner, coder and reviewer sections fit", () => {
    expect(pkg.description.length).toBeLessThanOrEqual(budget("budget-planner-chars"));
    expect(budget("budget-planner-chars")).toBeLessThanOrEqual(CATALOGUE_DETAIL.full.descriptionChars);
    const b = budget("budget-coder-tokens");
    expect(skillContextTokens(pkg)).toBeLessThanOrEqual(b);
    expect(b).toBeLessThanOrEqual(RESOLVE_DEFAULTS.maxSkillTokens);
    const p = renderSkillPayload(
      [{ id: ID, version: pkg.version, digest: pkg.digest, selection: "requested", requiredBy: [], description: pkg.description, instructions: pkg.instructions }],
      { maxTokens: b + 300 },
    );
    expect(p.loaded).toEqual(["security@1.0.0"]);
    expect(p.estimatedTokens).toBeLessThanOrEqual(b + 300);
    const rb = budget("budget-reviewer-tokens");
    expect(rb).toBeLessThan(REVIEW_DEFAULTS.maxSkillTokens);
    const r = renderReviewPayload(
      [{ id: ID, version: pkg.version, digest: pkg.digest, description: pkg.description, review: pkg.review! }],
      { maxTokens: REVIEW_DEFAULTS.maxTokens, maxSkillTokens: rb },
    );
    expect(r.loaded).toEqual(["security@1.0.0"]);
    expect(r.omitted).toEqual([]);
  });
});

describe("securitySignals", () => {
  it("is empty without a language or a score", () => {
    expect(securitySignals([])).toEqual([]);
    expect(securitySignals([{ name: "kafka", score: 80 }])).toEqual([]);
    expect(securitySignals([{ name: "java", score: 1 }])).toEqual([]);
  });

  it("caps the score and names the best language", () => {
    expect(securitySignals([{ name: "typescript", score: 80 }, { name: "nodejs", score: 70 }])).toEqual([
      { name: "secure-coding", score: 30, confidence: "medium", count: 2, path: "typescript" },
    ]);
    const low = securitySignals([{ name: "java", score: 15 }]);
    expect([low[0]?.score, low[0]?.confidence]).toEqual([7, "low"]);
  });

  it("counts a duplicate name once", () => {
    expect(securitySignals([{ name: "java", score: 20 }, { name: "java", score: 40 }])[0]).toMatchObject({ score: 20, count: 1 });
  });
});

describe("security skill: catalogue", () => {
  it("is offered for a TypeScript repository, below the language skill", () => {
    const r = ranked(TS);
    expect(r.entry?.evidence[0]).toMatch(/^secure-coding: (high|medium|low) confidence/);
    expect(r.at(ID)).toBeGreaterThan(r.at("typescript"));
  });

  it("is offered for a Maven Java repository, below java", () => {
    const r = ranked(JAVA);
    expect(r.entry?.evidence[0]).toMatch(/^secure-coding: (high|medium|low) confidence/);
    expect(r.ids[0]).toBe("java");
    expect(r.at(ID)).toBeGreaterThan(r.at("java"));
  });

  it("ranks below the strong language in a mixed repository", () => {
    const r = ranked({ ...TS, "src/main/java/Legacy.java": "class Legacy {}" });
    expect(r.entry?.evidence.length).toBeGreaterThan(0);
    expect(r.at(ID)).toBeGreaterThan(r.at("typescript"));
  });

  it("a task that names security adds the named bonus on top of the signal", () => {
    const plain = ranked({ "src/Hello.java": "class Hello {}" });
    const named = ranked({ "src/Hello.java": "class Hello {}" }, { task: "Review the security of the upload" });
    expect(named.entry?.evidence).toContain("named in the task: security");
    expect(named.entry?.evidence[0]).toMatch(/^secure-coding:/);
    expect(plain.entry?.evidence.some((l) => l.startsWith("named in the task"))).toBe(false);
    expect(named.at(ID)).toBeLessThanOrEqual(plain.at(ID));
  });

  it.each([
    ["python and docs", { "README.md": "# Docs", "app.py": "print(1)" }, {}],
    ["a Kotlin-only module", MONO, { modules: ["mobile"] }],
  ])("gives no evidence for %s", (_n, files, opts) => {
    expect(ranked(files, opts).entry?.evidence).toEqual([]);
  });

  it("a Java module of a monorepo gives evidence", () => {
    expect(ranked(MONO, { modules: ["billing"] }).entry?.evidence.length).toBe(1);
  });

  it("the task text does not leak into the entry", () => {
    const marker = "PLACEHOLDER-MARKER-XYZ";
    const r = ranked(TS, { task: `Check ${marker} handling` });
    expect(JSON.stringify(r.entry)).not.toContain(marker);
  });

  it("is never a technology of the repository", () => {
    const names = profileTechnologies(profileOf(TS)).map((t) => t.name);
    expect(names).not.toContain("secure-coding");
    expect(names).not.toContain("security");
  });
});

describe("security skill: offered, requested and loaded", () => {
  it.each([
    ["TypeScript", TS, "Add an endpoint that lists the items"],
    ["Java", JAVA, "Add a method to the service"],
  ])("is offered to the planner for a %s repository", (_n, files, task) => {
    pinned();
    const cat = runSkillCatalogue({ workdir: write(files), config, task }, { discover: () => registry() });
    expect(cat.text).toContain(`"id":"${ID}"`);
  });

  const FLOW = {
    name: "t",
    steps: [
      { id: "plan", type: "claude", prompt: "p" },
      { id: "risk_gate", type: "shell", run: '"$FACTORY_TOOLS/skill-request" check' },
      { id: "implement", type: "claude", prompt: "x" },
    ],
  };
  const record = (id: string, type: string, output: string) => ({ id, type, ok: true, output, durationMs: 1 });
  function engine(task: string, gateOutput: string, cfg = config) {
    const workdir = tmp();
    const runDir = join(tmp(), "run");
    mkdirSync(runDir);
    writeFileSync(join(workdir, "a.txt"), "a");
    return {
      summary: { runId: "r1", runDir, workdir, task, flowDef: FLOW, history: [record("plan", "claude", gateOutput), record("risk_gate", "shell", gateOutput)], vars: {} },
      config: cfg,
      log: () => {},
      save: () => {},
    } as unknown as Parameters<typeof skillSession>[0];
  }
  const deps = () => ({ discover: () => pinned() });
  type Session = { payload?: { text: string; loaded: string[] } };
  const req = (id: string) => `SKILL_REQUEST: {"version":1,"skills":[{"id":"${id}","reason":"r","evidence":["path:a.txt"]}]}`;

  it("a request loads it for the coder and the reviewer", () => {
    const e = engine("Add a field to the form", req(ID));
    const coder = skillSession(e, deps()) as Session;
    expect(coder.payload?.loaded).toContain("security@1.0.0");
    expect(coder.payload?.text).toContain("## Injection: shell, SQL and paths");
    const reviewer = skillSession(e, deps(), "reviewer") as Session;
    expect(reviewer.payload?.loaded).toContain("security@1.0.0");
    expect(reviewer.payload?.text).toContain("Security review checks");
  });

  it.each([
    ["an empty request", 'SKILL_REQUEST: {"version":1,"skills":[]}'],
    ["no request line", "The plan."],
    ["a request for nodejs only", req("nodejs")],
  ])("is not loaded with %s", (_n, gate) => {
    const coder = skillSession(engine("Add a field to the form", gate), deps()) as Session;
    const loaded = coder.payload?.loaded ?? [];
    expect(loaded.some((k) => k.startsWith("security@"))).toBe(false);
    if (gate.includes("nodejs")) expect(loaded).toEqual(["nodejs@1.2.0"]);
  });

  it("an administrator's exclude keeps it out", () => {
    const cfg = ConfigSchema.parse({ skills: { selection: { exclude: [ID] } } });
    const r = skillSession(engine("Add a field to the form", req(ID), cfg), deps()) as Session & { refused?: string };
    expect((r.payload?.loaded ?? []).some((k) => k.startsWith("security@"))).toBe(false);
  });
});
