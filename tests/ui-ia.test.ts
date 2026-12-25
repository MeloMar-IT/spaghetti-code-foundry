import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let ia: any;
let auth: any;
beforeAll(async () => {
  restore = installFakeDom();
  ia = await import("../ui/ia.js" as string);
  auth = await import("../ui/auth.js" as string);
});
afterAll(() => restore());

const read = (p: string) => readFileSync(p, "utf8");
const navLinks = (html: string) => [...html.matchAll(/<a href="([^"]+)" data-nav="([\w-]+)"([^>]*)>([^<]+)</g)].map((m) => ({ href: m[1]!, id: m[2]!, attrs: m[3]!, label: m[4]!.trim() }));
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));

describe("the Get started guide page", () => {
  it("is a page of the user display only, and the user display has an address for it", () => {
    expect(ia.resolve("user", "#/start-guide")).toMatchObject({ page: { id: "start-guide", title: "Get started" }, redirected: false });
    expect(ia.resolve("admin", "#/start-guide").redirected).toBe(true);
    expect(auth.isUserHash("#/start-guide")).toBe(true);
    expect(auth.userPage("#/start-guide").section).toBe("start-guide");
  });
});

describe("resolve with a query", () => {
  const a = (h: any) => ia.resolve("admin", h);

  it("returns the known keys as query and still resolves the same page", () => {
    expect(a("#/runs?repo=acme%2Fapp&owner=u1")).toMatchObject({ page: { id: "runs" }, redirected: false, hash: "#/runs?repo=acme%2Fapp&owner=u1", query: { repo: "acme/app", owner: "u1" } });
    expect(a("#/board/acme%2Fapp?owner=u1")).toMatchObject({ page: { id: "board-repo" }, arg: "acme/app", query: { owner: "u1" } });
    expect(a("#/runs?repo=a/b")).toMatchObject({ page: { id: "runs" }, query: { repo: "a/b" } });
    expect(a("#/runs?x=1&repo=bad")).toMatchObject({ page: { id: "runs" }, query: {} });
  });

  it("keeps the address for repo=all and leaves repo out of the query", () => {
    for (const role of ["admin", "user"]) {
      expect(ia.resolve(role, "#/runs?repo=all")).toMatchObject({ hash: "#/runs?repo=all", redirected: false, page: { id: "runs" }, query: {} });
      expect(ia.resolve(role, "#/runs?repo=all&owner=u1")).toMatchObject({ hash: "#/runs?repo=all&owner=u1", redirected: false, query: { owner: "u1" } });
    }
    expect(a("#/board?repo=all")).toMatchObject({ page: { id: "board" }, query: {} });
    expect(a("#/runs?repo=ALL")).toMatchObject({ page: { id: "runs" }, query: {} });
    expect(ia.resolve("user", "#/all-repos?repo=all")).toMatchObject({ hash: "#/runs", redirected: true });
  });

  it("marks exactly seven pages with scope and exports ALL_REPOS", () => {
    expect(ia.ALL_REPOS).toBe("all");
    expect(ia.PAGES.filter((p: any) => p.scope).map((p: any) => p.id).sort()).toEqual(["all-repos", "board", "board-repo", "epics", "refinement", "repos", "runs"]);
    for (const p of ia.PAGES.filter((x: any) => !["all-repos", "board", "board-repo", "epics", "refinement", "repos", "runs"].includes(x.id))) expect(p.scope, p.id).toBeUndefined();
  });

  it("gives an empty query to every address without one", () => {
    for (const p of ia.PAGES) expect(a(p.path.replace(":id", "x").replace(":name", "x")).query, p.path).toEqual({});
  });

  it("falls back as before and sends an alias on", () => {
    expect(a("#/nope?repo=a%2Fb")).toMatchObject({ hash: "#/home", reason: "unknown", query: {} });
    expect(a("#/runs/%E0%A4%A?repo=a%2Fb")).toMatchObject({ reason: "unknown" });
    expect(a("#/?repo=a%2Fb")).toMatchObject({ reason: "none" });
    expect(a("#/your-turn?owner=u1")).toMatchObject({ hash: "#/home", reason: "alias" });
  });
});

