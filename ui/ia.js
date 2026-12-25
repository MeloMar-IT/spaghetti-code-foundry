// The information architecture: which pages exist, where they live in the navigation, and how an address
// resolves. No imports, so both displays and the tests can load it.

export const MAX_PRIMARY = 8;
// "all" in `?repo=` means the unfiltered list; resolve() removes it, so pages never see it.
export const ALL_REPOS = "all";
export const FALLBACK = { admin: "#/home", user: "#/runs" };

export const AREAS = [
  { id: "home", label: "Home" },
  { id: "work", label: "Work" },
  { id: "runs", label: "Runs" },
  { id: "repositories", label: "Repositories" },
  { id: "build", label: "Build" },
  { id: "administration", label: "Administration" },
];

const A = ["admin"];
const AU = ["admin", "user"];

// nav: "primary" | "secondary" | "action" | "detail". dest: destination id, null for the Start work action.
// section: id from SECTIONS, optional (administration pages only). scope: true = the page follows the repository context.
const adminPage = (id, title, section) => ({ id, path: `#/${id}`, title, area: "administration", dest: "administration", parent: null, nav: "secondary", label: { admin: title }, roles: A, section });
export const PAGES = [
  { id: "home", path: "#/home", title: "Home", area: "home", dest: "home", parent: null, nav: "primary", label: { admin: "Home", user: "Home" }, roles: AU },
  { id: "setup", path: "#/setup", title: "Setup check", area: "home", dest: "home", parent: null, nav: "secondary", label: { admin: "Setup check", user: "Setup check" }, roles: AU },
  { id: "agents", path: "#/agents", title: "Claude and Codex", area: "home", dest: null, parent: null, nav: "secondary", label: { admin: "Claude and Codex", user: "Claude and Codex" }, roles: AU },
  { id: "start-guide", path: "#/start-guide", title: "Get started", area: "home", dest: null, parent: null, nav: "secondary", label: { user: "Get started" }, roles: ["user"] },
  { id: "help", path: "#/help", title: "Help", area: "home", dest: null, parent: null, nav: "secondary", label: { admin: "Help", user: "Help" }, roles: AU },
  { id: "change", path: "#/change/:id", title: "Ask for a change", area: "home", dest: null, parent: null, nav: "detail", label: {}, roles: AU },
  { id: "board", path: "#/board", title: "Board", area: "work", dest: "board", parent: null, nav: "primary", label: { admin: "Board" }, roles: A, scope: true },
  { id: "board-repo", path: "#/board/:id", title: "Board", area: "work", dest: "board", parent: "board", nav: "detail", label: {}, roles: A, scope: true },
  { id: "epics", path: "#/epics", title: "Epics", area: "work", dest: "epics", parent: null, nav: "primary", label: { admin: "Epics", user: "Epics" }, roles: AU, scope: true },
  { id: "epic", path: "#/epics/:id", title: (id) => (/^\d+$/.test(id ?? "") ? `Epic #${id}` : "Epic"), area: "work", dest: "epics", parent: "epics", nav: "detail", label: {}, roles: AU, keepRepo: true },
  { id: "campaigns", path: "#/campaigns", title: "Campaigns", area: "work", dest: "epics", parent: null, nav: "secondary", label: { admin: "Campaigns", user: "Campaigns" }, roles: AU },
  { id: "campaign", path: "#/campaigns/:id", title: "Campaign", area: "work", dest: "epics", parent: "campaigns", nav: "detail", label: {}, roles: AU },
  { id: "refinement", path: "#/refinement", title: "Refinement", area: "work", dest: "refinement", parent: null, nav: "primary", label: { admin: "Refinement", user: "Refinement" }, roles: AU, scope: true },
  { id: "refinement-backlog", path: "#/refinement/backlog", title: "Backlog readiness", area: "work", dest: "refinement", parent: "refinement", nav: "detail", label: {}, roles: AU },
  { id: "refinement-session", path: "#/refinement/:id", title: "Refinement session", area: "work", dest: "refinement", parent: "refinement", nav: "detail", label: {}, roles: AU },
  { id: "start", path: "#/start", title: "Start work", area: "work", dest: null, parent: null, nav: "action", label: { admin: "Start work", user: "Start work" }, roles: AU },
  { id: "runs", path: "#/runs", title: "Runs", area: "runs", dest: "runs", parent: null, nav: "primary", label: { admin: "Runs", user: "My runs" }, roles: AU, scope: true },
  { id: "run", path: "#/runs/:id", title: "Change", named: true, area: "runs", dest: "runs", parent: "runs", nav: "detail", label: {}, roles: AU },
  { id: "run-changes", path: "#/runs/:id/changes", title: "Change", named: true, area: "runs", dest: "runs", parent: "runs", nav: "detail", label: {}, roles: AU },
  { id: "repos", path: "#/repos", title: "My repositories", area: "repositories", dest: "repos", parent: null, nav: "secondary", label: { admin: "My repositories", user: "My repositories" }, roles: AU, scope: true },
  { id: "repo", path: "#/repos/:id", title: "Repository", area: "repositories", dest: "repos", parent: "repos", nav: "detail", label: {}, roles: AU },
  { id: "product-faults", path: "#/product-faults", title: "Product faults", area: "repositories", dest: "repos", parent: "repos", nav: "detail", label: {}, roles: AU },
  { id: "product-fault", path: "#/product-faults/:id", title: "Product fault", area: "repositories", dest: "repos", parent: "product-faults", nav: "detail", label: {}, roles: AU },
  { id: "flows", path: "#/flows", title: "Flows", area: "build", dest: "flows", parent: null, nav: "secondary", label: { admin: "Flows" }, roles: A },
  { id: "flow", path: "#/flows/:name", title: (name) => name, area: "build", dest: "flows", parent: "flows", nav: "detail", label: {}, roles: A },
  { id: "new-flow", path: "#/new", title: "New flow", area: "build", dest: "flows", parent: "flows", nav: "detail", label: {}, roles: A },
  { id: "library", path: "#/library", title: "Library", area: "build", dest: "flows", parent: null, nav: "secondary", label: { admin: "Library" }, roles: A },
  adminPage("operations", "Overview", "operations"),
  adminPage("problems", "Problems", "operations"),
  adminPage("trends", "Trends", "operations"),
  adminPage("watchers", "Watchers", "operations"),
  { id: "problem", path: "#/problems/:id", title: (id) => id, area: "administration", dest: "administration", parent: "problems", nav: "detail", label: {}, roles: A },
  { id: "watcher", path: "#/watchers/:id", title: (id) => id, area: "administration", dest: "administration", parent: "watchers", nav: "detail", label: {}, roles: A },
  adminPage("models", "Models", "operations"),
  { id: "model", path: "#/models/:name", title: (name) => name, area: "administration", dest: "administration", parent: "models", nav: "detail", label: {}, roles: A },
  adminPage("dashboard", "Dashboard", "operations"),
  adminPage("users", "Users", "access"),
  { id: "user", path: "#/users/:id", title: (id) => id, area: "administration", dest: "administration", parent: "users", nav: "detail", label: {}, roles: A },
  { ...adminPage("all-repos", "All repositories", "access"), scope: true },
  adminPage("credentials", "Credentials", "access"),
  adminPage("ai-accounts", "AI accounts", "access"),
  adminPage("audit", "Audit", "access"),
  adminPage("access-report", "Access report", "access"),
  adminPage("autonomy", "Autonomy", "access"),
  adminPage("settings", "Settings", "system"),
  adminPage("maintenance", "Maintenance", "system"),
];

