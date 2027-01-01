import { readdirSync, readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let admin: any;
let watchersMod: any;
let form: any;
beforeAll(async () => {
  restore = installFakeDom();
  admin = await import("../ui/admin.js" as string);
  watchersMod = await import("../ui/watchers.js" as string);
  form = await import("../ui/watcher-form.js" as string);
});
afterAll(() => restore());

type Answer = { status: number; error: string };
let repos: any[];
let watchers: any[];
let sent: { method: string; url: string; body: any }[];
let answers: Answer[];
let previews: { url: string; body: any; signal?: AbortSignal }[];
let headers: Record<string, string>[];
let autoConfirm: boolean;
/** Set: what a preview answers (it may wait), and nothing is confirmed by itself. */
let previewReply: ((signal: AbortSignal) => unknown) | undefined;
/** Set: what a save (not a preview) answers, e.g. nothing until its time limit passes. */
let saveReply: ((signal: AbortSignal) => unknown) | undefined;
const PREVIEW = { ok: true, action: "change", after: {}, diff: [{ path: "every", old: '"5m"', new: '"10m"' }], changed: ["every"], problems: [], shown: "a".repeat(64) };
let hold: { release?: () => void; promise?: Promise<void> } | undefined;
/** What GET /api/flows/<name> answers; a function may wait. A flow not listed answers `[]` (no descriptions). */
let flowReplies: Record<string, unknown>;
const realFetch = globalThis.fetch;

const ann = { name: "Ann", email: "ann@example.com", role: "user", status: "active" };
const repo = (over: object = {}) => ({ id: "r1", url: "https://github.com/o/a", method: "github-token", settings: {}, account: ann, ...over });
const stored = (over: object = {}) => ({
  id: "w", repoId: "r1", source: "issues", enabled: true, github_repo: "o/a", flow: "issue-gitflow", label: "go", every: "5m", max_per_tick: 1,
  state: { name: "running" }, status: { id: "w", lastActions: [] }, ...over,
});

beforeEach(() => {
  repos = [repo()];
  watchers = [];
  sent = [];
  answers = [];
  hold = undefined;
  flowReplies = {};
  (globalThis as any).location = { hash: "" };
  (document as any).getElementById("modal-root").replaceChildren();
  (document as any).listeners.keydown = [];
  (document as any).getElementById("toast").textContent = "";
  const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: "x", json: async () => body });
  previews = [];
  headers = [];
  autoConfirm = true;
  previewReply = undefined;
  saveReply = undefined;
  (globalThis as any).fetch = async (url: string, init: { method: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal }) => {
    if (init.method === "GET") {
      if (url === "/api/watchers") return reply(watchers);
      if (url === "/api/admin/repos") return reply(repos);
      const flowName = /^\/api\/flows\/([\w-]+)$/.exec(url)?.[1];
      if (flowName && flowName in flowReplies) {
        const r = flowReplies[flowName];
        return typeof r === "function" ? reply(await r()) : reply(r);
      }
      return reply([]);
    }
    if (url.endsWith("/preview")) {
      previews.push({ url, body: JSON.parse(init.body!), signal: init.signal });
      if (previewReply) return reply(await previewReply(init.signal!));
      // confirm at once, so a test of what is saved presses "Save watcher" only
      if (autoConfirm) setTimeout(() => button(root(), "Confirm and save")?.click(), 0);
      return reply(PREVIEW);
    }
    sent.push({ method: init.method, url, body: init.body ? JSON.parse(init.body) : undefined });
    headers.push(init.headers ?? {});
    if (saveReply) return reply(await saveReply(init.signal!));
    if (hold?.promise) await hold.promise;
    const answer = answers.shift();
    return answer ? reply({ error: answer.error }, answer.status) : reply({});
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as any).confirm;
  delete (globalThis as any).location;
});

describe("the built-in monitor (#1030)", () => {
  const builtin = { id: "monitor", source: "monitor", every: "5m", enabled: true, builtin: true, state: { name: "active" }, status: { id: "monitor", lastActions: [] } };

  it("is named built in and cannot be deleted", async () => {
    watchers = [builtin];
    expect(watchersMod.describeWatcher(builtin)).toBe("built in: checks the Foundry itself for problems");
    const main = new FakeElement("div");
    await watchersMod.renderWatcherDetail(main, "monitor");
    expect(main.textContent).toContain("Built in. Turn it off on the Problems page");
    expect(button(main, "Edit")).toBeDefined();
    expect(button(main, "Delete")).toBeUndefined();
  });
});

const flush = () =>new Promise((r) => setTimeout(r, 5));
const root = () => (document as any).getElementById("modal-root") as FakeElement;
const toastText = () => (document as any).getElementById("toast").textContent as string;
const walk = (el: FakeElement): FakeElement[] => el.children.flatMap((c) => (c instanceof FakeElement ? [c, ...walk(c)] : []));
const button = (el: FakeElement, text: string) => walk(el).find((e) => e.tag === "button" && e.textContent === text);
const buttons = (el: FakeElement) => walk(el).filter((e) => e.tag === "button").map((e) => e.textContent);
const field = (el: FakeElement, name: string) => walk(el).find((e) => e.attrs.name === name);
const press = (el: FakeElement | undefined) => {
  expect(el, "control").toBeDefined();
  el!.click();
};
const draw = async () => {
  const main = new FakeElement("div");
  await watchersMod.renderWatchers(main);
  return main;
};
const drawDetail = async (id: string) => {
  const main = new FakeElement("div");
  await watchersMod.renderWatcherDetail(main, id);
  return main;
};
const drawRO = async () => {
  const main = new FakeElement("div");
  await watchersMod.renderWatchers(main, { readOnly: true });
  return main;
};
const drawDetailRO = async (id: string) => {
  const main = new FakeElement("div");
  await watchersMod.renderWatcherDetail(main, id, { readOnly: true });
  return main;
};
const group = (main: FakeElement, name: string) => walk(main).find((e) => e.tag === "section" && String(e.attrs.class).includes(name))!;
/** The help "?" of a state mark is a button too: only the buttons of the Actions and Danger groups count as actions. */
const actionButtons = (main: FakeElement) => walk(main).filter((e) => e.tag === "section").flatMap((s) => buttons(s));
const inputs = (el: FakeElement) => walk(el).filter((e) => e.tag === "input");
const labelled = (el: FakeElement, text: string) => walk(el).find((e) => e.tag === "label" && e.textContent.startsWith(text))!;
const inputOf = (el: FakeElement, text: string) => walk(labelled(el, text)).find((e) => e.tag === "input" || e.tag === "textarea")!;