describe("the navigation lists", () => {
  it("has eight primary destinations for an admin, five for a user, and one action each", () => {
    expect(ia.MAX_PRIMARY).toBe(8);
    expect(ia.primaryFor("admin").map((p: any) => p.id)).toEqual(["home", "board", "epics", "refinement", "runs", "repos", "flows", "administration"]);
    expect(ia.primaryFor("user").map((p: any) => p.label)).toEqual(["Home", "Epics", "My runs", "My repositories", "Refinement"]);
    for (const role of ["admin", "user"]) expect(ia.resolve(role, "#/epics?repo=acme%2Fapp")).toMatchObject({ redirected: false, page: { id: "epics" }, query: { repo: "acme/app" } });
    for (const role of ["admin", "user"]) {
      const r = ia.resolve(role, "#/epics/12?repo=acme%2Fapp");
      expect(r).toMatchObject({ redirected: false, page: { id: "epic" }, arg: "12", title: "Epic #12", query: { repo: "acme/app" }, back: "#/epics?repo=acme%2Fapp" });
      expect(r.crumbs).toEqual([{ label: "Epics", href: "#/epics?repo=acme%2Fapp" }, { label: "Epic #12", href: null }]);
      expect(ia.resolve(role, "#/epics/12")).toMatchObject({ back: "#/epics", crumbs: [{ label: "Epics", href: "#/epics" }, { label: "Epic #12", href: null }] });
      expect(ia.resolve(role, "#/epics/l-abc_-")).toMatchObject({ page: { id: "epic" }, title: "Epic" });
      expect(ia.resolve(role, "#/epics/12?repo=all").back).toBe("#/epics");
    }
    for (const role of ["admin", "user"]) {
      expect(ia.resolve(role, "#/campaigns")).toMatchObject({ redirected: false, page: { id: "campaigns" } });
      const c = ia.resolve(role, "#/campaigns/abc");
      expect(c).toMatchObject({ redirected: false, page: { id: "campaign" }, arg: "abc", back: "#/campaigns" });
      expect(c.crumbs.map((x: any) => x.label)).toEqual(["Epics", "Campaigns", "Campaign"]);
    }
    expect(auth.isUserHash("#/campaigns")).toBe(true);
    expect(auth.isUserHash("#/campaigns/0b1c2d3e-0000-4000-8000-000000000000")).toBe(true);
    expect(auth.isUserHash("#/campaigns/a/b")).toBe(false);
    expect(auth.isUserHash("#/campaigns?x=1")).toBe(false);
    for (const role of ["admin", "user"]) {
      expect(ia.primaryFor(role).length).toBeLessThanOrEqual(ia.MAX_PRIMARY);
      expect(ia.actionsFor(role).map((a: any) => a.href)).toEqual(["#/start"]);
    }
    const groups = ia.primaryFor("admin").map((p: any) => p.group);
    expect(groups).toEqual([...groups].sort((a: string, b: string) => (a === b ? 0 : a === "work" ? -1 : 1)));
  });

  it("matches sidebarFor in both HTML files: the links in order, the extras with data-extra", () => {
    for (const [file, view] of [["ui/index.html", "admin"], ["ui/user/index.html", "advanced"]] as const) {
      const html = read(file);
      const from = html.indexOf('<nav id="side"');
      const side = navLinks(html.slice(from, html.indexOf("</nav>", from)));
      const { main, extra } = ia.sidebarFor(view);
      expect(side.map((l) => [l.id, l.label, l.href]), file).toEqual([...main, ...extra].map((e: any) => [e.id, e.label, e.href]));
      for (const l of side) expect(/\bdata-extra\b/.test(l.attrs), `${file} ${l.id}`).toBe(extra.some((e: any) => e.id === l.id));
    }
  });

  it("sidebarFor: the same five places in every view, the extra pages below the divider", () => {
    const main = ["Today", "Changes", "Ideas", "Releases", "Help"];
    const hrefs = ["#/home", "#/runs", "#/refinement", "#/epics", "#/help"];
    for (const view of ["simple", "advanced", "admin"]) {
      expect(ia.sidebarFor(view).main.map((e: any) => e.label)).toEqual(main);
      expect(ia.sidebarFor(view).main.map((e: any) => e.href)).toEqual(hrefs);
    }
    expect(ia.sidebarFor("simple").extra).toEqual([]);
    expect(ia.sidebarFor("advanced").extra.map((e: any) => e.label)).toEqual(["My repositories"]);
    expect(ia.sidebarFor("admin").extra.map((e: any) => e.label)).toEqual(["Board", "Repositories", "Flows", "Administration"]);
    expect(ia.sidebarFor("nonsense")).toEqual(ia.sidebarFor("advanced"));
    expect(ia.sidebarFor("__proto__")).toEqual(ia.sidebarFor("advanced"));
    // a copy: changing it changes nothing
    ia.sidebarFor("admin").main[0].label = "x";
    expect(ia.sidebarFor("admin").main[0].label).toBe("Today");
  });

  it("every sidebar link resolves without a redirect for its display, and marks itself active", () => {
    for (const [view, role] of [["simple", "user"], ["advanced", "user"], ["admin", "admin"]] as const) {
      const { main, extra } = ia.sidebarFor(view);
      for (const e of [...main, ...extra]) {
        const to = ia.resolve(role, e.href);
        expect(to.redirected, `${view} ${e.href}`).toBe(false);
        expect(to.dest ?? to.page.id, `${view} ${e.href}`).toBe(e.id);
      }
    }
    expect(ia.resolve("admin", "#/help").redirected).toBe(false);
  });

  it("lists the secondary pages of a destination", () => {
    const adm = ia.subnavFor("admin", "administration");
    expect(adm.map((l: any) => l.label)).toEqual(["Overview", "Problems", "Trends", "Watchers", "Models", "Dashboard", "Users", "All repositories", "Credentials", "AI accounts", "Audit", "Access report", "Autonomy", "Settings", "Maintenance"]);
    expect(adm.map((l: any) => l.section)).toEqual([...Array(6).fill("operations"), ...Array(7).fill("access"), "system", "system"]);
    expect(ia.subnavFor("admin", "flows").map((l: any) => l.href)).toEqual(["#/flows", "#/library"]);
    expect(ia.subnavFor("admin", "flows").every((l: any) => l.section === undefined)).toBe(true);
    expect(ia.subnavFor("admin", "repos")).toEqual([]);
    expect(ia.subnavFor("user", "repos")).toEqual([]);
    expect(ia.subnavFor("admin", "runs")).toEqual([]);
  });

  it("only uses known sections", () => {
    expect(ia.SECTIONS.map((s: any) => s.label)).toEqual(["Operations", "People and access", "System"]);
    for (const p of ia.PAGES.filter((x: any) => x.section)) expect(ia.SECTIONS.map((s: any) => s.id)).toContain(p.section);
  });
});

