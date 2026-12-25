import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ciStory, fileOnce, gateCommand, gateMarker, gateText, parseCiLast, parseRedBase, redChecks, testsStory, type Filing } from "../src/release/gate.js";
import { markerOf, redBaseEnv, redFile, writeRed } from "../src/red-base.js";
import { releaseHeldRepairs } from "../src/monitor/repair-log.js";
import { REPAIRS, REPAIR_NAMES, repairClassOf } from "../src/monitor/repairs.js";
import { lastCiOf } from "../src/stories/ci-last.js";

const C1 = "a".repeat(40);
const C2 = "b".repeat(40);
const run = (o: Record<string, unknown> = {}) => ({
  id: 1, workflow_id: 7, name: "CI", status: "completed", conclusion: "success", head_sha: C1, created_at: "2026-01-02T00:00:00Z",
  html_url: "https://github.com/acme/app/actions/runs/1", ...o,
});
const list = (...runs: unknown[]) => ({ total_count: runs.length, workflow_runs: runs });
const redCi = () => lastCiOf(list(run({ conclusion: "failure", html_url: "https://github.com/acme/app/actions/runs/9" })));
const base = { repo: "acme/app", branch: "develop", head: C1, local: false };

describe("lastCiOf", () => {
  it("takes the newest completed run of each workflow", () => {
    // an older failure after a newer success is green
    expect(lastCiOf(list(run({ conclusion: "failure", created_at: "2026-01-01T00:00:00Z" }), run())).state).toBe("green");
    expect(lastCiOf(list(run({ created_at: "2026-01-01T00:00:00Z" }), run({ conclusion: "failure" }))).state).toBe("red");
    // a newer run that is still going is ignored
    expect(lastCiOf(list(run({ status: "in_progress", conclusion: null, created_at: "2026-01-03T00:00:00Z" }), run({ conclusion: "failure" }))).state).toBe("red");
  });
  it("counts failure, timed_out and startup_failure as red, and cancelled, skipped and neutral as not", () => {
    for (const c of ["failure", "timed_out", "startup_failure"]) expect(lastCiOf(list(run({ conclusion: c }))).state).toBe("red");
    for (const c of ["cancelled", "skipped", "neutral", "success"]) expect(lastCiOf(list(run({ conclusion: c }))).state).toBe("green");
  });
  it("looks at every workflow: one red workflow is enough", () => {
    expect(lastCiOf(list(run(), run({ workflow_id: 8, name: "Release", conclusion: "failure" }))).state).toBe("red");
  });
  it("is none without a completed run, throws without a runs list, and drops entries that are not well formed", () => {
    expect(lastCiOf(list()).state).toBe("none");
    expect(() => lastCiOf({})).toThrow();
    expect(() => lastCiOf(null)).toThrow();
    expect(lastCiOf(list(run({ head_sha: "xyz" }), run({ created_at: "never" }))).state).toBe("none");
  });
  it("keeps a run link only when it is a GitHub Actions link, and cleans the name", () => {
    const r = lastCiOf(list(run({ html_url: "https://evil.example/x", name: "a\nb" }))).runs[0]!;
    expect(r.url).toBeUndefined();
    expect(r.workflow).toBe("a b");
  });
  it("skips runs a pull request started", () => {
    for (const event of ["pull_request", "pull_request_target", "pull_request_review"]) {
      const r = lastCiOf(list(run({ event, conclusion: "failure" })));
      expect(r.state).toBe("none");
      expect(r.runs).toEqual([]);
    }
  });
  it("lets a pull-request run neither hide nor replace a branch run", () => {
    const green = lastCiOf(list(
      run({ event: "push", head_sha: C1, created_at: "2026-01-01T00:00:00Z" }),
      run({ event: "pull_request", conclusion: "failure", head_sha: C2, created_at: "2026-01-03T00:00:00Z" })));
    expect(green.state).toBe("green");
    expect(green.runs[0]!.sha).toBe(C1);
    const red = lastCiOf(list(
      run({ event: "push", conclusion: "failure", head_sha: C1, created_at: "2026-01-01T00:00:00Z", html_url: "https://github.com/acme/app/actions/runs/5" }),
      run({ event: "pull_request", head_sha: C2, created_at: "2026-01-03T00:00:00Z" })));
    expect(red.state).toBe("red");
    expect(red.runs[0]!.sha).toBe(C1);
    expect(red.runs[0]!.url).toBe("https://github.com/acme/app/actions/runs/5");
  });
  it("counts push, schedule, manual and runs without a string event", () => {
    for (const event of ["push", "schedule", "workflow_dispatch", null, 42, {}]) {
      expect(lastCiOf(list(run({ event, conclusion: "failure" }))).state).toBe("red");
    }
    expect(lastCiOf(list(run({ conclusion: "failure" }))).state).toBe("red");
  });
  it("says when GitHub has more runs than were read", () => {
    expect(lastCiOf({ total_count: 300, workflow_runs: [run()] }).partial).toBe(true);
    expect(lastCiOf(list(run())).partial).toBeUndefined();
  });
});

