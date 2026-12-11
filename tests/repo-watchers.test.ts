import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withAuthLock } from "../src/auth/store.js";
import { WatcherSchema } from "../src/config.js";
import {
  OWNER_BLOCKED, addRepoWatcher, configIdProblem, effectiveRepoWatchers, fileWatcherProblem, listRepoWatchers, localWatcherProblem, moveRepoWatchers, previewRepoWatcher, removeOrphanWatchers, removeRepoWatcher, removeWatchersOfRepos, removeWatchersOfReposLocked, repoWatchersMtime, repoWatchersPath, updateRepoWatcher, watcherRepoProblem,
} from "../src/repos/watchers.js";
import { previewFlowVars, previewHash, watchPreviewText, watcherAuditPrefix } from "../src/repos/watcher-preview.js";
import { problemsSummary } from "../src/repos/watcher-settings.js";

let home: string;
let saved: string | undefined;
const repo = randomUUID();
const other = randomUUID();
const file = () => JSON.parse(readFileSync(repoWatchersPath(), "utf8"));
const refused = (fn: () => unknown, code: string) => expect(fn).toThrow(expect.objectContaining({ name: "RepoWatcherError", code }));

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "repo-watchers-"));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("the store", () => {
  it("adds a watcher with the defaults filled, in a file only the owner can read", () => {
    const w = addRepoWatcher(repo, { id: "w1" });
    expect(w).toMatchObject({ repoId: repo, id: "w1", enabled: true, source: "issues", label: "claude-factory", every: "5m" });
    expect(listRepoWatchers()).toEqual([w]);
    expect(file()).toMatchObject({ version: 1, watchers: [{ repoId: repo, id: "w1" }] });
    expect(statSync(repoWatchersPath()).mode & 0o777).toBe(0o600);
  });

  it("refuses bad options with a sentence", () => {
    for (const bad of [{ id: "w", source: "monitor" }, { id: "w", github_repo: "a/b" }, { id: "w", owner: "a@b.io" }, { id: "w", nope: 1 }, { id: "bad id" }, { id: "w", source: "schedule" }, { id: "w", timezone: "Mars/Base" }]) {
      refused(() => addRepoWatcher(repo, bad), "bad-watcher");
    }
    expect(() => addRepoWatcher(repo, "x")).toThrow(/object/);
  });

  it("refuses a wrong interval and names it in the problems", () => {
    let thrown: unknown;
    try {
      addRepoWatcher(repo, { id: "w", every: "5x", max_per_tick: 0 });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toMatchObject({ code: "bad-watcher", problems: [{ path: "max_per_tick" }, { path: "every" }] });
    expect((thrown as Error).message).toMatch(/\(and 1 more\)$/);
  });

  it("keeps a stored wrong interval loadable, and changeable by other options", () => {
    writeFileSync(repoWatchersPath(), JSON.stringify({ version: 1, watchers: [{ repoId: repo, id: "old", every: "5x" }] }));
    expect(listRepoWatchers()[0]!.every).toBe("5x");
    expect(updateRepoWatcher(repo, "old", { enabled: false }).watcher.enabled).toBe(false);
    refused(() => updateRepoWatcher(repo, "old", { every: "6x" }), "bad-watcher");
  });

  it("keeps ids unique on the install", () => {
    addRepoWatcher(repo, { id: "w1" });
    refused(() => addRepoWatcher(repo, { id: "w1" }), "duplicate");
    refused(() => addRepoWatcher(other, { id: "w1" }), "duplicate");
    refused(() => addRepoWatcher(other, { id: "in-config" }, { taken: ["in-config"] }), "duplicate");
  });

  it("updates: keeps the rest, removes with null, refuses a new id and a wrong repository", () => {
    addRepoWatcher(repo, { id: "w1", task: "x", every: "10m" });
    expect(updateRepoWatcher(repo, "w1", { enabled: false })).toMatchObject({ changed: ["enabled"], watcher: { enabled: false, every: "10m", task: "x" } });
    expect(updateRepoWatcher(repo, "w1", { task: null }).watcher).not.toHaveProperty("task");
    expect(updateRepoWatcher(repo, "w1", { every: "10m" }).changed).toEqual([]);
    refused(() => updateRepoWatcher(repo, "w1", { id: "w2" }), "bad-watcher");
    refused(() => updateRepoWatcher(repo, "nope", {}), "not-found");
    refused(() => updateRepoWatcher(other, "w1", {}), "not-found");
    refused(() => updateRepoWatcher(repo, "w1", { source: "schedule", task: null }), "bad-watcher");
  });

  describe("described variables", () => {
    const info = { risk_threshold: { kind: "number", min: 0, max: 100 }, run_id: { kind: "number", set_by_run: true } } as const;
    const describe_ = (seen: unknown[] = []) => (w: unknown) => (seen.push(w), info as never);

    it("refuses an add with the variable named, and accepts undescribed and set-by-run ones", () => {
      const describe = describe_();
      const bad = { id: "w1", vars: { risk_threshold: "150" } };
      refused(() => addRepoWatcher(repo, bad, { describe }), "bad-watcher");
      expect(() => addRepoWatcher(repo, bad, { describe })).toThrow("vars.risk_threshold: 150 is above max 100");
      expect(listRepoWatchers()).toEqual([]);
      addRepoWatcher(repo, { id: "w2", vars: { other: "x", run_id: "abc", risk_threshold: "100" } }, { describe });
      addRepoWatcher(repo, { id: "w3", vars: { risk_threshold: "abc" } }, { describe: () => undefined });
      addRepoWatcher(repo, { id: "w4", vars: { risk_threshold: "abc" } }); // no describe: nothing is checked
    });

    it("checks an update only when it names vars, flow or source, with the merged options", () => {
      addRepoWatcher(repo, { id: "w1", vars: { risk_threshold: "150" } });
      const seen: unknown[] = [];
      const describe = describe_(seen);
      expect(updateRepoWatcher(repo, "w1", { enabled: false }, { describe }).watcher.enabled).toBe(false);
      expect(seen).toEqual([]);
      refused(() => updateRepoWatcher(repo, "w1", { vars: { risk_threshold: "150" } }, { describe }), "bad-watcher");
      refused(() => updateRepoWatcher(repo, "w1", { flow: "other" }, { describe }), "bad-watcher");
      expect(seen[1]).toEqual({ flow: "other", source: "issues" });
      expect(updateRepoWatcher(repo, "w1", { vars: { risk_threshold: "50" } }, { describe }).watcher.vars).toEqual({ risk_threshold: "50" });
    });
  });

  it("removes one watcher, and the watchers of repositories", () => {
    addRepoWatcher(repo, { id: "a" });
    addRepoWatcher(repo, { id: "b" });
    addRepoWatcher(other, { id: "c" });
    removeRepoWatcher(repo, "a");
    refused(() => removeRepoWatcher(repo, "a"), "not-found");
    const before = statSync(repoWatchersPath()).mtimeMs;
    expect(removeWatchersOfRepos([randomUUID()])).toEqual([]);
    expect(statSync(repoWatchersPath()).mtimeMs).toBe(before);
    expect(removeWatchersOfRepos([repo]).map((w) => w.id)).toEqual(["b"]);
    expect(listRepoWatchers().map((w) => w.id)).toEqual(["c"]);
  });

  it("throws a StoreError for a broken file and for a file that cannot be written", () => {
    writeFileSync(repoWatchersPath(), "not json");
    expect(() => listRepoWatchers()).toThrow(expect.objectContaining({ kind: "not-json" }));
    writeFileSync(repoWatchersPath(), JSON.stringify({ version: 1, watchers: [{ repoId: repo, id: "w", source: "monitor" }] }));
    expect(() => listRepoWatchers()).toThrow(expect.objectContaining({ kind: "wrong-format" }));
    rmSync(repoWatchersPath());
    mkdirSync(`${repoWatchersPath()}.tmp`);
    expect(() => addRepoWatcher(repo, { id: "w" })).toThrow(expect.objectContaining({ kind: "cannot-write" }));
  });
});

describe("reference repositories (#878)", () => {
  const msg = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };
  it("refuses a bad name, an 11th entry and a folder clash with a message that names the option", () => {
    expect(msg(() => addRepoWatcher(repo, { id: "w", reference_repos: ["no-slash"] }))).toMatch(/^reference_repos/);
    expect(msg(() => addRepoWatcher(repo, { id: "w", reference_repos: ["owner/repo"] }))).toMatch(/^reference_repos: "owner\/repo" is not a GitHub repository name/);
    expect(msg(() => addRepoWatcher(repo, { id: "w", reference_repos: Array.from({ length: 11 }, (_, i) => `a/r${i}`) }))).toMatch(/^reference_repos/);
    expect(msg(() => addRepoWatcher(repo, { id: "w", reference_repos: ["Acme/Lib", "acme/lib"] }))).toMatch(/^reference_repos: "acme\/lib" is named twice/);
    expect(msg(() => addRepoWatcher(repo, { id: "w", reference_private_ok: "yes" }))).toMatch(/^reference_private_ok/);
    expect(listRepoWatchers()).toEqual([]);
  });
  it("asks the check on add, and on update only when the list is in the change", () => {
    const asked: string[][] = [];
    const check = (names: string[]) => (asked.push(names), names.includes("acme/no") ? '"acme/no" is not yours' : undefined);
    expect(msg(() => addRepoWatcher(repo, { id: "w", reference_repos: ["acme/no"] }, { references: check }))).toBe('reference_repos: "acme/no" is not yours');
    const w = addRepoWatcher(repo, { id: "w", source: "ci-failures", reference_repos: ["acme/lib"], reference_private_ok: true }, { references: check });
    expect(w).toMatchObject({ reference_repos: ["acme/lib"], reference_private_ok: true });
    addRepoWatcher(repo, { id: "plain" }, { references: check });
    expect(asked).toEqual([["acme/no"], ["acme/lib"]]);
    updateRepoWatcher(repo, "w", { every: "10m" }, { references: check });
    expect(asked).toHaveLength(2);
    expect(msg(() => updateRepoWatcher(repo, "w", { reference_repos: ["acme/no"] }, { references: check }))).toMatch(/^reference_repos: /);
    const cleared = updateRepoWatcher(repo, "w", { reference_repos: null }, { references: check });
    expect(cleared.watcher.reference_repos).toBeUndefined();
    expect(asked).toHaveLength(3);
  });
  it("is accepted in config.yaml and refused for the monitor", () => {
    expect(WatcherSchema.safeParse({ id: "w", github_repo: "acme/app", source: "schedule", task: "t", reference_repos: ["acme/lib"], reference_private_ok: false }).success).toBe(true);
    const clash = WatcherSchema.safeParse({ id: "w", github_repo: "acme/app", reference_repos: ["a/b", "A/B"] });
    expect(clash.success).toBe(false);
    for (const extra of [{ reference_repos: ["acme/lib"] }, { reference_private_ok: true }]) {
      const r = WatcherSchema.safeParse({ id: "m", source: "monitor", ...extra });
      expect(r.success).toBe(false);
      expect(r.error!.issues[0]!.message).toBe("a monitor does not use this");
    }
  });
});