// group "work" = daily work; "setup" = configuration, drawn smaller and apart.
export const DESTINATIONS = [
  { id: "home", label: { admin: "Home", user: "Home" }, landing: "home", group: "work", roles: AU },
  { id: "board", label: { admin: "Board" }, landing: "board", group: "work", roles: A },
  { id: "epics", label: { admin: "Epics", user: "Epics" }, landing: "epics", group: "work", roles: AU },
  { id: "refinement", label: { admin: "Refinement", user: "Refinement" }, landing: "refinement", group: "work", roles: AU, rank: { user: 9 } },
  { id: "runs", label: { admin: "Runs", user: "My runs" }, landing: "runs", group: "work", roles: AU },
  { id: "repos", label: { admin: "Repositories", user: "My repositories" }, landing: "repos", group: "work", roles: AU },
  { id: "flows", label: { admin: "Flows" }, landing: "flows", group: "setup", roles: A },
  { id: "administration", label: { admin: "Administration" }, landing: "operations", group: "setup", roles: A },
];

/** The places every view shows in the sidebar, in order. The ids are destination ids (or the page id for Help), so the active link is marked. */
export const SIDEBAR_MAIN = [
  { id: "home", label: "Today", href: "#/home" },
  { id: "runs", label: "Changes", href: "#/runs" },
  { id: "refinement", label: "Ideas", href: "#/refinement" },
  { id: "epics", label: "Releases", href: "#/epics" },
  { id: "help", label: "Help", href: "#/help" },
];