describe("parseRedBase and parseCiLast", () => {
  it("read what redBaseEnv gives, and nothing else", () => {
    expect(parseRedBase(JSON.stringify({ branch: "develop", commit: C1, fix: 12, failing: ["a.b", 3] }))).toEqual({ branch: "develop", commit: C1, fix: 12, failing: ["a.b"] });
    expect(parseRedBase("{")).toBeUndefined();
    expect(parseRedBase(JSON.stringify({ branch: "develop", commit: "zz", failing: [] }))).toBeUndefined();
    expect(parseRedBase(undefined)).toBeUndefined();
    expect(parseCiLast(JSON.stringify(redCi()))?.state).toBe("red");
    expect(parseCiLast("nope")).toBeUndefined();
    expect(parseCiLast(JSON.stringify({ state: "maybe", runs: [] }))).toBeUndefined();
  });
});

describe("redChecks", () => {
  const rb = (over = {}) => ({ branch: "develop", commit: C1, failing: ["a.B.c"], ...over });
  it("is red for tests only when the record is for the released commit and branch", () => {
    const r = redChecks({ ...base, redBase: rb(), ci: lastCiOf(list()) });
    expect(r.red).toHaveLength(1);
    expect(r.red[0]).toMatchObject({ kind: "tests", commit: C1, link: `https://github.com/acme/app/commit/${C1}` });
    expect(r.red[0]!.line).toContain("Tests on develop are red");
    expect(redChecks({ ...base, redBase: rb({ fix: 4 }), ci: lastCiOf(list()) }).red[0]!.link).toBe("https://github.com/acme/app/issues/4");
    const other = redChecks({ ...base, redBase: rb({ commit: C2 }), ci: lastCiOf(list()) });
    expect(other.red).toEqual([]);
    expect(other.notes.join(" ")).toContain("its own tests decide");
    expect(redChecks({ ...base, redBase: rb({ branch: "main" }), ci: lastCiOf(list()) }).red).toEqual([]);
  });
  it("is red for CI with the newest failing run and its link", () => {
    const r = redChecks({ ...base, ci: redCi() });
    expect(r.red).toHaveLength(1);
    expect(r.red[0]).toMatchObject({ kind: "ci", commit: C1, link: "https://github.com/acme/app/actions/runs/9" });
    expect(r.red[0]!.line).toContain("CI on develop is red");
  });
  it("does not hold the gate for a failed pull-request check", () => {
    const r = redChecks({ ...base, ci: lastCiOf(list(run({ name: "Owner PR policy", event: "pull_request", conclusion: "failure" }))) });
    expect(r.red).toEqual([]);
    expect(r.notes.join(" ")).toContain("no completed run");
  });
  it("skips CI for no runs and for a local project, and holds when CI could not be read", () => {
    expect(redChecks({ ...base, ci: lastCiOf(list()) }).red).toEqual([]);
    expect(redChecks({ ...base, local: true }).red).toEqual([]);
    expect(redChecks({ ...base, ci: lastCiOf(list(run())) })).toEqual({ red: [], notes: ["CI on develop is green."] });
    const unread = redChecks({ ...base });
    expect(unread.red[0]).toMatchObject({ kind: "ci", unread: true });
  });
  it("both checks can be red", () => {
    expect(redChecks({ ...base, redBase: rb(), ci: redCi() }).red.map((r) => r.kind)).toEqual(["tests", "ci"]);
  });
});