describe("watcherRepoProblem", () => {
  const rec = (method: string, url = "https://github.com/acme/app") => ({ url, method, owner: "o" });
  const admin = { email: "a@b.io", role: "admin", status: "active" };
  const user = { email: "u@b.io", role: "user", status: "active" };
  it("allows none (admin owner), github-token and github-app", () => {
    expect(watcherRepoProblem(rec("none"), admin)).toBeUndefined();
    expect(watcherRepoProblem(rec("github-token"), user)).toBeUndefined();
    expect(watcherRepoProblem(rec("github-app"), user)).toBeUndefined();
  });
  it("refuses the others with a sentence", () => {
    expect(watcherRepoProblem(rec("none"), user)).toMatch(/admin/);
    expect(watcherRepoProblem(rec("ssh-deploy-key"), admin)).toMatch(/cannot call the GitHub API/);
    expect(watcherRepoProblem(rec("https-token"), admin)).toMatch(/cannot call the GitHub API/);
    expect(watcherRepoProblem(rec("github-token", "https://gitlab.com/acme/app"), admin)).toMatch(/GitHub repository/);
    expect(watcherRepoProblem(rec("github-token"), undefined)).toMatch(/owner/);
  });
});

describe("effectiveRepoWatchers", () => {
  it("makes runnable watchers with the owner and blocks the rest, each in one list", () => {
    const third = randomUUID();
    const ann = { id: randomUUID(), email: "ann@example.com", role: "user", status: "active" };
    const blocked = { id: randomUUID(), email: "bob@example.com", role: "user", status: "blocked" };
    const repos = new Map<string, { id: string; url: string; method: string; owner: string }>([
      [repo, { id: repo, url: "https://github.com/Acme/App", method: "github-token", owner: ann.id }],
      [other, { id: other, url: "https://github.com/acme/web", method: "https-token", owner: ann.id }],
      [third, { id: third, url: "https://github.com/acme/b", method: "github-token", owner: blocked.id }],
    ]);
    const users = new Map<string, typeof ann>([ann, blocked].map((u) => [u.id, u]));
    const stored = [
      addRepoWatcher(repo, { id: "ok", enabled: false }),
      addRepoWatcher(other, { id: "https" }),
      addRepoWatcher(third, { id: "blocked-owner" }),
      addRepoWatcher(randomUUID(), { id: "orphan" }),
    ];
    const r = effectiveRepoWatchers(stored, (id) => repos.get(id), (id) => users.get(id));
    expect(r.runnable).toHaveLength(1);
    expect(r.runnable[0]).toMatchObject({ id: "ok", github_repo: "acme/app", owner: "ann@example.com", ownerId: ann.id, repoId: repo, enabled: false });
    expect(r.blocked.map((b) => b.id)).toEqual(["https", "blocked-owner", "orphan"]);
    expect(r.blocked.every((b) => b.problem.length > 0)).toBe(true);
    expect(r.blocked[2]!.problem).toMatch(/not connected any more/);
  });
});