describe("pure functions", () => {
  const base = { id: "w", source: "issues", flow: "issue-gitflow", label: "go", exclude: "a, b,", every: "5m", max: "2", enabled: true, vars: { k: "v" }, task: "", branch: "", at: "", timezone: "" };

  it("repoWatcherBody for an add has an id, no null, and passes the API's schema", async () => {
    const { RepoWatcherSchema } = await import("../src/config.js");
    for (const v of [base, { ...base, source: "schedule", task: " chore ", at: "17:00", timezone: "Europe/Berlin", every: "1d" }]) {
      const body = form.repoWatcherBody(v, false);
      expect(body.id).toBe("w");
      expect(Object.values(body).includes(null)).toBe(false);
      expect("github_repo" in body || "owner" in body || "repoId" in body).toBe(false);
      expect(RepoWatcherSchema.safeParse(body).success).toBe(true);
    }
    const issues = form.repoWatcherBody(base, false);
    expect(issues.exclude_labels).toEqual(["a", "b"]);
    expect(issues.max_per_tick).toBe(2);
    expect("task" in issues || "at" in issues || "branch" in issues).toBe(false);
  });

  it("repoWatcherBody for an edit has no id and clears options with null", () => {
    const body = form.repoWatcherBody(base, true);
    expect("id" in body).toBe(false);
    expect([body.task, body.at, body.timezone, body.branch]).toEqual([null, null, null, null]);
    const ci = form.repoWatcherBody({ ...base, source: "ci-failures", branch: "" }, true);
    expect(ci.branch).toBeNull();
    expect(form.repoWatcherBody({ ...base, source: "ci-failures", branch: "dev" }, true).branch).toBe("dev");
  });

  it("repoWatcherBody sends max_reviews_per_day only for a pr-review watcher", async () => {
    const { RepoWatcherSchema } = await import("../src/config.js");
    const review = form.repoWatcherBody({ ...base, source: "pr-review", reviews: "5" }, false);
    expect(RepoWatcherSchema.safeParse(review).success).toBe(true);
    expect(review.max_reviews_per_day).toBe(5);
    expect(review.exclude_labels).toEqual(["a", "b"]);
    expect("max_reviews_per_day" in form.repoWatcherBody({ ...base, source: "pr-review", reviews: "" }, false)).toBe(false);
    expect(form.repoWatcherBody({ ...base, source: "pr-review", reviews: "" }, true).max_reviews_per_day).toBeNull();
    expect(form.repoWatcherBody({ ...base, source: "issues", reviews: "5" }, true).max_reviews_per_day).toBeNull();
    const typed = form.repoWatcherBody({ ...base, source: "pr-review", reviews: "x" }, false);
    expect(typed.max_reviews_per_day).toBe("x");
    expect(RepoWatcherSchema.safeParse(typed).success).toBe(false);
  });

  it("describeWatcher has a line for pr-review", () => {
    const line = watchersMod.describeWatcher({ source: "pr-review", flow: "default", max_reviews_per_day: 3 });
    expect(line).toContain("pr-review");
    expect(line).toContain("at most 3 a day");
  });

  it("describeWatcher has a line for a jira watcher with a label and with an assignee", () => {
    expect(watchersMod.describeWatcher({ source: "jira", flow: "default", label: "factory" })).toBe("Jira tickets labelled “factory” → jira-story");
    expect(watchersMod.describeWatcher({ source: "jira", flow: "default", label: "factory", jira_assignee: "acct-1" })).toBe("Jira tickets assigned to acct-1 → jira-story");
  });

  it("describeWatcher has a line for a linear watcher with a label and with an assignee", () => {
    expect(watchersMod.describeWatcher({ source: "linear", flow: "default", label: "Foundry go" })).toBe("Linear issues labelled “Foundry go” → jira-story");
    expect(watchersMod.describeWatcher({ source: "linear", flow: "default", label: "factory", linear_assignee: "user-1" })).toBe("Linear issues assigned to user-1 → jira-story");
  });

  it("parseVars reads lines, keeps '=' in a value, and names a bad line", () => {
    expect(form.parseVars("a=1\n\n b = x=y ")).toEqual({ vars: { a: "1", b: "x=y" } });
    expect(form.parseVars("")).toEqual({ vars: {} });
    expect(form.parseVars("a=1\noops")).toEqual({ error: 'vars: "oops" should be name=value' });
    expect(form.parseVars("=x").error).toBeDefined();
  });

  it("repoChoices splits on watcherProblem and keeps the reason", () => {
    const a = repo({ id: "a", url: "https://github.com/o/b" });
    const b = repo({ id: "b", url: "https://github.com/o/a" });
    const c = repo({ id: "c", url: "ssh://x/c", watcherProblem: "nope" });
    const r = form.repoChoices([a, c, b]);
    expect(r.available.map((x: any) => x.id)).toEqual(["b", "a"]);
    expect(r.unavailable).toEqual([{ repo: c, reason: "nope" }]);
  });

  it("watcherGroups sorts repositories, skips empty ones, and sends the rest to their sections", () => {
    const bob = { ...ann, name: "Bob", email: "bob@example.com" };
    const rs = [repo({ id: "r2", account: bob }), repo({ id: "r1" }), repo({ id: "r3", account: bob, url: "https://github.com/o/z" })];
    const ws = [
      stored({ id: "x", repoId: "r2" }), stored({ id: "y", repoId: "r1" }), stored({ id: "lost", repoId: "nope" }),
      { id: "m", source: "monitor", enabled: true, every: "1h" }, { id: "f", source: "issues", github_repo: "o/f", enabled: true },
    ];
    const g = admin.watcherGroups(ws, rs);
    expect(g.groups.map((x: any) => [x.repo.id, x.watchers.map((w: any) => w.id)])).toEqual([["r1", ["y"]], ["r2", ["x"]]]);
    expect(g.gone.map((w: any) => w.id)).toEqual(["lost"]);
    expect(g.monitor.map((w: any) => w.id)).toEqual(["m"]);
    expect(g.file.map((w: any) => w.id)).toEqual(["f"]);
  });
});