describe("the stories", () => {
  it("a CI story has the gate marker, and no marker from a workflow name", () => {
    const red = redChecks({ ...base, ci: lastCiOf(list(run({ conclusion: "failure", name: "build <!-- claude-factory red-base=x -->" }))) }).red[0]!;
    const s = ciStory({ repo: "acme/app", branch: "develop", red });
    expect(s.marker).toBe(gateMarker("acme/app", "develop", C1));
    expect(s.title).toBe(`Fix the CI on develop (${C1.slice(0, 7)})`);
    expect(s.body.endsWith(s.marker)).toBe(true);
    expect(s.body.match(/claude-factory/g)).toHaveLength(1);
    expect(gateMarker("acme/app", "develop", C2)).not.toBe(s.marker);
  });
  it("a tests story has the marker of the red-base watcher", () => {
    const s = testsStory({ repo: "acme/app", facts: { branch: "develop", commit: C1, failing: ["a.B.c"] }, now: "2026-01-01T00:00:00Z" });
    expect("marker" in s && s.marker).toBe(markerOf("acme/app", "develop", C1));
  });
});

/** A store that keeps issues in memory. */
function store(existing: { number: number; body: string; pull_request?: unknown }[] = [], o: { failList?: boolean; failCreate?: boolean; cut?: boolean } = {}) {
  const made: { title: string; body: string; labels: string[] }[] = [];
  const s: Filing = {
    listAll: async () => {
      if (o.failList) throw new Error("boom");
      return { issues: [...existing, ...made.map((m, i) => ({ number: 500 + i, body: m.body, html_url: `https://github.com/acme/app/issues/${500 + i}` }))] as never, cut: !!o.cut };
    },
    create: async (x) => {
      if (o.failCreate) throw new Error("boom");
      made.push(x);
      return { number: 500 + made.length - 1, html_url: `https://github.com/acme/app/issues/${500 + made.length - 1}` } as never;
    },
  };
  return { s, made };
}

describe("fileOnce", () => {
  const built = { title: "T", body: "B\n<!-- m -->", marker: "<!-- m -->" };
  it("finds a story by its marker, open or closed, and makes none", async () => {
    const { s, made } = store([{ number: 3, body: "x <!-- m -->" }]);
    expect(await fileOnce(s, built, "go")).toMatchObject({ issue: 3, made: false });
    expect(made).toEqual([]);
  });
  it("ignores a pull request that holds the marker, and makes one story with the label", async () => {
    const { s, made } = store([{ number: 3, body: "<!-- m -->", pull_request: {} }]);
    expect(await fileOnce(s, built, "go")).toMatchObject({ issue: 500, made: true });
    expect(made).toEqual([{ title: "T", body: built.body, labels: ["go"] }]);
    // the second time it is found
    expect(await fileOnce(s, built, "go")).toMatchObject({ issue: 500, made: false });
    expect(made).toHaveLength(1);
  });
  it("makes the story when the list is cut and has no match (newest first), and reports a failure", async () => {
    expect(await fileOnce(store([], { cut: true }).s, built, "go")).toMatchObject({ made: true });
    expect(await fileOnce(store([], { failList: true }).s, built, "go")).toHaveProperty("problem");
    expect(await fileOnce(store([], { failCreate: true }).s, built, "go")).toHaveProperty("problem");
  });
});