describe("watchers of a local repository", () => {
  const admin = { id: randomUUID(), email: "a@b.io", role: "admin", status: "active" };
  const user = { id: randomUUID(), email: "u@b.io", role: "user", status: "active" };
  const local = (owner: string) => ({ id: repo, url: "/srv/my-app", method: "local", owner });

  it("names what needs GitHub, one sentence each", () => {
    expect(localWatcherProblem({ source: "pr-feedback" })).toMatch(/^source: .*review comments/);
    expect(localWatcherProblem({ source: "ci-failures" })).toMatch(/^source: .*no GitHub CI/);
    expect(localWatcherProblem({ source: "schedule", release_build: true })).toMatch(/^release_build: /);
    expect(localWatcherProblem({ source: "issues", pause_while_pr_open: "factory/" })).toMatch(/^pause_while_pr_open: /);
    expect(localWatcherProblem({ source: "issues" })).toBeUndefined();
    expect(localWatcherProblem({ source: "schedule", release_build: false })).toBeUndefined();
  });

  it("refuses them on add and change, and lets an issues watcher in", () => {
    refused(() => addRepoWatcher(repo, { id: "w", source: "pr-feedback" }, { local: true }), "bad-watcher");
    expect(() => addRepoWatcher(repo, { id: "w", source: "ci-failures" }, { local: true })).toThrow(/no GitHub CI/);
    expect(listRepoWatchers()).toEqual([]);
    addRepoWatcher(repo, { id: "ok" }, { local: true });
    refused(() => updateRepoWatcher(repo, "ok", { source: "ci-failures" }, { local: true }), "bad-watcher");
    refused(() => updateRepoWatcher(repo, "ok", { pause_while_pr_open: "x/" }, { local: true }), "bad-watcher");
    expect(listRepoWatchers()[0]!.source).toBe("issues");
    // a GitHub repository is not affected
    expect(addRepoWatcher(other, { id: "gh", source: "ci-failures" }).source).toBe("ci-failures");
  });

  it("lets a local repository have a watcher when its owner is an admin", () => {
    expect(watcherRepoProblem(local(admin.id), admin)).toBeUndefined();
    expect(watcherRepoProblem(local(user.id), user)).toMatch(/needs an owner who is an admin/);
    expect(watcherRepoProblem(local(admin.id), undefined)).toMatch(/owner/);
  });

  it("makes the watcher runnable with the local name and the trigger go, and blocks what needs GitHub", () => {
    const users = new Map([admin, user].map((u) => [u.id, u]));
    const repos = new Map([[repo, local(admin.id)], [other, { ...local(user.id), id: other, url: "/srv/other" }]]);
    const stored = [
      addRepoWatcher(repo, { id: "go", label: "claude-factory" }),
      addRepoWatcher(repo, { id: "ci", source: "ci-failures" }),
      addRepoWatcher(other, { id: "user-owned" }),
    ];
    const r = effectiveRepoWatchers(stored, (id) => repos.get(id), (id) => users.get(id));
    expect(r.runnable).toHaveLength(1);
    expect(r.runnable[0]).toMatchObject({ id: "go", label: "go", owner: "a@b.io", ownerId: admin.id });
    expect(r.runnable[0]!.github_repo).toMatch(/^local:my-app-[0-9a-f]{8}$/);
    expect(r.blocked.map((b) => [b.id, b.problem])).toEqual([["ci", expect.stringMatching(/no GitHub CI/)], ["user-owned", expect.stringMatching(/needs an owner who is an admin/)]]);
  });
});