describe("the page", () => {
  it("groups by repository and shows the owner, not an owner field", async () => {
    repos = [repo(), repo({ id: "r2", url: "https://github.com/o/b", account: { ...ann, name: "Bob", email: "bob@example.com", status: "blocked" } })];
    watchers = [stored(), stored({ id: "v", repoId: "r2" })];
    const main = await draw();
    const text = main.textContent;
    expect(text).toContain("https://github.com/o/a");
    expect(text).toContain("Owner: Ann (ann@example.com)");
    expect(text).toContain("Owner: Bob (bob@example.com) blocked");
    expect(text).not.toContain("name@example.com");
  });

  it("each row links to its page, shows the problem line and has no action button", async () => {
    watchers = [stored({ status: { id: "w", lastOk: new Date().toISOString(), lastActions: [] } }), stored({ id: "v", problem: "the owner of this repository is blocked", state: { name: "error" } })];
    const main = await draw();
    const table = walk(main).find((e) => e.tag === "table")!;
    const links = walk(table).filter((e) => e.tag === "a").map((e) => e.attrs.href);
    expect(links).toEqual(["#/watchers/w", "#/watchers/v"]);
    expect(table.textContent).toContain("the owner of this repository is blocked");
    expect(table.textContent).toContain("none yet");
    expect(table.textContent).toMatch(/just now|ago|s$|\d/);
    for (const label of ["Delete", "Mute", "Edit", "Disable", "Check now"]) expect(buttons(table)).not.toContain(label);
    // the state's "?" help is the only button a row may have
    for (const e of walk(table).filter((x) => x.tag === "button")) expect(e.attrs["aria-label"] ?? e.textContent).toBeTruthy();
    expect(buttons(main)).toEqual(expect.arrayContaining(["↻", "+ Add the monitor", "+ Add watcher"]));
  });

  it("a repository group heading links to the repository view; the other sections have no link", async () => {
    watchers = [stored(), stored({ id: "lost", repoId: "nope" }), { id: "f", source: "issues", enabled: true, github_repo: "o/f", flow: "issue-gitflow", label: "go", every: "5m", max_per_tick: 1 }];
    const main = await draw();
    const headings = walk(main).filter((e) => e.tag === "h3");
    const links = headings.map((h) => walk(h).filter((e) => e.tag === "a").map((a) => a.attrs.href));
    expect(links[0]).toEqual(["#/repos/r1"]);
    expect(headings[0]!.textContent).toBe("https://github.com/o/a");
    for (const l of links.slice(1)) expect(l).toEqual([]);
  });

  it("a file watcher shows its note in its section", async () => {
    watchers = [{ id: "f", source: "issues", enabled: true, github_repo: "o/f", flow: "issue-gitflow", label: "go", every: "5m", max_per_tick: 1 }];
    const main = await draw();
    expect(main.textContent).toContain("From config.yaml");
    expect(main.textContent).toContain("it moves to its repository when the server starts");
  });

  it("a watcher of a repository that is gone is in its own section", async () => {
    watchers = [stored({ repoId: "gone" })];
    expect((await draw()).textContent).toContain("Repository not connected any more");
  });

  it("the monitor is in its section and hides + Add the monitor", async () => {
    watchers = [{ id: "mon", source: "monitor", enabled: true, every: "1h", state: { name: "running" }, status: { id: "mon", lastActions: [] } }];
    const main = await draw();
    expect(main.textContent).toContain("The Foundry itself");
    expect(buttons(main)).not.toContain("+ Add the monitor");
  });

  it("+ Add the monitor shows only when there is none", async () => {
    watchers = [];
    expect(buttons(await draw())).toContain("+ Add the monitor");
  });

  it("an empty page offers to add a watcher", async () => {
    const main = await draw();
    expect(main.textContent).toContain("No watchers yet.");
    expect(buttons(main).filter((b) => b === "+ Add watcher")).toHaveLength(2);
  });
});

describe("read-only (a small screen)", () => {
  it("the list keeps ↻ and the rows, and has no add buttons", async () => {
    watchers = [stored()];
    const main = await drawRO();
    expect(buttons(main)).toContain("↻");
    expect(buttons(main)).not.toContain("+ Add watcher");
    expect(buttons(main)).not.toContain("+ Add the monitor");
    expect(walk(main).some((e) => e.tag === "a" && e.attrs.href === "#/watchers/w")).toBe(true);
  });

  it("an empty list has no action, and ↻ redraws it read-only", async () => {
    const main = await drawRO();
    expect(main.textContent).toContain("No watchers yet.");
    expect(buttons(main)).toEqual(["↻"]);
    press(button(main, "↻"));
    await flush();
    expect(main.textContent).toContain("No watchers yet.");
    expect(buttons(main)).toEqual(["↻"]);
  });

  it("a repository watcher has no Actions and no Danger group; ↻ redraws it read-only", async () => {
    watchers = [stored()];
    const main = await drawDetailRO("w");
    expect(actionButtons(main)).toEqual([]);
    expect(walk(main).some((e) => e.tag === "section" && String(e.attrs.class).includes("action-group"))).toBe(false);
    expect(main.textContent).toContain("every 5m · max 1 per check");
    press(button(main, "↻"));
    await flush();
    expect(actionButtons(main)).toEqual([]);
    expect(main.textContent).toContain("every 5m · max 1 per check");
  });

  it("a file watcher and a watcher of a gone repository have no Check now or Delete", async () => {
    watchers = [{ id: "f", source: "issues", enabled: true, github_repo: "o/f", flow: "issue-gitflow", label: "go", every: "5m", max_per_tick: 1 }, stored({ id: "g", repoId: "nope" })];
    for (const id of ["f", "g"]) {
      const main = await drawDetailRO(id);
      expect(buttons(main)).not.toContain("Check now");
      expect(buttons(main)).not.toContain("Delete");
      expect(actionButtons(main)).toEqual([]);
    }
  });
});