describe("resolve for an admin", () => {
  const r = (h: any) => ia.resolve("admin", h);

  it("keeps every page address as it is", () => {
    for (const p of ia.PAGES.filter((x: any) => x.roles.includes("admin"))) {
      const hash = p.path.replace(":id", "abc-1").replace(":name", "my-flow");
      const to = r(hash);
      expect(to.redirected, hash).toBe(false);
      expect(to.hash).toBe(hash);
      expect(to.page.id).toBe(p.id);
    }
  });

  it("sends #/your-turn to #/home", () => {
    expect(r("#/your-turn")).toMatchObject({ hash: "#/home", redirected: true, reason: "alias" });
  });

  it("sends no hash to Home", () => {
    for (const h of ["", "#", "#/", undefined]) expect(r(h), String(h)).toMatchObject({ hash: "#/home", reason: "none", redirected: true });
  });

  it("opens a run on its changes, for both roles", () => {
    for (const role of ["admin", "user"]) {
      const to = ia.resolve(role, "#/runs/r1/changes");
      expect(to).toMatchObject({ redirected: false, arg: "r1", title: "Change", back: "#/runs", dest: "runs" });
      expect(to.page.id).toBe("run-changes");
    }
  });

  it("sends an unknown hash to Home", () => {
    for (const h of ["#/nope", "#/runs/a/b", "#/runs/a/changes/x", "#/runs/r1/steps", "#/runs//changes","#/runs/%E0%A4%A", "#/runs/"]) expect(r(h), h).toMatchObject({ hash: "#/home", reason: "unknown", redirected: true });
  });

  it("knows one account's page under Users", () => {
    expect(r("#/users/u1")).toMatchObject({ hash: "#/users/u1", arg: "u1", back: "#/users", dest: "administration", title: "u1", redirected: false });
    expect(r("#/users/u1").page.id).toBe("user");
    expect(r("#/users/u1").crumbs.map((c: any) => [c.label, c.href])).toEqual([["Administration", "#/operations"], ["Users", "#/users"], ["u1", null]]);
    expect(r("#/users/a%20b").arg).toBe("a b");
    expect(ia.resolve("user", "#/users/x")).toMatchObject({ hash: "#/runs", redirected: true, reason: "unknown" });
    for (const h of ["#/users/a/b", "#/users/"]) expect(r(h), h).toMatchObject({ hash: "#/home", reason: "unknown" });
  });

  it("keeps an encoded name", () => {
    expect(r("#/flows/my%20flow")).toMatchObject({ hash: "#/flows/my%20flow", arg: "my flow", title: "my flow" });
  });

  it("builds crumbs and back", () => {
    const crumbs = (h: string) => r(h).crumbs.map((c: any) => [c.label, c.href]);
    expect(crumbs("#/runs/r1")).toEqual([["Runs", "#/runs"], ["Change", null]]);
    expect(r("#/runs/r1").back).toBe("#/runs");
    expect(crumbs("#/operations")).toEqual([["Administration", "#/operations"], ["Overview", null]]);
    expect(ia.primaryFor("admin").find((p: any) => p.id === "administration")).toMatchObject({ href: "#/operations" });
    expect(crumbs("#/users")).toEqual([["Administration", "#/operations"], ["Users", null]]);
    expect(r("#/users").back).toBeNull();
    expect(crumbs("#/all-repos")).toEqual([["Administration", "#/operations"], ["All repositories", null]]);
    expect(crumbs("#/credentials")).toEqual([["Administration", "#/operations"], ["Credentials", null]]);
    expect(crumbs("#/maintenance")).toEqual([["Administration", "#/operations"], ["Maintenance", null]]);
    expect(r("#/all-repos")).toMatchObject({ dest: "administration", redirected: false });
    expect(crumbs("#/models/ollama")).toEqual([["Administration", "#/operations"], ["Models", "#/models"], ["ollama", null]]);
    expect(r("#/models/ollama")).toMatchObject({ back: "#/models", title: "ollama", dest: "administration" });
    expect(r("#/models/ollama").page.id).toBe("model");
    expect(r("#/models/my%2Dproxy")).toMatchObject({ hash: "#/models/my%2Dproxy", arg: "my-proxy" });
    expect(crumbs("#/flows")).toEqual([]);
    expect(crumbs("#/flows/x")).toEqual([["Flows", "#/flows"], ["x", null]]);
    expect(crumbs("#/library")).toEqual([["Flows", "#/flows"], ["Library", null]]);
    expect(crumbs("#/repos")).toEqual([["Repositories", "#/repos"], ["My repositories", null]]);
    expect(crumbs("#/repos/abc-1")).toEqual([["Repositories", "#/repos"], ["My repositories", "#/repos"], ["Repository", null]]);
    expect(r("#/repos/abc-1")).toMatchObject({ page: { id: "repo" }, back: "#/repos", arg: "abc-1" });
    expect(ia.resolve("user", "#/repos/abc-1")).toMatchObject({ redirected: false, back: "#/repos" });
    expect(ia.resolve("user", "#/repos/abc-1").crumbs.map((c: any) => [c.label, c.href])).toEqual([["My repositories", "#/repos"], ["Repository", null]]);
    expect(r("#/repos/a/b")).toMatchObject({ hash: "#/home", redirected: true });
    expect(ia.PAGES.find((p: any) => p.id === "repo").scope).toBeUndefined();
    expect(r("#/runs/r1").title).toBe("Change");
    expect(r("#/runs").title).toBe("Runs");
  });

  it("builds the crumbs of a watcher and a problem, and keeps the list address", () => {
    const crumbs = (h: string) => r(h).crumbs.map((c: any) => [c.label, c.href]);
    expect(crumbs("#/watchers/w-1")).toEqual([["Administration", "#/operations"], ["Watchers", "#/watchers"], ["w-1", null]]);
    expect(r("#/watchers/w-1").back).toBe("#/watchers");
    expect(crumbs("#/problems/00000000000000a1")).toEqual([["Administration", "#/operations"], ["Problems", "#/problems"], ["00000000000000a1", null]]);
    expect(r("#/problems/00000000000000a1").back).toBe("#/problems");
    expect(r("#/problems")).toMatchObject({ hash: "#/problems", redirected: false });
    expect(r("#/problems").page.id).toBe("problems");
    expect(r("#/trends")).toMatchObject({ hash: "#/trends", redirected: false, dest: "administration" });
    expect(r("#/trends").page.id).toBe("trends");
    expect(crumbs("#/trends")).toEqual([["Administration", "#/operations"], ["Trends", null]]);
    expect(r("#/watchers/w-1").page.id).toBe("watcher");
    expect(r("#/problems/abc").page.id).toBe("problem");
  });
});