describe("duplicate ids", () => {
  it("blocks a stored watcher whose id config.yaml uses, and refuses a store file with a repeated id", () => {
    const ann = { id: randomUUID(), email: "ann@example.com", role: "user", status: "active" };
    const rec = { id: repo, url: "https://github.com/acme/app", method: "github-token", owner: ann.id };
    const w = addRepoWatcher(repo, { id: "solo" });
    expect(effectiveRepoWatchers([w], () => rec, () => ann).runnable.map((x) => x.id)).toEqual(["solo"]);
    const r = effectiveRepoWatchers([w], () => rec, () => ann, ["solo"]);
    expect(r.runnable).toEqual([]);
    expect(r.blocked[0]!.problem).toMatch(/used by another watcher in config.yaml/);
    writeFileSync(repoWatchersPath(), JSON.stringify({ version: 1, watchers: [{ repoId: repo, id: "d" }, { repoId: other, id: "d" }] }));
    expect(() => listRepoWatchers()).toThrow(expect.objectContaining({ kind: "wrong-format" }));
  });
});

describe("removeWatchersOfReposLocked", () => {
  it("throws outside the lock, removes and returns the watchers inside it, and undo puts them back", () => {
    addRepoWatcher(repo, { id: "a" });
    addRepoWatcher(repo, { id: "b" });
    addRepoWatcher(other, { id: "c" });
    expect(() => removeWatchersOfReposLocked([repo])).toThrow(/inside withAuthLock/);
    const before = listRepoWatchers();
    const r = withAuthLock(() => removeWatchersOfReposLocked([repo]));
    expect(r.gone.map((w) => w.id)).toEqual(["a", "b"]);
    expect(listRepoWatchers().map((w) => w.id)).toEqual(["c"]);
    withAuthLock(() => r.undo());
    expect(listRepoWatchers()).toEqual(before);
  });

  it("writes nothing when nothing matches, and its undo writes nothing either", () => {
    addRepoWatcher(other, { id: "c" });
    const r = withAuthLock(() => removeWatchersOfReposLocked([repo]));
    expect(r.gone).toEqual([]);
    const bytes = readFileSync(repoWatchersPath(), "utf8") + " ";
    writeFileSync(repoWatchersPath(), bytes);
    withAuthLock(() => r.undo());
    expect(readFileSync(repoWatchersPath(), "utf8")).toBe(bytes);
    expect(withAuthLock(() => removeWatchersOfReposLocked([])).gone).toEqual([]);
  });
});