describe("the watcher page", () => {
  it("a repository watcher has Actions, and Delete alone in Danger", async () => {
    watchers = [stored()];
    const main = await drawDetail("w");
    // "Check my setup" (#1306) is in its own section above the Actions
    expect(actionButtons(main)).toEqual(["Check my setup", "Check now", "Edit", "Disable", "Delete"]);
    expect(buttons(group(main, "action-group"))).toEqual(["Check now", "Edit", "Disable"]);
    expect(buttons(group(main, "danger-group"))).toEqual(["Delete"]);
    expect(buttons(group(main, "action-group"))).not.toContain("Delete");
    expect(main.textContent).toContain("every 5m · max 1 per check");
  });

  it("Disable and Enable use the repository API, never PUT /api/config", async () => {
    watchers = [stored()];
    let main = await drawDetail("w");
    press(button(main, "Disable"));
    await flush();
    expect(sent[0]).toEqual({ method: "PUT", url: "/api/admin/repos/r1/watchers/w", body: { enabled: false } });
    watchers = [stored({ enabled: false })];
    main = await drawDetail("w");
    press(button(main, "Enable"));
    await flush();
    expect(sent[1]!.body).toEqual({ enabled: true });
    expect(sent.some((s) => s.url === "/api/config")).toBe(false);
  });

  it("Delete asks why (optional) and sends it as ?reason=", async () => {
    watchers = [stored()];
    const main = await drawDetail("w");
    press(button(main, "Delete"));
    await flush();
    inputOf(root(), "Why (optional)").value = "not needed";
    press(button(root(), "Delete watcher"));
    await flush();
    expect(sent).toEqual([{ method: "DELETE", url: "/api/admin/repos/r1/watchers/w?reason=not%20needed", body: undefined }]);
  });

  it("Delete asks first, then sends the DELETE and goes back to the list", async () => {
    watchers = [stored()];
    const main = await drawDetail("w");
    press(button(main, "Delete"));
    await flush();
    press(button(root(), "Cancel"));
    await flush();
    expect(sent).toEqual([]);
    press(button(main, "Delete"));
    await flush();
    press(button(root(), "Delete watcher"));
    await flush();
    expect(sent).toEqual([{ method: "DELETE", url: "/api/admin/repos/r1/watchers/w", body: undefined }]);
    expect((globalThis as any).location.hash).toBe("#/watchers");
  });

  it("shows the server's sentence as it is when Disable or Delete fails, and stays", async () => {
    watchers = [stored()];
    (globalThis as any).location.hash = "#/watchers/w";
    const main = await drawDetail("w");
    answers = [{ status: 409, error: "the sentence of the server" }];
    press(button(main, "Disable"));
    await flush();
    expect(toastText()).toBe("the sentence of the server");
    answers = [{ status: 404, error: "no such watcher" }];
    press(button(main, "Delete"));
    await flush();
    press(button(root(), "Delete watcher"));
    await flush();
    expect(toastText()).toBe("no such watcher");
    expect((globalThis as any).location.hash).toBe("#/watchers/w");
    expect(sent.some((s) => s.url === "/api/config")).toBe(false);
  });

  it("a watcher with a problem shows it and has no Check now", async () => {
    watchers = [stored({ problem: "the owner of this repository is blocked", state: { name: "error" } })];
    const main = await drawDetail("w");
    expect(main.textContent).toContain("the owner of this repository is blocked");
    expect(actionButtons(main)).not.toContain("Check now");
    expect(actionButtons(main)).toContain("Edit");
  });

  it("a watcher of a repository that is gone can only be deleted", async () => {
    watchers = [stored({ repoId: "gone", problem: "this watcher's repository is not connected any more; delete the watcher" })];
    const main = await drawDetail("w");
    expect(actionButtons(main)).toEqual(["Delete"]);
    expect(walk(main).some((e) => String(e.attrs.class).includes("action-group") && !String(e.attrs.class).includes("danger"))).toBe(false);
    expect(main.textContent).toContain("Its repository is not connected any more.");
  });

  it("a file watcher has only Check now, no Danger group, and the note", async () => {
    watchers = [{ id: "f", source: "issues", enabled: true, github_repo: "o/f", flow: "issue-gitflow", label: "go", every: "5m", max_per_tick: 1 }];
    const main = await drawDetail("f");
    expect(main.textContent).toContain("it moves to its repository when the server starts");
    expect(actionButtons(main)).toEqual(["Check now"]);
    expect(walk(main).some((e) => String(e.attrs.class).includes("danger-group"))).toBe(false);
    sent = [];
    press(button(main, "Check now"));
    await flush();
    expect(sent[0]).toMatchObject({ method: "POST", url: "/api/watchers/f/tick" });
  });

  it("the monitor stays in config.yaml: Edit then Save sends PUT /api/config", async () => {
    watchers = [{ id: "mon", source: "monitor", enabled: true, every: "1h", state: { name: "running" }, status: { id: "mon", lastActions: [] } }];
    const configs: any[] = [];
    const get = (globalThis as any).fetch;
    (globalThis as any).fetch = async (url: string, init: any) => (url === "/api/config" && init.method === "GET"
      ? { ok: true, status: 200, statusText: "x", json: async () => ({ watchers: [{ id: "mon", source: "monitor", every: "1h", enabled: true }] }) }
      : (init.method === "PUT" && configs.push(JSON.parse(init.body)), get(url, init)));
    const main = await drawDetail("mon");
    expect(actionButtons(main)).toEqual(["Check now", "Edit", "Delete"]);
    press(button(main, "Edit"));
    inputOf(root(), "Check every").value = "30m";
    press(button(root(), "Save watcher"));
    await flush();
    expect(configs[0].watchers).toEqual([{ id: "mon", source: "monitor", every: "30m", enabled: true }]);
  });

  it("a stale monitor Save sends the version of the page, not of the read at Save time, and shows the refusal", async () => {
    watchers = [{ id: "mon", source: "monitor", enabled: true, every: "1h", state: { name: "running" }, status: { id: "mon", lastActions: [] } }];
    const versions: (string | undefined)[] = [];
    const get = (globalThis as any).fetch;
    const stub = (body: unknown, version: string | null, status = 200) => ({ ok: status < 400, status, statusText: "x", headers: { get: (n: string) => (n === "x-config-version" ? version : null) }, json: async () => body });
    (globalThis as any).fetch = async (url: string, init: any) => {
      if (url === "/api/watchers" && init.method === "GET") return stub(watchers, "v1");
      if (url === "/api/config" && init.method === "GET") return stub({ watchers: [{ id: "mon", source: "monitor", every: "1h", enabled: true }] }, "v2");
      if (url === "/api/config" && init.method === "PUT") {
        versions.push(init.headers["x-config-version"]);
        return stub({ error: "the settings changed since you loaded them — reload first" }, null, 409);
      }
      return get(url, init);
    };
    const main = await drawDetail("mon");
    press(button(main, "Edit"));
    inputOf(root(), "Check every").value = "30m";
    press(button(root(), "Save watcher"));
    await flush();
    expect(versions).toEqual(["v1"]);
    expect(root().textContent).toContain("reload first");
  });

  it("the monitor's Edit form shows the value of the file, and Save refuses when the file has no such watcher", async () => {
    watchers = [{ id: "mon", source: "monitor", enabled: true, every: "1h", file: { id: "mon", every: "30m", enabled: true }, state: { name: "running" }, status: { id: "mon", lastActions: [] } }];
    const puts: unknown[] = [];
    const get = (globalThis as any).fetch;
    (globalThis as any).fetch = async (url: string, init: any) => {
      if (url === "/api/config" && init.method === "GET") return { ok: true, status: 200, statusText: "x", json: async () => ({ watchers: [] }) };
      if (init.method === "PUT") puts.push(init.body);
      return get(url, init);
    };
    const main = await drawDetail("mon");
    press(button(main, "Edit"));
    expect(inputOf(root(), "Check every").value).toBe("30m");
    press(button(root(), "Save watcher"));
    await flush();
    expect(root().textContent).toContain('config.yaml has no watcher "mon" any more — reload first');
    expect(puts).toEqual([]);
  });

  it("shows Error details and Recent activity", async () => {
    watchers = [stored({ status: { id: "w", lastError: "boom", lastActions: ["did a", "did b"] } })];
    const main = await drawDetail("w");
    expect(main.textContent).toContain("Error details");
    expect(main.textContent).toContain("boom");
    expect(main.textContent).toContain("Recent activity (2)");
  });

  it("an unknown id says so, with a link back and no button", async () => {
    watchers = [stored()];
    const main = await drawDetail("nope");
    expect(main.textContent).toContain('There is no watcher "nope".');
    expect(walk(main).find((e) => e.tag === "a")!.attrs.href).toBe("#/watchers");
    expect(buttons(main)).toEqual([]);
  });
});

describe("watcherKind and watcherSettings", () => {
  it("tells the four kinds apart", () => {
    const rs = [repo()];
    expect(watchersMod.watcherKind({ source: "monitor" }, rs)).toBe("monitor");
    expect(watchersMod.watcherKind({ source: "issues" }, rs)).toBe("file");
    expect(watchersMod.watcherKind({ source: "issues", repoId: "nope" }, rs)).toBe("gone");
    expect(watchersMod.watcherKind({ source: "issues", repoId: "r1" }, rs)).toBe("repo");
  });

  it("writes the settings line", () => {
    expect(watchersMod.watcherSettings({ source: "monitor", every: "1h", enabled: false })).toBe("every 1h");
    expect(watchersMod.watcherSettings({ source: "schedule", every: "1d", at: "07:00", enabled: false })).toBe("checks every 1d");
    expect(watchersMod.watcherSettings({ source: "schedule", every: "1d", enabled: false })).toBe("max 1 run per 1d");
    expect(watchersMod.watcherSettings({ source: "issues", every: "5m", max_per_tick: 2, exclude_labels: ["a", "b"], pause_while_pr_open: "fix/", enabled: false }))
      .toBe("every 5m · max 2 per check · skips a, b · pauses while a fix/* PR is open");
  });

  it("admin.js still exports the helpers, the same functions", () => {
    for (const n of ["lastOkText", "watcherNotes", "storiesLine", "storiesRow", "watcherStateMark", "describeWatcher", "watcherGroups", "monitorEntry"]) {
      expect(typeof admin[n], n).toBe("function");
      expect(admin[n], n).toBe(watchersMod[n]);
    }
  });
});