describe("resolve for a user", () => {
  const r = (h: any) => ia.resolve("user", h);

  it("agrees with isUserHash", () => {
    for (const h of ["#/home", "#/start", "#/runs", "#/runs/abc-1", "#/repos", "#/refinement", "#/refinement/s-1"]) {
      expect(auth.isUserHash(h), h).toBe(true);
      expect(r(h), h).toMatchObject({ hash: h, redirected: false });
    }
    expect(r("#/home").title).toBe("Home");
  });

  it("resolves the backlog page before the session page, for both roles", () => {
    for (const role of ["admin", "user"]) {
      const to = ia.resolve(role, "#/refinement/backlog");
      expect(to, role).toMatchObject({ hash: "#/refinement/backlog", redirected: false, title: "Backlog readiness", back: "#/refinement" });
      expect(to.page.id).toBe("refinement-backlog");
      expect(ia.resolve(role, "#/refinement/s-1").page.id).toBe("refinement-session");
    }
    expect(auth.isUserHash("#/refinement/backlog")).toBe(true);
  });

  it("accepts a query on the three pages that take one, and sends the board to My runs", () => {
    for (const h of ["#/runs?repo=a%2Fb&owner=u9", "#/refinement?owner=u1", "#/repos?x=1"]) {
      expect(auth.isUserHash(h), h).toBe(true);
      expect(r(h), h).toMatchObject({ hash: h, redirected: false });
    }
    expect(r("#/runs?repo=a%2Fb&owner=u9").query).toEqual({ repo: "a/b", owner: "u9" });
    expect(r("#/board?owner=u1")).toMatchObject({ hash: "#/runs", redirected: true });
  });

  it("sends admin pages to My runs", () => {
    for (const h of ["#/users", "#/operations", "#/your-turn", "#/board", "#/maintenance", "#/all-repos", "#/credentials", "#/ai-accounts", "#/models", "#/models/ollama"]) expect(r(h), h).toMatchObject({ hash: "#/runs", redirected: true, reason: "unknown" });
    expect(auth.isUserHash("#/models/ollama")).toBe(false);
  });

  it("sends the watcher and problem pages, and their lists, to My runs", () => {
    for (const h of ["#/watchers/w", "#/problems/abc", "#/watchers", "#/problems"]) {
      expect(r(h), h).toMatchObject({ hash: "#/runs", redirected: true });
      expect(auth.isUserHash(h), h).toBe(false);
    }
  });

  it("has no link to the admin-only pages in the user HTML", () => {
    const html = read("ui/user/index.html");
    for (const h of ["#/maintenance", "#/all-repos", "#/credentials", "#/ai-accounts", "#/operations"]) expect(html).not.toContain(h);
  });

  it("builds crumbs", () => {
    expect(r("#/runs/r1").crumbs.map((c: any) => c.label)).toEqual(["My runs", "Change"]);
    expect(r("#/repos").crumbs).toEqual([]);
  });
});