describe("removeOrphanWatchers", () => {
  it("removes only the watchers whose repository is not in the list", () => {
    addRepoWatcher(repo, { id: "keep" });
    addRepoWatcher(other, { id: "orphan" });
    expect(removeOrphanWatchers(() => [repo]).map((w) => w.id)).toEqual(["orphan"]);
    expect(listRepoWatchers().map((w) => w.id)).toEqual(["keep"]);
  });

  it("writes nothing without a leftover, and does not ask for the repositories of an empty store", () => {
    let asked = 0;
    expect(removeOrphanWatchers(() => (asked++, []))).toEqual([]);
    expect(asked).toBe(0);
    addRepoWatcher(repo, { id: "keep" });
    const touched = readFileSync(repoWatchersPath(), "utf8") + "\n";
    writeFileSync(repoWatchersPath(), touched);
    expect(removeOrphanWatchers(() => [repo])).toEqual([]);
    expect(readFileSync(repoWatchersPath(), "utf8")).toBe(touched);
  });

  it("leaves the file as it is when the list throws, when the write fails and when the file is broken", () => {
    addRepoWatcher(other, { id: "orphan" });
    const bytes = readFileSync(repoWatchersPath(), "utf8");
    expect(() => removeOrphanWatchers(() => { throw new Error("no"); })).toThrow("no");
    expect(readFileSync(repoWatchersPath(), "utf8")).toBe(bytes);
    mkdirSync(repoWatchersPath() + ".tmp");
    expect(() => removeOrphanWatchers(() => [])).toThrow(expect.objectContaining({ kind: "cannot-write" }));
    expect(readFileSync(repoWatchersPath(), "utf8")).toBe(bytes);
    rmSync(repoWatchersPath() + ".tmp", { recursive: true });
    writeFileSync(repoWatchersPath(), "not json");
    expect(() => removeOrphanWatchers(() => [])).toThrow(expect.objectContaining({ name: "StoreError" }));
    expect(readFileSync(repoWatchersPath(), "utf8")).toBe("not json");
  });
});