/** The extra pages below the divider, by view. Simple has none. */
export const SIDEBAR_EXTRA = {
  simple: [],
  advanced: [{ id: "repos", label: "My repositories", href: "#/repos" }],
  admin: [
    { id: "board", label: "Board", href: "#/board" },
    { id: "repos", label: "Repositories", href: "#/repos" },
    { id: "flows", label: "Flows", href: "#/flows" },
    { id: "administration", label: "Administration", href: "#/operations" },
  ],
};

/** The one primary button of the top bar. */
export const NEW_CHANGE = { id: "start", label: "+ New change", href: "#/start" };

/** The sidebar of a view: the shared places, then the extra pages below the divider. An unknown view gets Advanced. */
export function sidebarFor(view) {
  const extra = Object.hasOwn(SIDEBAR_EXTRA, view) ? SIDEBAR_EXTRA[view] : SIDEBAR_EXTRA.advanced;
  return { main: SIDEBAR_MAIN.map((e) => ({ ...e })), extra: extra.map((e) => ({ ...e })) };
}

/** The groups of the sidebar, in order. */
export const GROUPS = [{ id: "work", label: "Work" }, { id: "setup", label: "Setup" }];

/** The labelled sections of the Administration secondary row, in order. */
export const SECTIONS = [{ id: "operations", label: "Operations" }, { id: "access", label: "People and access" }, { id: "system", label: "System" }];

export const ALIASES = [{ from: "#/your-turn", to: "#/home", roles: A }];

const forRole = (role) => (x) => x.roles.includes(role);
const pageById = (id) => PAGES.find((p) => p.id === id);
const destById = (id) => DESTINATIONS.find((d) => d.id === id);
const labelOf = (p, role) => p.label[role] ?? p.title;
const patternOf = (p) => p.path.split("/");

/** Primary destinations of a role, in order (daily work first, setup last). */
export function primaryFor(role) {
  const rank = (d) => d.rank?.[role] ?? DESTINATIONS.indexOf(d);
  return DESTINATIONS.filter(forRole(role)).sort((a, b) => rank(a) - rank(b)).map((d) => ({ id: d.id, label: d.label[role], href: pageById(d.landing).path, group: d.group }));
}

/** The action buttons of a role (Start work). */
export function actionsFor(role) {
  return PAGES.filter((p) => p.nav === "action" && forRole(role)(p)).map((p) => ({ id: p.id, label: labelOf(p, role), href: p.path }));
}

/** The secondary pages of a destination; [] when there are fewer than two. */
export function subnavFor(role, destId) {
  const list = PAGES.filter((p) => p.nav === "secondary" && p.dest === destId && forRole(role)(p));
  return list.length < 2 ? [] : list.map((p) => ({ id: p.id, label: labelOf(p, role), href: p.path, ...(p.section ? { section: p.section } : {}) }));
}

