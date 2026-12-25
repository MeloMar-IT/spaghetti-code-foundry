// The preview setting and the stored previews (#1791): checks, the two files and their audit lines. Unit tests.
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { RepoError } from "../src/auth/repo-url.js";
import { withAuthLock } from "../src/auth/store.js";
import {
  checkPreviewEnvironment, MAX_PREVIEWS_PER_ISSUE, previewDeploysPath, previewEnvironmentOf, previewEnvironmentsPath, previewOf, previewRecordOf,
  readPreviews, replayPreviewAudits, replayPreviewEnvironmentPending, saveRecordLocked, setPreviewEnvironment, type PreviewRecord,
  verifyPreview,
} from "../src/environments/preview-store.js";

const BY = randomUUID();
const REPO = "acme/app";
const sha = (c: string) => c.repeat(40);
const list = [{ name: "preview", workflow: "preview.yml" }, { name: "bare" }];

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "preview-store-")));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const messageOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(RepoError);
    return (e as Error).message;
  }
  return "no error";
};
const auditLines = (action: string): Array<{ detail: string; result: string; target: string }> =>
  existsSync(auditPath())
    ? readFileSync(auditPath(), "utf8").split("\n").filter((l) => l.includes(`"${action}"`)).map((l) => JSON.parse(l) as { detail: string; result: string; target: string })
    : [];

const rec = (over: Partial<PreviewRecord> = {}): PreviewRecord => ({
  id: randomUUID(), issue: 12, runId: "run-1", environment: "preview", githubEnvironment: "preview-12", workflow: "preview.yml", branch: "feature/12",
  commit: sha("a"), by: BY, startedAt: "2030-01-01T00:00:00.000Z", checkedAt: "2030-01-01T00:00:00.000Z", state: "queued", ...over,
});
const save = (r: PreviewRecord, audit?: { result: "ok" | "failed" }) => withAuthLock(() => saveRecordLocked(REPO, r, audit));

describe("checkPreviewEnvironment", () => {
  it("clears with null or an empty text, and accepts a listed name that has a workflow", () => {
    expect(checkPreviewEnvironment(null, list)).toBeNull();
    expect(checkPreviewEnvironment("", list)).toBeNull();
    expect(checkPreviewEnvironment(undefined, null)).toBeNull();
    expect(checkPreviewEnvironment("preview", list)).toBe("preview");
  });

  it("refuses an unknown name, a name without a workflow, a non-string and an empty list", () => {
    expect(messageOf(() => checkPreviewEnvironment("nope", list))).toMatch(/^preview_environment: not an environment/);
    expect(messageOf(() => checkPreviewEnvironment("bare", list))).toMatch(/^preview_environment: this environment has no workflow/);
    expect(messageOf(() => checkPreviewEnvironment(7, list))).toMatch(/^preview_environment: /);
    expect(messageOf(() => checkPreviewEnvironment("preview", null))).toMatch(/^preview_environment: /);
  });
});

describe("the setting", () => {
  const ids = { id: "r1", all: ["r1"] };

  it("is written with one repo-change line; the same value again writes nothing", () => {
    expect(setPreviewEnvironment(ids, "preview", BY)).toEqual({ changed: true });
    expect(previewEnvironmentOf({ id: "r1", url: `https://github.com/${REPO}` })).toBe("preview");
    expect(auditLines("repo-change")).toHaveLength(1);
    expect(auditLines("repo-change")[0]!.detail).toContain("preview environment: preview");
    expect(JSON.parse(readFileSync(previewEnvironmentsPath(), "utf8"))).not.toHaveProperty("pending");
    expect(setPreviewEnvironment(ids, "preview", BY)).toEqual({ changed: false });
    expect(auditLines("repo-change")).toHaveLength(1);
    expect(setPreviewEnvironment(ids, null, BY)).toEqual({ changed: true });
    expect(previewEnvironmentOf({ id: "r1", url: `https://github.com/${REPO}` })).toBeUndefined();
  });

  it("finishes a cut-off change once: a pending marker with no line gets one, a second replay adds none", () => {
    const op = randomUUID();
    writeFileSync(previewEnvironmentsPath(), JSON.stringify({ version: 1, repos: { r1: "preview" }, pending: { op, by: BY, id: "r1", detail: `preview environment: preview, op ${op}` } }));
    replayPreviewEnvironmentPending();
    replayPreviewEnvironmentPending();
    expect(auditLines("repo-change")).toHaveLength(1);
    expect(JSON.parse(readFileSync(previewEnvironmentsPath(), "utf8"))).toEqual({ version: 1, repos: { r1: "preview" } });
  });

  it("reads a broken file as no setting", () => {
    writeFileSync(previewEnvironmentsPath(), "not json");
    expect(previewEnvironmentOf({ id: "r1", url: `https://github.com/${REPO}` })).toBeUndefined();
  });
});