describe("the dialog", () => {
  const open = (extra: object = {}) => {
    const done = form.repoWatcherDialog({ repos, flows: [{ name: "issue-gitflow" }], existing: null, ...extra });
    return done as Promise<unknown>;
  };

  it("lists only available repositories and the others with their reason", async () => {
    repos = [repo(), repo({ id: "r2", url: "ssh://git@x/y.git", method: "ssh-deploy-key", watcherProblem: "a watcher needs a GitHub repository" })];
    void open();
    const select = field(root(), "repo")!;
    expect(walk(select).map((o) => o.value)).toEqual(["r1"]);
    expect(root().textContent).toContain("Not available:");
    expect(root().textContent).toContain("ssh://git@x/y.git — a watcher needs a GitHub repository");
    expect(inputs(root()).some((i) => i.attrs.placeholder === "name@example.com")).toBe(false);
    expect(walk(field(root(), "source")!).map((o) => o.value)).not.toContain("monitor");
  });

  it("Save posts to the chosen repository with the body", async () => {
    const done = open();
    inputOf(root(), "Id").value = "w1";
    inputOf(root(), "Trigger label").value = "go";
    press(button(root(), "Save watcher"));
    expect(await done).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.method).toBe("POST");
    expect(sent[0]!.url).toBe("/api/admin/repos/r1/watchers");
    expect(sent[0]!.body).toMatchObject({ id: "w1", source: "issues", flow: "issue-gitflow", label: "go", every: "5m", max_per_tick: 1, enabled: true, vars: {}, exclude_labels: [] });
    expect(sent[0]!.body.owner).toBeUndefined();
  });

  describe("the options", () => {
    const keys = ["auto_defaults", "wait_for_dependencies", "comment_on_failure", "status_comment", "one_at_a_time", "precheck_flow", "priority_labels", "status_labels", "dependency_done_labels", "remove_on_done", "pause_while_pr_open"];

    it("a new watcher sends the defaults and leaves empty text out", async () => {
      const done = open();
      inputOf(root(), "Id").value = "w1";
      press(button(root(), "Save watcher"));
      await done;
      expect(sent[0]!.body).toMatchObject({ auto_defaults: false, wait_for_dependencies: true, priority_labels: ["bug"], status_labels: {}, remove_on_done: [] });
      expect("pause_while_pr_open" in sent[0]!.body || "precheck_flow" in sent[0]!.body).toBe(false);
    });

    it("an untouched edit sends the stored values back; cleared ones are null or gone", async () => {
      const all = {
        auto_defaults: true, precheck_flow: "issue-gitflow", priority_labels: ["customer, urgent"], status_labels: { working: "W", failed: "F" },
        wait_for_dependencies: false, dependency_done_labels: ["released"], remove_on_done: ["go"], comment_on_failure: false, status_comment: false,
        one_at_a_time: true, pause_while_pr_open: "factory/daily-",
      };
      let done = open({ existing: stored(all) });
      press(button(root(), "Save watcher"));
      await done;
      for (const k of keys) expect(sent[0]!.body[k], k).toEqual((all as any)[k]);

      (document as any).getElementById("modal-root").replaceChildren();
      done = open({ existing: stored(all) });
      field(root(), "pause_while_pr_open")!.value = "";
      field(root(), "status_labels.failed")!.value = "";
      field(root(), "precheck_flow")!.value = "";
      press(button(root(), "Save watcher"));
      await done;
      expect(sent[1]!.body).toMatchObject({ pause_while_pr_open: null, precheck_flow: null, status_labels: { working: "W" } });
    });

    it("another source hides the issues groups, keeps the references, and sends none of the issues options", async () => {
      const done = open();
      inputOf(root(), "Id").value = "w1";
      const source = field(root(), "source")!;
      source.value = "schedule";
      source.fire("change");
      const groups = walk(root()).filter((e) => e.tag === "details" && !walk(e).some((c) => c.tag === "summary" && c.textContent === "Advanced settings"));
      expect(groups).toHaveLength(4);
      expect(groups[0]!.parent!.hidden).toBe(true);
      expect(!!groups[3]!.parent!.hidden).toBe(false);
      field(root(), "reference_repos")!.value = "acme/lib";
      press(button(root(), "Save watcher"));
      await done;
      for (const k of keys) expect(k in sent[0]!.body, k).toBe(false);
      expect(sent[0]!.body.reference_repos).toEqual(["acme/lib"]);
    });

    it("a refused value marks its field and opens its group", async () => {
      answers = [{ status: 400, error: "status_labels.working: Invalid input" }];
      void open({ existing: stored() });
      press(button(root(), "Save watcher"));
      await flush();
      const input = field(root(), "status_labels.working")!;
      expect(input.attrs["aria-invalid"]).toBe("true");
      expect(root().textContent).toContain("status_labels.working: Invalid input");
      const own = walk(root()).filter((e) => e.tag === "details" && !walk(e).some((c) => c.tag === "summary" && c.textContent === "Advanced settings"));
      expect(own.map((d) => !!(d as any).open)).toEqual([true, false, false, false]);
    });

    it("the watcher page lists options that are not at their default, for a file and a repository watcher", async () => {
      watchers = [stored({ id: "a", auto_defaults: true }), stored({ id: "b", repoId: undefined, auto_defaults: true }), stored({ id: "c" })];
      expect((await drawDetail("a")).textContent).toContain("Options: answers its own questions");
      expect((await drawDetail("b")).textContent).toContain("Options: answers its own questions");
      expect((await drawDetail("c")).textContent).not.toContain("Options:");
    });
  });

  it("without an available repository Save is off and sends nothing", async () => {
    repos = [repo({ watcherProblem: "nope" })];
    void open();
    expect(field(root(), "repo")).toBeUndefined();
    expect(root().textContent).toContain("No connected repository can have a watcher.");
    const save = button(root(), "Save watcher")!;
    expect(save.attrs.disabled).toBeDefined();
    save.click();
    await flush();
    expect(sent).toEqual([]);
  });

  it("with no repository at all it links to My repositories", async () => {
    repos = [];
    void open();
    expect(root().textContent).toContain("No repositories yet.");
    expect(root().textContent).not.toContain("No connected repository");
    expect(walk(root()).find((e) => e.tag === "a")!.attrs.href).toBe("#/repos");
    expect(button(root(), "Save watcher")!.attrs.disabled).toBeDefined();
  });

  it("a network failure says the server could not be reached and enables Save again", async () => {
    const fetchBefore = globalThis.fetch;
    (globalThis as any).fetch = async (url: string, init: { method: string }) => {
      if (init.method === "POST") throw new TypeError("fetch failed");
      return (fetchBefore as any)(url, init);
    };
    void open();
    inputOf(root(), "Id").value = "w";
    press(button(root(), "Save watcher"));
    await flush();
    expect(root().textContent).toContain("Could not reach the server.");
    expect(root().textContent).not.toContain("fetch failed");
    expect(button(root(), "Save watcher")!.disabled).toBe(false);
  });

  it("an answer of the API stays in the dialog, as it is", async () => {
    answers = [{ status: 409, error: 'a watcher with the id "w" exists already; choose another id' }];
    let closed = false;
    void open().then(() => (closed = true));
    inputOf(root(), "Id").value = "w";
    press(button(root(), "Save watcher"));
    await flush();
    expect(closed).toBe(false);
    expect(root().textContent).toContain('a watcher with the id "w" exists already; choose another id');
    expect(button(root(), "Save watcher")!.disabled).toBe(false);
  });

  it("a double click sends one request, and Escape does nothing while it runs", async () => {
    let release!: () => void;
    hold = { promise: new Promise<void>((r) => (release = r)) };
    const done = open();
    inputOf(root(), "Id").value = "w";
    const save = button(root(), "Save watcher")!;
    save.click();
    save.click();
    await flush();
    expect(sent).toHaveLength(1);
    for (const fn of (document as any).listeners.keydown ?? []) fn({ key: "Escape" });
    expect(root().children.length).toBeGreaterThan(0);
    release();
    expect(await done).toBe(true);
  });

  it("Edit sends PUT to the watcher's repository, without id, and the id is fixed", async () => {
    const existing = stored({ repoId: "r9", task: "old", at: "07:00" });
    const done = open({ existing });
    const id = inputOf(root(), "Id");
    expect(id.attrs.disabled).toBeDefined();
    expect(root().textContent).not.toContain("Not available");
    press(button(root(), "Save watcher"));
    expect(await done).toBe(true);
    expect(sent[0]!.method).toBe("PUT");
    expect(sent[0]!.url).toBe("/api/admin/repos/r9/watchers/w");
    expect("id" in sent[0]!.body).toBe(false);
    expect(sent[0]!.body).toMatchObject({ task: null, at: null, timezone: null, branch: null });
  });

  it("a failed Edit keeps the dialog open with the server's text", async () => {
    answers = [{ status: 400, error: "task: a schedule watcher needs a task" }];
    let closed = false;
    void open({ existing: stored() }).then(() => (closed = true));
    press(button(root(), "Save watcher"));
    await flush();
    expect(closed).toBe(false);
    expect(root().textContent).toContain("task: a schedule watcher needs a task");
  });

  it("a bad vars line shows an error and sends nothing", async () => {
    void open();
    inputOf(root(), "Variables for each run").value = "oops";
    press(button(root(), "Save watcher"));
    await flush();
    expect(sent).toEqual([]);
    expect(root().textContent).toContain('vars: "oops" should be name=value');
  });

  describe("the fields of the flow's variables", () => {
    const gitflow = {
      var_info: {
        risk: { label: "Risk", kind: "number", min: 0, max: 100 },
        approve: { label: "Approve", kind: "yes_no" },
        docs: { label: "Docs", kind: "list", separator: "line" },
        agent_env: { label: "Env", kind: "list", separator: "line" },
      },
      vars: { risk: "70", approve: "yes", docs: "", agent_env: "" },
    };
    const daily = { var_info: { hours: { label: "Hours", kind: "number" }, agent_env: { kind: "list", separator: "line" }, docs: { kind: "list", separator: "line" } }, vars: { hours: "8", agent_env: "", docs: "" } };
    const box = () => inputOf(root(), "Variables for each run") as FakeElement;
    const save = () => press(button(root(), "Save watcher"));
    const risk = () => inputOf(root(), "Risk");
    const defer = () => {
      let release!: (v?: unknown) => void;
      const wait = new Promise((r) => (release = r));
      return { wait, release };
    };

    it("shows a field per described variable, and a stored value in its field and not in the box", async () => {
      flowReplies["issue-gitflow"] = gitflow;
      void open({ existing: stored({ vars: { risk: "50", other: "x" } }) });
      await flush();
      expect(risk().value).toBe("50");
      expect(risk().attrs.placeholder).toBe("70");
      expect(box().value).toBe("other=x");
      save();
      await flush();
      expect(sent[0]!.body.vars).toEqual({ risk: "50", other: "x" });
    });

    it("saves only what is not at its default, with the free text lines", async () => {
      flowReplies["issue-gitflow"] = gitflow;
      void open({ existing: stored({ vars: {} }) });
      await flush();
      box().value = "other=1";
      save();
      await flush();
      expect(sent[0]!.body.vars).toEqual({ other: "1" });
    });

    it("changing the source loads the flow of that source and keeps typed values", async () => {
      flowReplies["issue-gitflow"] = gitflow;
      flowReplies["release-daily"] = daily;
      void open();
      await flush();
      risk().value = "20";
      box().value = "other=1";
      (field(root(), "source") as FakeElement).value = "schedule";
      (field(root(), "source") as FakeElement).fire("change");
      await flush();
      expect(inputOf(root(), "Hours").attrs.placeholder).toBe("8");
      expect(walk(root()).some((e) => e.textContent === "Risk")).toBe(false);
      expect(box().value.split("\n").sort()).toEqual(["other=1", "risk=20"]);
    });

    it("keeps a list with line breaks whole across flow changes and a failed load", async () => {
      flowReplies["issue-gitflow"] = gitflow;
      flowReplies["release-daily"] = daily;
      void open({ existing: stored({ vars: { agent_env: "A=1\nB=2" } }) });
      await flush();
      (field(root(), "source") as FakeElement).value = "schedule";
      (field(root(), "source") as FakeElement).fire("change");
      await flush();
      flowReplies["release-daily"] = () => Promise.reject(new Error("down"));
      const flowInput = walk(root()).find((e) => e.attrs.list === "watcher-flows")!;
      flowInput.fire("change");
      await flush();
      expect(box().value).not.toContain("B=2");
      save();
      await flush();
      expect(sent[0]!.body.vars).toEqual({ agent_env: "A=1\nB=2" });
    });

    it("shows a multiline variable the flow does not describe in a text area of its own, which can be edited or emptied", async () => {
      flowReplies["issue-gitflow"] = gitflow;
      flowReplies["release-daily"] = { var_info: { hours: { kind: "number" } }, vars: { hours: "8" } };
      void open({ existing: stored({ vars: { agent_env: "A=1\nB=2" } }) });
      await flush();
      (field(root(), "source") as FakeElement).value = "schedule";
      (field(root(), "source") as FakeElement).fire("change");
      await flush();
      const area = walk(root()).find((e) => e.tag === "textarea" && e.attrs["aria-label"] === "agent_env")!;
      expect(area.value).toBe("A=1\nB=2");
      area.value = "A=1\nB=3";
      save();
      await flush();
      expect(sent[0]!.body.vars).toEqual({ agent_env: "A=1\nB=3" });
    });

    it("an emptied text area removes the variable", async () => {
      flowReplies["release-daily"] = { var_info: { hours: { kind: "number" } }, vars: { hours: "8" } };
      void open({ existing: stored({ vars: { agent_env: "A=1\nB=2" } }) });
      await flush();
      const area = walk(root()).find((e) => e.tag === "textarea" && e.attrs["aria-label"] === "agent_env")!;
      area.value = "";
      save();
      await flush();
      expect(sent[0]!.body.vars).toEqual({});
    });

    it("drops an older answer that arrives late", async () => {
      const slow = defer();
      flowReplies["issue-gitflow"] = async () => (await slow.wait, gitflow);
      flowReplies["release-daily"] = daily;
      void open();
      (field(root(), "source") as FakeElement).value = "schedule";
      (field(root(), "source") as FakeElement).fire("change");
      await flush();
      slow.release();
      await flush();
      expect(walk(root()).some((e) => e.textContent === "Hours")).toBe(true);
      expect(walk(root()).some((e) => e.textContent === "Risk")).toBe(false);
    });

    it("keeps what is typed while a load runs, and Save waits for the load", async () => {
      const slow = defer();
      flowReplies["issue-gitflow"] = async () => (await slow.wait, gitflow);
      void open({ existing: stored({ vars: {} }) });
      box().value = "typed=1";
      save();
      await flush();
      expect(sent).toEqual([]); // waiting for the flow
      slow.release();
      await flush();
      expect(sent[0]!.body.vars).toEqual({ typed: "1" });
    });

    it("Save waits for a reload that starts while it waits, and sends the reloaded flow's variables", async () => {
      const slow1 = defer();
      const slow2 = defer();
      const started2 = defer();
      flowReplies["issue-gitflow"] = async () => (await slow1.wait, gitflow);
      flowReplies["release-daily"] = async () => {
        started2.release();
        await slow2.wait;
        return daily;
      };
      const done = open({ existing: stored({ vars: {} }) });
      save(); // waits for the first load
      const flowInput = walk(root()).find((e) => e.attrs.list === "watcher-flows")!;
      flowInput.value = "release-daily";
      flowInput.fire("change");
      await started2.wait;
      slow1.release();
      await new Promise((r) => setImmediate(r)); // the first load is over; Save still waits for the second
      expect(sent).toEqual([]);
      slow2.release();
      expect(await done).toBe(true);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.body.flow).toBe("release-daily");
      expect(sent[0]!.body.vars).not.toHaveProperty("risk");
    });

    it("a failed load leaves the box, and Save still works", async () => {
      flowReplies["issue-gitflow"] = () => Promise.reject(new Error("down"));
      void open({ existing: stored({ vars: { risk: "5" } }) });
      await flush();
      expect(box().value).toBe("risk=5");
      save();
      await flush();
      expect(sent[0]!.body.vars).toEqual({ risk: "5" });
    });

    it("the server's sentence for a variable marks its field", async () => {
      flowReplies["issue-gitflow"] = gitflow;
      answers = [{ status: 400, error: "vars.risk: 150 is above max 100" }];
      void open({ existing: stored({ vars: { risk: "150" } }) });
      await flush();
      save();
      await flush();
      expect(risk().attrs["aria-invalid"]).toBe("true");
      expect(root().textContent).toContain("vars.risk: 150 is above max 100");
    });

    it("shows agent_env as pairs with a note about secrets", async () => {
      flowReplies["issue-gitflow"] = gitflow;
      void open();
      await flush();
      expect(root().textContent).toContain("May contain secrets");
    });
  });

  describe("the parts that depend on the source", () => {
    const parts = () => {
      const all = walk(root());
      return {
        // The innermost grid: the Flow row wraps it.
        "Trigger label": all.filter((e) => e.tag === "div" && e.attrs.class === "grid" && e.textContent.includes("Trigger label")).pop()!,
        Chore: all.find((e) => e.tag === "div" && !e.attrs.class && e.textContent.startsWith("Chore"))!,
        "Once a day at": all.find((e) => e.tag === "div" && e.attrs.class === "grid" && e.textContent.includes("Once a day at"))!,
        "Branch to watch": labelled(root(), "Branch to watch"),
      };
    };
    const shown = () => Object.entries(parts()).filter(([, el]) => !el.hidden).map(([name]) => name);

    it("a new watcher (issues) shows only the trigger label", () => {
      void open();
      for (const el of Object.values(parts())) expect(el).toBeDefined();
      expect(shown()).toEqual(["Trigger label"]);
    });

    it("changing the source shows the matching parts", () => {
      void open();
      const source = field(root(), "source")!;
      source.value = "schedule";
      source.fire("change");
      expect(shown()).toEqual(["Chore", "Once a day at"]);
      source.value = "ci-failures";
      source.fire("change");
      expect(shown()).toEqual(["Branch to watch"]);
      source.value = "issues";
      source.fire("change");
      expect(shown()).toEqual(["Trigger label"]);
    });

    it("a ci-failures watcher shows only the branch", () => {
      void open({ existing: stored({ source: "ci-failures" }) });
      expect(shown()).toEqual(["Branch to watch"]);
    });

    it("a legacy pr-feedback watcher shows none of them", () => {
      void open({ existing: stored({ source: "pr-feedback" }) });
      expect(shown()).toEqual([]);
      for (const el of Object.values(parts())) expect(Object.keys(el.style)).toEqual([]);
    });

    it("hides with the hidden property, never with an inline style", () => {
      void open();
      for (const el of Object.values(parts())) expect(Object.keys(el.style)).toEqual([]);
    });
  });
});