describe("a blocked owner", () => {
  const owner = () => ({ id: randomUUID(), email: "ann@example.com", role: "user", status: "blocked" });
  const rec = (o: { id: string }, method = "github-token") => ({ id: repo, url: "https://github.com/acme/app", method, owner: o.id });

  it("pauses the watcher, whatever else is wrong with the repository", () => {
    for (const method of ["github-token", "https-token", "none"]) {
      const o = owner();
      const w = addRepoWatcher(repo, { id: `w-${method}` });
      const r = effectiveRepoWatchers([w], () => rec(o, method), () => o);
      expect(r.runnable).toEqual([]);
      expect(r.blocked[0]).toMatchObject({ paused: true, problem: OWNER_BLOCKED, owner: "ann@example.com" });
    }
  });

  it("does not hide a clash with config.yaml, a missing repository or a missing owner", () => {
    const o = owner();
    const w = addRepoWatcher(repo, { id: "w" });
    const clash = effectiveRepoWatchers([w], () => rec(o), () => o, ["w"]).blocked[0]!;
    expect(clash.problem).toMatch(/config.yaml/);
    expect(clash).not.toHaveProperty("paused");
    expect(effectiveRepoWatchers([w], () => undefined, () => o).blocked[0]).not.toHaveProperty("paused");
    expect(effectiveRepoWatchers([w], () => rec(o), () => undefined).blocked[0]).not.toHaveProperty("paused");
  });
});

describe("configIdProblem", () => {
  const ids = (...a: string[]) => a.map((id) => ({ id }));
  it("refuses new duplicates and new collisions, not old ones", () => {
    expect(configIdProblem(ids("x", "x"), ids("x"), [])).toMatch(/twice/);
    expect(configIdProblem(ids("x", "x"), ids("x", "x"), [])).toBeUndefined();
    expect(configIdProblem(ids("s"), ids(), ids("s"))).toMatch(/repository/);
    expect(configIdProblem(ids("y"), ids("x"), ids("y"))).toMatch(/repository/);
    expect(configIdProblem(ids("s"), ids("s"), ids("s"))).toBeUndefined();
  });
});

describe("repoName", () => {
  const ann = { id: randomUUID(), email: "ann@example.com", role: "user", status: "active" };
  const rec = { id: repo, url: "https://github.com/acme/app", method: "github-token", owner: ann.id };

  it("is stored when given, kept through an update, and gives the spelling of github_repo", () => {
    addRepoWatcher(repo, { id: "w" }, { repoName: "Acme/App" });
    expect(listRepoWatchers()[0]).toMatchObject({ id: "w", repoName: "Acme/App" });
    updateRepoWatcher(repo, "w", { every: "10m" });
    expect(file().watchers[0]).toMatchObject({ every: "10m", repoName: "Acme/App" });
    const r = effectiveRepoWatchers(listRepoWatchers(), () => rec, () => ann);
    expect(r.runnable[0]).toMatchObject({ id: "w", github_repo: "Acme/App" });
    expect(r.runnable[0]).not.toHaveProperty("repoName");
  });

  it("is refused in API input as an unknown option", () => {
    refused(() => addRepoWatcher(repo, { id: "w", repoName: "Acme/App" }), "bad-watcher");
    addRepoWatcher(repo, { id: "x" });
    refused(() => updateRepoWatcher(repo, "x", { repoName: "Acme/App" }), "bad-watcher");
  });

  it("is ignored when it names another repository, and never reaches a blocked row", () => {
    addRepoWatcher(repo, { id: "w" }, { repoName: "Other/Place" });
    expect(effectiveRepoWatchers(listRepoWatchers(), () => rec, () => ann).runnable[0]!.github_repo).toBe("acme/app");
    const blocked = effectiveRepoWatchers(listRepoWatchers(), () => undefined, () => ann).blocked[0]!;
    expect(blocked).not.toHaveProperty("repoName");
  });

  it("a stored name that is not a name makes the file wrong-format", () => {
    writeFileSync(repoWatchersPath(), JSON.stringify({ version: 1, watchers: [{ repoId: repo, id: "w", repoName: "no spaces/here" }] }));
    expect(() => listRepoWatchers()).toThrow(expect.objectContaining({ kind: "wrong-format" }));
  });
});

describe("fileWatcherProblem", () => {
  const w = (id: string, over: object = {}) => WatcherSchema.parse({ id, github_repo: "acme/app", ...over });
  it("refuses a new or changed watcher other than the monitor; an unchanged one and the monitor pass", () => {
    const mon = WatcherSchema.parse({ id: "mon", source: "monitor" });
    expect(fileWatcherProblem([w("a")], [])).toMatch(/Watchers page/);
    expect(fileWatcherProblem([w("a", { every: "1h" })], [w("a")])).toMatch(/watcher "a"/);
    expect(fileWatcherProblem([w("a")], [w("a")])).toBeUndefined();
    expect(fileWatcherProblem([mon], [])).toBeUndefined();
    expect(fileWatcherProblem([], [w("a")])).toBeUndefined();
  });
});