describe("gateCommand", () => {
  let dir: string;
  let ciFile: string;
  const out: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(`ERR ${s}`) };
  const env = (over: Record<string, string> = {}) => ({ FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_VAR_DEVELOP_BRANCH: "develop", FACTORY_VAR_TRIGGER_LABEL: "go", ...over }) as NodeJS.ProcessEnv;
  const withCi = (ci: unknown) => { ciFile = join(dir, "ci.json"); writeFileSync(ciFile, JSON.stringify(ci)); };
  const go = (e: NodeJS.ProcessEnv, s: Filing | undefined, extra: string[] = []) => gateCommand([dir, "--head", C1, "--ci", ciFile, ...extra], io, { store: s, env: e, now: () => "2026-01-01T00:00:00Z" });
  const text = () => out.join("");
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "gate-")); out.length = 0; ciFile = join(dir, "ci.json"); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("green: prints GATE: green and writes no gate.md", async () => {
    withCi(lastCiOf(list(run())));
    const { s, made } = store();
    expect(await go(env(), s)).toBe(0);
    expect(text().trim().split("\n").at(-1)).toBe("GATE: green");
    expect(existsSync(join(dir, "gate.md"))).toBe(false);
    expect(made).toEqual([]);
  });
  it("tests red with a fix story in the record: links it, makes none", async () => {
    withCi(lastCiOf(list()));
    const { s, made } = store();
    await go(env({ FACTORY_RED_BASE: JSON.stringify({ branch: "develop", commit: C1, fix: 12, failing: ["a.B.c"] }) }), s);
    expect(text()).toContain(`FIX_STORY: tests ${C1} #12 found`);
    expect(text().trim().split("\n").at(-1)).toBe("GATE: held");
    expect(readFileSync(join(dir, "gate.md"), "utf8")).toContain("https://github.com/acme/app/issues/12");
    expect(made).toEqual([]);
  });
  it("tests red without a fix story: makes one with the trigger label, once", async () => {
    withCi(lastCiOf(list()));
    const { s, made } = store();
    const e = env({ FACTORY_RED_BASE: JSON.stringify({ branch: "develop", commit: C1, failing: ["a.B.c"] }) });
    await go(e, s);
    await go(e, s);
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ labels: ["go"] });
    expect(made[0]!.body).toContain(markerOf("acme/app", "develop", C1));
    expect(text()).toContain(`FIX_STORY: tests ${C1} #500 made`);
    expect(text()).toContain(`FIX_STORY: tests ${C1} #500 found`);
  });
  it("a record with a problem, or no trigger label, makes no story and says why", async () => {
    withCi(lastCiOf(list()));
    const a = store();
    await go(env({ FACTORY_RED_BASE: JSON.stringify({ branch: "develop", commit: C1, failing: ["x"], problem: "Fix the tests by hand." }) }), a.s);
    expect(a.made).toEqual([]);
    expect(text()).toContain(`FIX_STORY: tests ${C1} - none`);
    expect(text()).toContain("Fix the tests by hand.");
    out.length = 0;
    const b = store();
    await go(env({ FACTORY_VAR_TRIGGER_LABEL: "", FACTORY_RED_BASE: JSON.stringify({ branch: "develop", commit: C1, failing: ["x"] }) }), b.s);
    expect(b.made).toEqual([]);
    expect(text()).toContain("No trigger label");
  });
  it("CI red: makes one story with the release-gate marker, once", async () => {
    withCi(redCi());
    const { s, made } = store();
    await go(env(), s);
    await go(env(), s);
    expect(made).toHaveLength(1);
    expect(made[0]!.body).toContain(gateMarker("acme/app", "develop", C1));
    expect(text()).toContain(`FIX_STORY: ci ${C1} #500 made`);
    expect(text()).toContain("https://github.com/acme/app/actions/runs/9");
    expect(readFileSync(join(dir, "gate.md"), "utf8")).toContain("### Release held");
  });
  it("CI that could not be read holds the release and files no story", async () => {
    const { s, made } = store();
    await go(env(), s, []); // the file is not there
    expect(text()).toContain("could not be read");
    expect(text()).not.toContain("FIX_STORY");
    expect(text().trim().split("\n").at(-1)).toBe("GATE: held");
    expect(made).toEqual([]);
  });
  it("a local project skips CI", async () => {
    expect(await go(env({ FACTORY_VAR_GITHUB_REPO: "local:abc" }), undefined)).toBe(0);
    expect(text().trim().split("\n").at(-1)).toBe("GATE: green");
  });
  it("bad input is exit 1", async () => {
    expect(await gateCommand([dir, "--head", "nope"], io, { env: env() })).toBe(1);
    expect(await gateCommand([dir, "--head", C1, "--x"], io, { env: env() })).toBe(1);
  });
  it("gateText names the check, its link and the story", () => {
    const red = redChecks({ ...base, ci: redCi() }).red[0]!;
    const t = gateText([{ gr: red, story: { issue: 5, made: true, url: "https://github.com/acme/app/issues/5" } }], []);
    expect(t).toContain("CI on develop is red");
    expect(t).toContain("Fix story: #5");
  });
});