describe("the data", () => {
  it("is consistent", () => {
    const ids = ia.PAGES.map((p: any) => p.id);
    const paths = ia.PAGES.map((p: any) => p.path);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(paths).size).toBe(paths.length);
    const areas = ia.AREAS.map((a: any) => a.id);
    for (const p of ia.PAGES) {
      expect(areas, p.id).toContain(p.area);
      if (p.parent) expect(ids, p.id).toContain(p.parent);
      if (p.dest) expect(ia.DESTINATIONS.map((d: any) => d.id), p.id).toContain(p.dest);
      expect(p.path.split(":").length - 1).toBeLessThanOrEqual(1);
    }
    for (const d of ia.DESTINATIONS) expect(ids).toContain(d.landing);
    for (const a of ia.ALIASES) {
      const to = ia.resolve("admin", a.to);
      expect(to.reason).toBeNull();
    }
  });

  it("opens the Ask for a change page (#/change/<id>) on the admin display too, so a plan made at #/start can open", () => {
    const to = ia.resolve("admin", "#/change/x");
    expect(to.reason).toBeNull();
    expect(to.page.id).toBe("change");
    expect(ia.resolve("user", "#/change/x").page.id).toBe("change");
  });

  it("resolves every page address the server writes", () => {
    const found = new Set<string>();
    for (const f of files("src")) for (const m of read(f).matchAll(/#\/[a-z][a-z-]*/g)) found.add(m[0]);
    expect(found.size).toBeGreaterThan(0);
    // the set-password link is read by the sign-in screen (ui/auth.js) before any page exists; the command line prints it for an admin to pass on
    found.delete("#/set-password");
    for (const h of found) {
      // #/help and #/start-guide are pages of the user display only; #/change needs a project id (#/change/<id>)
      const user = h === "#/help" || h === "#/start-guide" || h === "#/change";
      const to = ia.resolve(user ? "user" : "admin", h === "#/change" ? "#/change/x" : h);
      expect([null, "alias"], h).toContain(to.reason);
    }
  });
});

describe("the grouped shell", () => {
  it("GROUPS cover every group of the destinations", () => {
    const ids = ia.GROUPS.map((g: any) => g.id);
    for (const d of ia.DESTINATIONS) expect(ids, d.id).toContain(d.group);
  });

  it("the sidebar has one divider and no group headings", () => {
    for (const file of ["ui/index.html", "ui/user/index.html"]) {
      const html = read(file);
      expect(html.match(/class="side-divider"/g)?.length, file).toBe(1);
      expect(html, file).not.toContain("side-head");
    }
  });

  it("the top bar has exactly one navigation link: + New change, the primary button", () => {
    for (const file of ["ui/index.html", "ui/user/index.html"]) {
      const html = read(file);
      const top = html.slice(html.indexOf('<header class="top"'), html.indexOf("</header>"));
      expect([...top.matchAll(/<a [^>]*data-nav="([\w-]+)"[^>]*>([^<]*)</g)].map((m) => [m[1], m[2]]), file).toEqual([["start", ia.NEW_CHANGE.label]]);
      expect(top, file).toContain(`<a href="${ia.NEW_CHANGE.href}" data-nav="start" class="btn primary">`);
      // the Paused flag, Search and Ask come before the button
      expect(top.indexOf('id="busy-flag"'), file).toBeLessThan(top.indexOf('id="search-btn"'));
      expect(top.indexOf('id="search-btn"'), file).toBeLessThan(top.indexOf('id="ask-scf"'));
      expect(top.indexOf('id="ask-scf"'), file).toBeLessThan(top.indexOf('data-nav="start"'));
      // the switches are in the account menu, not in the top bar
      expect(top.slice(0, top.indexOf('<details id="account"')), file).not.toMatch(/id="(view|busy)-switch"/);
    }
  });
});

describe("commandsFor", () => {
  const keys = (list: any[]) => list.filter((c) => c.key).map((c) => c.key).sort();

  it("lists every primary and secondary page of an admin, in the order of PAGES", () => {
    const { goTo } = ia.commandsFor("admin");
    const shown = ia.PAGES.filter((p: any) => p.roles.includes("admin") && (p.nav === "primary" || p.nav === "secondary"));
    expect(goTo.map((c: any) => c.id)).toEqual(shown.map((p: any) => p.id));
    expect(goTo.length).toBeGreaterThanOrEqual(16);
    const order = ia.PAGES.map((p: any) => p.id);
    const at = goTo.map((c: any) => order.indexOf(c.id));
    expect(at).toEqual([...at].sort((a: number, b: number) => a - b));
    expect(goTo.find((c: any) => c.id === "users")).toMatchObject({ label: "Users", hint: "Administration", href: "#/users" });
  });

  it("gives the admin the g keys h b e r p f a, and s on Start work", () => {
    const { goTo, actions } = ia.commandsFor("admin");
    expect(keys(goTo)).toEqual(["a", "b", "e", "f", "h", "p", "r"]);
    expect(actions.find((a: any) => a.id === "start")).toMatchObject({ key: "s", href: "#/start", intent: null });
  });

  it("gives a user four pages and two actions, without board, flows or users", () => {
    const { goTo, actions } = ia.commandsFor("user");
    expect(goTo.map((c: any) => c.label)).toEqual(["Home", "Setup check", "Claude and Codex", "Get started", "Help", "Epics", "Campaigns", "Refinement", "My runs", "My repositories"]);
    expect(actions.map((a: any) => a.label)).toEqual(["Start work", "New refinement session"]);
    expect(actions[1]).toMatchObject({ href: "#/refinement", intent: "refinement", key: null });
  });

  it("has the Claude and Codex page for both roles, with no sub-navigation on Home", () => {
    for (const role of ["admin", "user"]) {
      expect(ia.resolve(role, "#/agents")).toMatchObject({ page: { id: "agents" }, title: "Claude and Codex", redirected: false });
      expect(ia.subnavFor(role, "home")).toEqual([]);
    }
    expect(auth.isUserHash("#/agents")).toBe(true);
  });

  it("has the Setup check page for both roles, with Home as its parent and no sub-navigation", () => {
    for (const role of ["admin", "user"]) {
      const r = ia.resolve(role, "#/setup");
      expect(r.redirected).toBe(false);
      expect(r.crumbs.map((c: any) => c.label)).toEqual(["Home", "Setup check"]);
      expect(ia.subnavFor(role, "home")).toEqual([]);
    }
    expect(auth.isUserHash("#/setup")).toBe(true);
    expect(auth.isUserHash("#/help")).toBe(true);
    expect(ia.resolve("user", "#/help")).toMatchObject({ page: { id: "help" }, title: "Help", crumbs: [], redirected: false });
    expect(ia.resolve("admin", "#/help")).toMatchObject({ page: { id: "help" }, title: "Help", hash: "#/help", redirected: false });
    expect(auth.isUserHash("#/setup?need=node")).toBe(true);
  });

  it("has no New refinement session in a preview", () => {
    for (const role of ["admin", "user"]) {
      expect(ia.commandsFor(role, { preview: true }).actions.map((a: any) => a.id)).toEqual(["start"]);
      expect(ia.commandsFor(role).actions.map((a: any) => a.id)).toEqual(["start", "new-refinement"]);
    }
  });

  it("only has addresses that resolve for the role without a redirect", () => {
    for (const role of ["admin", "user"]) {
      const { goTo, actions } = ia.commandsFor(role);
      for (const c of [...goTo, ...actions]) {
        const to = ia.resolve(role, c.href);
        expect(to.redirected, `${role} ${c.href}`).toBe(false);
        expect(to.hash).toBe(c.href);
      }
    }
  });

  it("uses page ids in GO_KEYS and PALETTE_ACTIONS, and every letter once", () => {
    const ids = ia.PAGES.map((p: any) => p.id);
    for (const id of Object.keys(ia.GO_KEYS)) expect(ids, id).toContain(id);
    for (const a of ia.PALETTE_ACTIONS) expect(ids, a.id).toContain(a.page);
    const letters = Object.values(ia.GO_KEYS) as string[];
    expect(new Set(letters).size).toBe(letters.length);
  });
});