describe("the preview of a change (#1309)", () => {
  const change = (patch: unknown, opts: Parameters<typeof previewRepoWatcher>[2] = {}) => previewRepoWatcher(repo, { kind: "change", id: "w1", patch }, opts);

  it("shows before, after and the diff of a change, and writes nothing", () => {
    addRepoWatcher(repo, { id: "w1", every: "5m" });
    const mtime = repoWatchersMtime();
    const p = change({ every: "10m" });
    expect(p).toMatchObject({ action: "change", repoId: repo, id: "w1", actor: "person", ok: true, changed: ["every"], problems: [] });
    expect(p.before).toMatchObject({ every: "5m" });
    expect(p.after).toMatchObject({ every: "10m" });
    expect(p.diff).toEqual([{ path: "every", old: '"5m"', new: '"10m"' }]);
    expect(p.shown).toMatch(/^[0-9a-f]{64}$/);
    expect(repoWatchersMtime()).toBe(mtime);
  });

  it("shows an add with nothing before it", () => {
    const p = previewRepoWatcher(repo, { kind: "add", input: { id: "w1" } });
    expect(p).toMatchObject({ action: "add", id: "w1", before: null, ok: true });
    expect(p.diff).toContainEqual({ path: "id", old: "(not set)", new: '"w1"' });
    expect(listRepoWatchers()).toEqual([]);
  });

  it("shows a long value whole, and masks the task", () => {
    const long = "a".repeat(90);
    addRepoWatcher(repo, { id: "w1", source: "schedule", task: "one", vars: { k: `${long}x` } });
    const p = change({ vars: { k: `${long}y` }, task: "two" });
    expect(p.diff).toEqual([{ path: "task" }, { path: "vars.k", old: `"${long}x"`, new: `"${long}y"` }]);
  });

  it("lists every problem, and then has no shown value", () => {
    const p = previewRepoWatcher(repo, { kind: "add", input: { id: "w1", every: "5x", max_per_tick: 0 } });
    expect(p.problems.map((x) => x.path)).toEqual(["max_per_tick", "every"]);
    expect(p).toMatchObject({ ok: false, after: null, diff: [], id: "w1" });
    expect(p.shown).toBeUndefined();
    expect(() => addRepoWatcher(repo, { id: "w1", every: "5x", max_per_tick: 0 })).toThrow(problemsSummary(p.problems));
  });

  it("names a duplicate id, an unknown watcher and a change that is none", () => {
    addRepoWatcher(repo, { id: "w1" });
    const p = previewRepoWatcher(repo, { kind: "add", input: { id: "w1" } });
    expect(p.problems).toEqual([{ path: "id", message: expect.stringContaining("exists already") }]);
    refused(() => addRepoWatcher(repo, { id: "w1" }), "duplicate");
    refused(() => previewRepoWatcher(repo, { kind: "change", id: "nope", patch: {} }), "not-found");
    refused(() => change("x"), "bad-watcher");
  });

  it("a flow that cannot be loaded is a problem with no shown value; a save without one still goes through, and disabling is not asked", () => {
    const flowError = () => 'the flow "x" cannot be loaded';
    const p = previewRepoWatcher(repo, { kind: "add", input: { id: "w1", flow: "x" } }, { flowError });
    expect(p).toMatchObject({ ok: false, problems: [{ path: "flow" }] });
    expect(p.shown).toBeUndefined();
    refused(() => addRepoWatcher(repo, { id: "w1", flow: "x" }, { flowError, shown: "b".repeat(64) }), "stale");
    expect(listRepoWatchers()).toEqual([]);
    expect(addRepoWatcher(repo, { id: "w1", flow: "x" }, { flowError }).id).toBe("w1");
    expect(previewRepoWatcher(repo, { kind: "change", id: "w1", patch: { enabled: false } }, { flowError }).ok).toBe(true);
    // regression: enabling a broken watcher, or changing another option of it, is previewed with the flow problem and no hash
    for (const patch of [{ enabled: true }, { every: "10m" }]) {
      const p2 = previewRepoWatcher(repo, { kind: "change", id: "w1", patch }, { flowError });
      expect(p2, JSON.stringify(patch)).toMatchObject({ ok: false, problems: [{ path: "flow" }] });
      expect(p2.shown).toBeUndefined();
    }
  });

  it("saves with the shown value of the preview, and refuses a stale one", () => {
    addRepoWatcher(repo, { id: "w1", every: "5m" });
    const first = change({ every: "10m" });
    updateRepoWatcher(repo, "w1", { every: "7m" });
    refused(() => updateRepoWatcher(repo, "w1", { every: "10m" }, { shown: first.shown }), "stale");
    expect(listRepoWatchers()[0]!.every).toBe("7m");
    updateRepoWatcher(repo, "w1", { every: "10m" }, { shown: change({ every: "10m" }).shown });
    expect(listRepoWatchers()[0]!.every).toBe("10m");
  });

  it("refuses an add whose body is not the one shown", () => {
    const { shown } = previewRepoWatcher(repo, { kind: "add", input: { id: "w1" } });
    refused(() => addRepoWatcher(repo, { id: "w1", every: "1h" }, { shown }), "stale");
    expect(listRepoWatchers()).toEqual([]);
  });

  it("serves the setup agent and the controller, and says who asked", () => {
    for (const [id, actor] of [["a", "setup-agent"], ["b", "controller"]] as const) {
      const p = previewRepoWatcher(repo, { kind: "add", input: { id } }, { actor });
      expect(p.actor).toBe(actor);
      addRepoWatcher(repo, { id }, { actor, shown: p.shown });
    }
    expect(listRepoWatchers().map((w) => w.id)).toEqual(["a", "b"]);
  });

  it("words the audit prefix per actor", () => {
    expect([watcherAuditPrefix("w"), watcherAuditPrefix("w", "setup-agent"), watcherAuditPrefix("w", "controller")])
      .toEqual(["watcher w: ", "watcher w (setup agent): ", "watcher w (controller): "]);
  });

  it("hashes the same for another order of the keys, and not for another value", () => {
    expect(previewHash("r", "w", null, { a: 1, b: { c: 2, d: 3 } })).toBe(previewHash("r", "w", null, { b: { d: 3, c: 2 }, a: 1 }));
    expect(previewHash("r", "w", null, { a: 1 })).not.toBe(previewHash("r", "w", null, { a: 2 }));
  });

  it("a flow that is missing or malformed is a problem of the preview, not a gap", () => {
    expect(previewFlowVars(() => ({ a: "1" }))).toEqual({ vars: { a: "1" } });
    expect(previewFlowVars(() => { throw new Error("no such flow: nope"); })).toEqual({ problem: { path: "flow", message: "the flow cannot be loaded: no such flow: nope" } });
    expect(previewFlowVars(() => { throw new Error("bad yaml\nline 2"); }).problem?.message).toBe("the flow cannot be loaded: bad yaml line 2");
  });

  it("prints the settings, the variables against the flow and the problems", () => {
    const settings = { id: "cli", every: "5x", task: "two\nlines", branch: undefined, vars: { a: "1", same: "s", extra: "e" } };
    const text = watchPreviewText(settings, { a: "0", same: "s", only: "o", github_repo: "owner/repo" }, [{ path: "every", message: "bad" }]);
    expect(text.split("\n")).toEqual([
      "Preview of the watcher (nothing is saved and nothing starts):",
      "  every: 5x",
      '  task: "two\\nlines"',
      "  vars.a: 1 (the flow: 0)",
      "  vars.extra: e (not in the flow)",
      "  vars.only: o (the flow's default)",
      "  vars.same: s",
      "Problems:",
      "  every: bad",
      "",
    ]);
    expect(watchPreviewText({ every: "5m" }, undefined, [])).toContain("No problems.");
  });
});