// The pages that plugins added (#787): set once after sign-in from GET /api/plugins/ui, which lists only what the caller's role may see.
let pluginPages = [];
const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PLUGIN_PAGE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The id of the sidebar link and page of a plugin page. */
export const pluginPageId = (plugin, id) => `plugin-${plugin}-${id}`;

/** Replaces the plugin pages with `list` ({ plugin, id, title, module }); an entry that is not valid is dropped. Without plugins: `setPluginPages([])`. */
export function setPluginPages(list) {
  pluginPages = (Array.isArray(list) ? list : [])
    .filter((p) => p && PLUGIN_NAME.test(p.plugin ?? "") && PLUGIN_PAGE.test(p.id ?? "") && typeof p.title === "string" && p.title.trim() !== "" && typeof p.module === "string" && p.module.startsWith("/plugins/"))
    .map((p) => ({
      id: pluginPageId(p.plugin, p.id), path: `#/plugins/${p.plugin}/${p.id}`, title: p.title, area: "plugins", dest: null, parent: null, nav: "plugin",
      label: { admin: p.title, user: p.title }, roles: AU, plugin: p.plugin, pageId: p.id, module: p.module,
    }));
}

/** True when the plugin page is registered (the server listed it for this role). */
export const hasPluginPage = (plugin, id) => pluginPages.some((p) => p.id === pluginPageId(plugin, id));

function match(role, parts) {
  // "#/plugins/<name>/<id>" has four parts. The server listed these pages for the role already.
  if (parts[1] === "plugins") {
    const page = parts.length === 4 ? pluginPages.find((p) => p.path === parts.join("/")) : undefined;
    return page ? { page, arg: undefined } : null;
  }
  const section = parts[1];
  for (const p of PAGES) {
    if (!forRole(role)(p)) continue;
    const pat = patternOf(p);
    if (pat[1] !== section) continue;
    // A fixed last part ("#/refinement/backlog") is listed before the pattern with a variable part, so it wins.
    if (pat.length === parts.length && pat.every((x, i) => i < 2 || x.startsWith(":") || x === parts[i])) return { page: p, arg: parts[2] };
  }
  return null;
}

function describe(role, page, arg, hash, reason) {
  const dest = page.dest ? destById(page.dest) : null;
  const crumbs = [];
  if (dest) {
    const landing = pageById(dest.landing);
    crumbs.push({ label: dest.label[role] ?? dest.label.admin, href: landing.path });
    const own = page.nav === "detail" && page.parent ? pageById(page.parent) : page;
    if (labelOf(own, role) !== crumbs[0].label) crumbs.push({ label: labelOf(own, role), href: own.path });
  } else {
    crumbs.push({ label: labelOf(page, role), href: page.path });
  }
  const name = typeof page.title === "function" ? page.title(arg) : page.title;
  if (page.nav === "detail") crumbs.push({ label: name, href: null });
  else crumbs[crumbs.length - 1].href = null;
  const title = page.nav === "detail" || typeof page.title === "function" ? name : labelOf(page, role);
  return {
    page, arg, hash, redirected: reason !== null, reason, dest: page.dest, title,
    crumbs: crumbs.length > 1 ? crumbs : [],
    back: page.nav === "detail" && page.parent ? pageById(page.parent).path : null,
  };
}

const REPO_OK = /^[\w.-]+\/[\w.-]+$/;
const OWNER_OK = /^[\w-]+$/;
const VALID = { repo: (v) => v === ALL_REPOS || (v.length <= 200 && REPO_OK.test(v)), owner: (v) => v.length <= 64 && OWNER_OK.test(v),
  view: (v) => v === "simple",
  // the list a Today counter opens on the Simple Home (see GROUPS in runs-filter.js)
  list: (v) => ["waiting", "building", "check", "ready", "published-week", "finished", "finished-today"].includes(v),
  method: (v) => ["none", "github-token", "https-token", "ssh-deploy-key", "github-app"].includes(v) };

/** Splits an address into its path and the text after the first "?" ("" when there is none). */
export function splitHash(hash) {
  const text = typeof hash === "string" ? hash : "";
  const i = text.indexOf("?");
  return i < 0 ? { path: text, query: "" } : { path: text.slice(0, i), query: text.slice(i + 1) };
}

