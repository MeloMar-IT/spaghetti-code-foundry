// Which waiting runs get a preview (#1791): previewCandidates() over a fake scheduler, with the real settings files and run branch.
// Unit tests: `nextFor` and the repository lookup are replaced (the one place a run's next step and its record are decided elsewhere).
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setRepoEnvironments } from "../src/environments/config.js";
import { setPreviewEnvironment } from "../src/environments/preview-store.js";
import type { ApiContext } from "../src/server/server.js";

const step = { who: "You", kind: "questions" };
const recs = new Map<string, { id: string; url: string; owner: string; method: string; settings?: Record<string, string> }>();
vi.mock("../src/server/next.js", () => ({ nextFor: () => () => step }));
vi.mock("../src/auth/repos.js", async (orig) => {
  const m = await orig<typeof import("../src/auth/repos.js")>();
  return { ...m, projectRecord: (p: { githubRepo?: string }) => recs.get(p.githubRepo ?? "") };
});

const { previewCandidates } = await import("../src/server/api-environments.js");

const OWNER = randomUUID();
let home: string;
let saved: string | undefined;
let runs: Record<string, Record<string, unknown>>;

const ctxOf = (): ApiContext =>
  ({
    scheduler: {
      briefs: () => Object.values(runs).map((r) => ({ runId: r.runId, status: r.status, githubRepo: "acme/app", issue: "12", source: "ui", ...(r.brief as object) })),
      get: (id: string) => runs[id],
    },
  }) as unknown as ApiContext;
const run = (over: Record<string, unknown> = {}) => ({ runId: "r1", status: "waiting", owner: OWNER, branch: "feature/12", vars: { github_repo: "acme/app", issue: "12" }, history: [], ...over });

beforeEach(async () => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "preview-cands-")));
  process.env.FACTORY_HOME = home;
  recs.set("acme/app", { id: "r1", url: "https://github.com/acme/app", owner: OWNER, method: "github-token" });
  step.who = "You";
  step.kind = "questions";
  runs = { r1: run() };
  await setRepoEnvironments({ id: "r1", all: ["r1"] }, [{ name: "preview", github_environment: "Preview", workflow: "preview.yml" }], OWNER);
  setPreviewEnvironment({ id: "r1", all: ["r1"] }, "preview", OWNER);
});
afterEach(() => {
  recs.clear();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("previewCandidates", () => {
  it("lists a waiting run on a feature branch, with its environment", () => {
    expect(previewCandidates(ctxOf())).toEqual([
      { runId: "r1", owner: OWNER, githubRepo: "acme/app", issue: 12, branch: "feature/12", name: "preview", environment: { name: "preview", github_environment: "Preview", workflow: "preview.yml" } },
    ]);
    runs.r1 = run({ status: "stopped" });
    expect(previewCandidates(ctxOf())).toHaveLength(1);
  });

  it("lists nothing without the setting", () => {
    setPreviewEnvironment({ id: "r1", all: ["r1"] }, null, OWNER);
    expect(previewCandidates(ctxOf())).toEqual([]);
  });

  it("skips a run that is running, or whose next step is not a question or approval for a person", () => {
    runs.r1 = run({ status: "running" });
    expect(previewCandidates(ctxOf())).toEqual([]);
    runs.r1 = run();
    step.who = "Foundry";
    expect(previewCandidates(ctxOf())).toEqual([]);
    step.who = "You";
    step.kind = "failed";
    expect(previewCandidates(ctxOf())).toEqual([]);
  });

  it("skips the develop and main branches, a bad branch name, a run with no owner and a record of another owner", () => {
    for (const branch of ["develop", "main", "bad branch", ""]) {
      runs.r1 = run({ branch });
      expect(previewCandidates(ctxOf()), branch).toEqual([]);
    }
    runs.r1 = run({ owner: undefined });
    expect(previewCandidates(ctxOf())).toEqual([]);
    runs.r1 = run();
    recs.set("acme/app", { ...recs.get("acme/app")!, owner: randomUUID() });
    expect(previewCandidates(ctxOf())).toEqual([]);
  });

  it("names a missing environment without an entry, so the service can say why", () => {
    setPreviewEnvironment({ id: "r1", all: ["r1"] }, "other", OWNER);
    const [c] = previewCandidates(ctxOf());
    expect(c).toMatchObject({ name: "other" });
    expect(c).not.toHaveProperty("environment");
  });

  it("looks at the next window of 200 runs on each call, so every waiting run is looked at in turn", () => {
    for (let i = 0; i < 250; i++) runs[`w${i}`] = run({ runId: `w${i}` });
    const ctx = ctxOf();
    const seen = new Set<string>();
    for (let call = 0; call < 2; call++) for (const c of previewCandidates(ctx)) seen.add(c.runId);
    // the first call sees 200 of the 251 runs, the second the rest: no waiting run is left out
    expect(seen.size).toBe(251);
  });

  it("never throws", () => {
    expect(previewCandidates({ scheduler: { briefs: () => { throw new Error("x"); } } } as unknown as ApiContext)).toEqual([]);
  });
});