describe("moveRepoWatchers", () => {
  it("moves only the watchers of one repository, keeps ids and options, sets the label on issues watchers", () => {
    addRepoWatcher(repo, { id: "a", label: "mine", every: "10m" }, { repoName: "Acme/App" });
    addRepoWatcher(repo, { id: "b", label: "other" });
    addRepoWatcher(other, { id: "c", label: "keep" });
    const to = randomUUID();
    const moved = moveRepoWatchers(repo, to, "build-me");
    expect(moved.map((w) => w.id)).toEqual(["a", "b"]);
    const now = listRepoWatchers();
    expect(now.map((w) => [w.id, w.repoId])).toEqual([["a", to], ["b", to], ["c", other]]);
    expect(now[0]).toMatchObject({ label: "build-me", every: "10m" });
    expect(now[0]).not.toHaveProperty("repoName");
    expect(now[1]).toMatchObject({ label: "build-me" });
    expect(now[2]).toMatchObject({ label: "keep" });
  });

  it("keeps the label when none is given, and a second call returns nothing and writes nothing", () => {
    addRepoWatcher(repo, { id: "a", label: "mine" });
    const to = randomUUID();
    expect(moveRepoWatchers(repo, to)[0]).toMatchObject({ label: "mine" });
    const bytes = readFileSync(repoWatchersPath(), "utf8");
    const mtime = repoWatchersMtime();
    expect(moveRepoWatchers(repo, to, "x")).toEqual([]);
    expect(readFileSync(repoWatchersPath(), "utf8")).toBe(bytes);
    expect(repoWatchersMtime()).toBe(mtime);
  });
});