/** The known filters of a query text (`repo` is "owner/name" or "all";"?repo=…&owner=…", with or without the "?"): { repo?, owner?, method?, view? }. Anything else is dropped. */
export function parseQuery(text) {
  const out = {};
  const raw = typeof text === "string" ? text.replace(/^\?/, "") : "";
  for (const part of raw.split("&")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const key = part.slice(0, i);
    if (!Object.hasOwn(VALID, key) || Object.hasOwn(out, key)) continue;
    let value;
    try {
      value = decodeURIComponent(part.slice(i + 1));
    } catch {
      continue;
    }
    if (VALID[key](value)) out[key] = value;
  }
  return out;
}

/** Resolves an address for a role to the page to draw. The data above is the source of truth; the document that describes it is still to be written. */
export function resolve(role, hash) {
  const fallback = (reason) => {
    const to = FALLBACK[role];
    const r = resolve(role, to);
    return { ...r, hash: to, redirected: true, reason };
  };
  if (typeof hash !== "string") return fallback("none");
  const { path, query } = splitHash(hash);
  if (path === "" || path === "#" || path === "#/") return fallback("none");
  let parts;
  try {
    parts = path.split("/").map(decodeURIComponent);
  } catch {
    return fallback("unknown");
  }
  // "#/runs/<id>/changes" has four parts too.
  if (parts.length > (parts[1] === "plugins" || parts[1] === "runs" ? 4 : 3) || parts.slice(2).includes("")) return fallback("unknown");
  const alias = ALIASES.find((a) => a.from === path && a.roles.includes(role));
  if (alias) return { ...resolve(role, alias.to), hash: alias.to, redirected: true, reason: "alias" };
  const m = match(role, parts);
  if (!m) return fallback("unknown");
  const q = parseQuery(query);
  if (q.repo === ALL_REPOS) delete q.repo; // "all" is the unfiltered list: pages never see it
  const d = describe(role, m.page, m.arg, hash, null);
  // A detail page of one repository (`keepRepo`) leads back to its list with the same repository.
  if (m.page.keepRepo && q.repo) {
    const up = pageById(m.page.parent).path;
    const to = `${up}?repo=${encodeURIComponent(q.repo)}`;
    d.back = to;
    d.crumbs = d.crumbs.map((c) => (c.href === up ? { ...c, href: to } : c));
  }
  return { ...d, query: q };
}

/** The letter after `g` for a page ("g r" goes to Runs). Only the pages a role has are offered. */
export const GO_KEYS = { home: "h", board: "b", refinement: "e", runs: "r", repos: "p", flows: "f", users: "a", start: "s" };

/** Actions of the command palette. They only open things: `page` is where they lead, `intent` is set when the page does something on arrival. */
export const PALETTE_ACTIONS = [
  { id: "start", page: "start" },
  { id: "new-refinement", page: "refinement", label: "New refinement session", intent: true, preview: false },
];

const command = (p, role, extra = {}) => ({
  id: p.id, label: labelOf(p, role), href: p.path, hint: AREAS.find((a) => a.id === p.area)?.label ?? "", key: GO_KEYS[p.id] ?? null, intent: null, ...extra,
});

/** The pages ("goTo") and actions a role can reach from the palette. A preview has no action that would change something. */
export function commandsFor(role, { preview = false } = {}) {
  const goTo = PAGES.filter((p) => forRole(role)(p) && (p.nav === "primary" || p.nav === "secondary")).map((p) => command(p, role));
  const actions = PALETTE_ACTIONS.filter((a) => !(preview && a.preview === false))
    .map((a) => ({ a, p: pageById(a.page) }))
    .filter(({ p }) => forRole(role)(p))
    .map(({ a, p }) => command(p, role, { id: a.id, label: a.label ?? labelOf(p, role), key: a.intent ? null : GO_KEYS[a.id] ?? null, intent: a.intent ? a.page : null }));
  return { goTo, actions };
}