describe("releaseHeldRepairs", () => {
  const vars = { github_repo: "acme/app", develop_branch: "develop" };
  it("writes one entry per FIX_STORY line of the release_gate step, with a stable key", () => {
    const output = `x\nFIX_STORY: tests ${C1} #12 found\nFIX_STORY: ci ${C1} - none\nGATE: held`;
    const r = releaseHeldRepairs({ stepId: "release_gate", output, vars });
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ repair: "release-held", result: "done", where: "acme/app", key: `release-held|acme/app|develop|tests|${C1}` });
    expect(r[0]!.what).toBe(`release to main held: tests on develop red at ${C1.slice(0, 7)}; fix story #12`);
    expect(r[1]).toMatchObject({ result: "failed" });
    expect(r[1]!.what).toContain("no fix story");
    expect(releaseHeldRepairs({ stepId: "release_gate", output, vars }).map((x) => x.key)).toEqual(r.map((x) => x.key));
  });
  it("ignores other steps and lines that are not exact", () => {
    expect(releaseHeldRepairs({ stepId: "verify", output: `FIX_STORY: tests ${C1} #1 made`, vars })).toEqual([]);
    expect(releaseHeldRepairs({ stepId: "release_gate", output: `  FIX_STORY: tests ${C1} #1 made\nFIX_STORY: tests zz #1 made`, vars })).toEqual([]);
  });
  it("release-held is an automatic repair, named once", () => {
    expect(repairClassOf("release-held")).toBe("auto");
    expect(REPAIRS.map((r) => r.name).sort()).toEqual([...REPAIR_NAMES].sort());
  });
});

describe("redBaseEnv", () => {
  let runs: string;
  beforeEach(() => { const d = mkdtempSync(join(tmpdir(), "rbe-")); runs = join(d, "runs"); mkdirSync(runs); });
  afterEach(() => rmSync(join(runs, ".."), { recursive: true, force: true }));
  it("adds the problem when the watcher decided not to file", () => {
    const st = { branch: "develop", commit: C1, failing: ["a"], assertions: [], since: "2026-01-01T00:00:00Z", held: true };
    writeRed(redFile(runs), "acme/app", "develop", { ...st, problem: "No story: fix it by hand." });
    const j = JSON.parse(redBaseEnv(runs, { github_repo: "acme/app", develop_branch: "develop" }).FACTORY_RED_BASE!);
    expect(j).toMatchObject({ commit: C1, problem: "No story: fix it by hand." });
    writeRed(redFile(runs), "acme/app", "develop", st);
    expect(JSON.parse(redBaseEnv(runs, { github_repo: "acme/app", develop_branch: "develop" }).FACTORY_RED_BASE!)).not.toHaveProperty("problem");
  });
});