describe("the preview before a save (#1309)", () => {
  const edit = () => void form.repoWatcherDialog({ repos, flows: [], existing: stored() });
  const alert = () => walk(root()).find((e) => e.attrs.role === "alert")!;
  const press1 = async (text: string) => {
    press(button(root(), text));
    await flush();
  };
  beforeEach(() => {
    autoConfirm = false;
  });

  it("the first press only previews and shows the diff; Confirm and save sends the shown value", async () => {
    edit();
    await press1("Save watcher");
    expect(previews.map((p) => p.url)).toEqual(["/api/admin/repos/r1/watchers/w/preview"]);
    expect(sent).toEqual([]);
    expect(root().textContent).toContain("What changes");
    expect(root().textContent).toContain('every: "5m" → "10m"');
    await press1("Confirm and save");
    expect(sent.map((s) => s.method)).toEqual(["PUT"]);
    expect(headers[0]!["x-watcher-preview"]).toBe(PREVIEW.shown);
    expect(root().children).toHaveLength(0);
  });

  it("sends the typed Why of the form as ?reason= with the confirmed save, and none when it is empty", async () => {
    edit();
    inputOf(root(), "Why (optional)").value = " too slow ";
    await press1("Save watcher");
    await press1("Confirm and save");
    expect(sent.map((s) => s.url)).toEqual(["/api/admin/repos/r1/watchers/w?reason=too%20slow"]);
    expect(headers[0]!["x-watcher-preview"]).toBe(PREVIEW.shown);
    root().replaceChildren();
    edit();
    await press1("Save watcher");
    await press1("Confirm and save");
    expect(sent[1]!.url).toBe("/api/admin/repos/r1/watchers/w");
  });

  it("an edit after the preview asks for a new preview instead of saving", async () => {
    edit();
    await press1("Save watcher");
    inputOf(root(), "Check every").value = "1h";
    await press1("Confirm and save");
    expect(previews.map((p) => p.body.every)).toEqual(["5m", "1h"]);
    expect(sent).toEqual([]);
  });

  it("lists every problem, marks the field of the first and keeps Save watcher", async () => {
    previewReply = () => ({ ok: false, action: "change", after: null, diff: [], changed: [], problems: [{ path: "every", message: "is wrong" }, { path: "max_per_tick", message: "too small" }] });
    edit();
    await press1("Save watcher");
    expect(alert().textContent).toBe("every: is wrong");
    expect(root().textContent).toContain("max_per_tick: too small");
    expect(root().textContent).not.toContain("What changes");
    expect(inputOf(root(), "Check every").attrs["aria-invalid"]).toBe("true");
    expect(button(root(), "Save watcher")).toBeDefined();
    expect(sent).toEqual([]);
  });

  it("a refused stale save shows the message and starts over", async () => {
    answers = [{ status: 409, error: "look at the preview again" }];
    edit();
    await press1("Save watcher");
    await press1("Confirm and save");
    expect(alert().textContent).toBe("look at the preview again");
    expect(button(root(), "Save watcher")!.disabled).toBe(false);
    expect(root().textContent).not.toContain("What changes");
  });

  it("a preview that does not come in time frees the dialog, and can be tried again", async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    previewReply = (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    edit();
    await press1("Save watcher");
    expect(button(root(), "Save watcher")!.disabled).toBe(true);
    limit.abort(new DOMException("late", "TimeoutError"));
    await flush();
    expect(alert().textContent).toBe("The preview did not come. Try again.");
    expect(button(root(), "Save watcher")!.disabled).toBe(false);
    timeout.mockRestore();
    previewReply = undefined;
    await press1("Save watcher");
    expect(button(root(), "Confirm and save")).toBeDefined();
  });

  it("a save that does not answer in time frees the dialog, says it may have been saved, and the next press previews again", async () => {
    const limits: AbortController[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const c = new AbortController();
      limits.push(c);
      return c.signal;
    });
    try {
      edit();
      await press1("Save watcher");
      saveReply = (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      await press1("Confirm and save");
      expect(button(root(), "Confirm and save")!.disabled).toBe(true);
      limits[limits.length - 1]!.abort(new DOMException("late", "TimeoutError"));
      await flush();
      expect(alert().textContent).toContain("It may have been saved");
      expect(button(root(), "Save watcher")!.disabled).toBe(false);
      saveReply = undefined;
      const previewsBefore = previews.length;
      await press1("Save watcher");
      expect(previews.length).toBe(previewsBefore + 1);
      expect(sent.filter((s) => s.method === "PUT")).toHaveLength(1);
    } finally {
      timeout.mockRestore();
    }
  });

  /** `run` with the time limits in hand: `expire()` passes the latest one. A save answers nothing until then. */
  const withLimits = async (run: (expire: () => Promise<void>) => Promise<void>) => {
    const limits: AbortController[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const c = new AbortController();
      limits.push(c);
      return c.signal;
    });
    saveReply = (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    try {
      await run(async () => {
        limits[limits.length - 1]!.abort(new DOMException("late", "TimeoutError"));
        await flush();
      });
    } finally {
      timeout.mockRestore();
    }
  };
  const closeButton = () => walk(root()).find((e) => e.attrs["aria-label"] === "Close");

  it.each([["an edit", true], ["an add", false]])("closing the dialog after a late save of %s answers true", (_name, editing) => withLimits(async (expire) => {
    const done = form.repoWatcherDialog({ repos, flows: [], existing: editing ? stored() : null });
    if (!editing) inputOf(root(), "Id").value = "new-one";
    await press1("Save watcher");
    await press1("Confirm and save");
    await expire();
    press(closeButton());
    expect(await done).toBe(true);
  }));

  it("closing the dialog without a save answers undefined", async () => {
    const done = form.repoWatcherDialog({ repos, flows: [], existing: stored() });
    press(closeButton());
    expect(await done).toBeUndefined();
  });

  it("the watcher page reads the watchers again when the dialog is closed after a late save", () => withLimits(async (expire) => {
    watchers = [stored()];
    const main = await drawDetail("w");
    press(button(main, "Edit"));
    await flush();
    await press1("Save watcher");
    await press1("Confirm and save");
    await expire();
    watchers = [stored({ label: "written-late" })];
    expect(main.textContent).not.toContain("written-late");
    press(closeButton());
    await flush();
    expect(main.textContent).toContain("written-late");
  }));

  it("a late add or save is marked, and a late read of a repository's watchers says so", () => withLimits(async (expire) => {
    const { api, SAVE_LATE_TEXT } = (await import("../ui/api.js" as string)) as any;
    for (const start of [() => api.saveRepoWatcher("r1", "w", {}, "s"), () => api.addRepoWatcher("r1", {}, "s")]) {
      const late = expect(start()).rejects.toMatchObject({ message: SAVE_LATE_TEXT, late: true });
      await expire();
      await late;
    }
    globalThis.fetch = ((_url: string, init: { signal: AbortSignal }) => saveReply!(init.signal)) as any;
    const read = expect(api.repoWatchers("r1")).rejects.toThrow("did not load in time");
    await expire();
    await read;
  }));

  it("Disable shows the change first, and Cancel saves nothing", async () => {
    watchers = [stored()];
    const main = await drawDetail("w");
    press(button(main, "Disable"));
    await flush();
    expect(root().textContent).toContain('every: "5m" → "10m"');
    await press1("Cancel");
    expect(previews.map((p) => p.body)).toEqual([{ enabled: false }]);
    expect(sent).toEqual([]);
  });
});

describe("the user side", () => {
  const ui = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? ui(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));

  it("no file in ui/user/ knows about watchers or imports the admin page", () => {
    const files = ui("ui/user").filter((f) => /\.(js|html)$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      expect(text, f).not.toMatch(/watcher/i);
      expect(text, f).not.toMatch(/admin\.js|watcher-form\.js/);
    }
  });

  it("the admin page has the Watchers link", async () => {
    // The link moved from the top bar to the Administration secondary row (ui/ia.js).
    const ia = (await import("../ui/ia.js" as string)) as { subnavFor: (r: string, d: string) => { href: string; label: string }[] };
    expect(ia.subnavFor("admin", "administration")).toContainEqual({ id: "watchers", href: "#/watchers", label: "Watchers", section: "operations" });
    expect(ia.subnavFor("user", "administration")).toEqual([]);
  });
});