describe("the stored previews", () => {
  it("keeps one record per commit and finds the record of a commit, not the newest", () => {
    save(rec({ commit: sha("a"), startedAt: "2030-01-01T00:00:00.000Z" }));
    save(rec({ commit: sha("b"), startedAt: "2030-01-01T00:10:00.000Z", state: "ready", url: "https://pr-12.example.invalid" }));
    const repos = readPreviews();
    expect(previewRecordOf(repos, REPO, 12, sha("a"))?.state).toBe("queued");
    expect(previewRecordOf(repos, "ACME/app", 12, sha("b"))?.state).toBe("ready");
    expect(previewRecordOf(repos, REPO, 12, sha("c"))).toBeUndefined();
    expect(previewOf(REPO, 12, { commit: sha("a") })?.commit).toBe(sha("a"));
    expect(previewOf(REPO, 12)?.commit).toBe(sha("b"));
  });

  it("keeps the newest 20 per story", () => {
    for (let i = 0; i < MAX_PREVIEWS_PER_ISSUE + 3; i++) {
      save(rec({ commit: i.toString(16).padStart(40, "0"), startedAt: new Date(Date.UTC(2030, 0, 1, 0, i)).toISOString() }));
    }
    const list = (JSON.parse(readFileSync(previewDeploysPath(), "utf8")) as { repos: Record<string, Record<string, { commits: unknown[] }>> }).repos[REPO.toLowerCase()]!["12"]!.commits;
    expect(list).toHaveLength(MAX_PREVIEWS_PER_ISSUE);
    expect(previewRecordOf(readPreviews(), REPO, 12, (0).toString(16).padStart(40, "0"))).toBeUndefined();
  });

  it("shows a url only for a ready preview, and never a url that is not https://", () => {
    const ready = rec({ state: "ready", url: "https://pr-12.example.invalid" });
    save(ready);
    // saved as ready, but not yet seen served by this process
    expect(previewOf(REPO, 12)).toMatchObject({ state: "queued" });
    expect(previewOf(REPO, 12)).not.toHaveProperty("url");
    verifyPreview(ready.id);
    expect(previewOf(REPO, 12)?.url).toBe("https://pr-12.example.invalid");
    save(rec({ commit: sha("b"), startedAt: "2030-01-02T00:00:00.000Z", state: "queued", url: "https://pr-12.example.invalid/b" }));
    expect(previewOf(REPO, 12)).not.toHaveProperty("url");
    // a record that holds a non-https link is not readable at all
    const file = JSON.parse(readFileSync(previewDeploysPath(), "utf8")) as { repos: Record<string, Record<string, { commits: Array<Record<string, unknown>> }>> };
    file.repos[REPO.toLowerCase()]!["12"]!.commits.push({ ...rec({ commit: sha("c"), startedAt: "2030-01-03T00:00:00.000Z", state: "ready" }), url: "javascript:alert(1)" });
    writeFileSync(previewDeploysPath(), JSON.stringify(file));
    expect(previewOf(REPO, 12)?.commit).toBe(sha("b"));
  });

  it("narrows by branch and by the one who started it, and shows a record with no commit", () => {
    save(rec({ by: randomUUID() }));
    expect(previewOf(REPO, 12, { by: BY })).toBeUndefined();
    expect(previewOf(REPO, 12, { branch: "feature/other" })).toBeUndefined();
    const { commit: _none, ...noCommit } = rec({ runId: "run-2", state: "failed", reason: "no token" });
    save(noCommit as PreviewRecord);
    expect(previewOf(REPO, 12, { by: BY })?.reason).toBe("no token");
  });

  it("writes one audit line per record and replays a cut-off write once", () => {
    const r = rec();
    save(r, { result: "ok" });
    expect(auditLines("preview-start")).toHaveLength(1);
    expect(auditLines("preview-start")[0]!.detail).toContain("preview started by the Foundry");
    // a crash between the record write and the audit write: the file owes the line
    const owed = rec({ commit: sha("b") });
    writeFileSync(previewDeploysPath(), JSON.stringify({
      version: 1,
      repos: { [REPO]: { "12": { commits: [owed], pendingAudit: { op: owed.id, by: BY, target: REPO, detail: `preview started by the Foundry, op ${owed.id}`, result: "ok" } } } },
    }));
    replayPreviewAudits();
    replayPreviewAudits();
    expect(auditLines("preview-start")).toHaveLength(2);
    expect(JSON.parse(readFileSync(previewDeploysPath(), "utf8")).repos[REPO]["12"]).not.toHaveProperty("pendingAudit");
    // the same record saved again with its audit does not write a second line
    save(owed, { result: "ok" });
    expect(auditLines("preview-start").filter((l) => l.detail.includes(owed.id))).toHaveLength(1);
  });

  it("reads a broken file as nothing to show", () => {
    writeFileSync(previewDeploysPath(), "not json");
    expect(previewOf(REPO, 12)).toBeUndefined();
  });
});
