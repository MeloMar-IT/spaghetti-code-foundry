import { api } from "./api.js";
import { plainServerText } from "./change-words.js";
import { h, mount, timeAgo } from "./dom.js";
import { environmentsPart } from "./environments.js";
import { splitHash } from "./filters.js";
import { card } from "./kit/display.js";
import { pageHeader, statusSummary } from "./kit/product.js";
import { integrationBlock, integrationOf } from "./integration.js";
import { statusPill } from "./icons.js";
import { attentionSemantic, connectionSemantic, repoAttention, repoName } from "./repo-status.js";
import {
  appBlock, connectionLines, connectionStatus, fillRuns, installLink, keyBlock, loadActiveRuns, loadFailed,
  newKey, readyView, remove, repoDialog, repoWebUrl, test,
} from "./repos.js";
import { outcomesSection } from "./outcomes.js";
import { productFaultsPart } from "./product-fault.js";
import { SAFE, safePointsPart } from "./safe-points.js";
import { errorState, explainError, loadingState, staleNote } from "./states.js";

export const NO_REPO = "No such repository.";

const BACK = { label: "My repositories", href: "#/repos" };

// Each render gets a number; an answer for an older render, or that arrives after the person left the page, is dropped.
let generation = 0;

const onRepo = (id) => {
  if (typeof location === "undefined") return true;
  try {
    const parts = splitHash(location.hash).path.split("/");
    return parts.length === 3 && parts[1] === "repos" && decodeURIComponent(parts[2] ?? "") === id;
  } catch {
    return false;
  }
};

const failedTest = (ctx) => !!ctx.testError || (ctx.repo.connection && !ctx.repo.connection.ok);

const pill = (att) => statusPill(attentionSemantic(att.level), att.text, att.level === "ok" ? "ok" : att.level === "warn" ? "locked" : "fail");

const testButton = (ctx, focus) =>
  h("button", { "data-action": "test", "data-focus": focus, onClick: ctx.act.test }, failedTest(ctx) ? "Test again" : "Test connection");

const authButton = (ctx, focus) =>
  h("button", { "data-action": "auth", "data-focus": focus, onClick: ctx.act.auth }, "Change authentication");

function nextAction(ctx) {
  const { att, readOnly, options, repo } = ctx;
  if (!att.action) return att.level === "ok" ? "Nothing to do" : (att.detail ?? att.text);
  if (readOnly) return att.text;
  if (att.action === "auth") return ctx.foreign ? att.text : authButton(ctx, `next-${repo.id}`);
  if (att.action === "install") return installLink(options) ?? testButton(ctx, `next-${repo.id}`);
  return testButton(ctx, `next-${repo.id}`);
}

export const REVIEW_FLOW = "repo-review";

/** The "Review this repository" button: shown once `api.flows()` lists the review flow; a failed call leaves it out. */
function reviewPart(ctx) {
  const el = h("span", {});
  Promise.resolve().then(() => api.flows()).then((list) => {
    if (!Array.isArray(list) || !list.some((f) => f?.name === REVIEW_FLOW)) return;
    const btn = h("button", { "data-action": "review", onClick: ctx.act.review }, "Review this repository");
    btn.disabled = ctx.busy();
    mount(el, btn);
  }, () => {});
  return { el };
}

function overview(ctx) {
  const { repo, att, readOnly, runs } = ctx;
  const webUrl = repoWebUrl(repo.url);
  const name = repoName(repo);
  const count = h("span", { "data-runs": repo.id });
  fillRuns(count, runs, repo);
  const gh = readOnly ? "" : githubOf(repo.url);
  const added = repo.added ? new Date(repo.added) : null;
  const items = [
    { label: "Name", value: webUrl ? h("a", { class: "repo-link", href: webUrl, target: "_blank", rel: "noopener noreferrer" }, name) : name },
    { label: "Address", value: h("span", { class: "mono" }, repo.url) },
    { label: "State", value: h("span", {}, pill(att), att.detail ? [" ", h("span", { class: "muted" }, att.detail)] : null) },
    { label: "Next action", value: nextAction(ctx) },
    { label: "Active runs", value: count },
    { label: "Added", value: added && !Number.isNaN(added.getTime()) ? added.toLocaleDateString() : "—" },
    // The level comes with the record. It does not import the admin page: a user's display must not load admin modules.
    typeof repo.autonomy === "string" && repo.autonomy ? {
      label: "Autonomy level",
      value: h("span", {}, h("span", { class: "mono" }, repo.autonomy), " ",
        ctx.viewerAdmin ? h("a", { href: "#/autonomy" }, "Change it on the Autonomy page") : h("span", { class: "muted" }, "Only an admin can change it.")),
    } : null,
  ].filter(Boolean);
  return [
    statusSummary({ label: "Overview", items }),
    readOnly ? null : h("div", { class: "row" },
      h("button", { "data-action": "ready", onClick: ctx.act.ready }, "Definition of Ready"),
      gh ? ctx.part(`review:${gh}`, () => reviewPart(ctx)).el : null),
  ];
}

function connection(ctx) {
  const { repo, admin, readOnly, options } = ctx;
  const c = repo.connection;
  const items = integrationBlock(integrationOf(repo, { admin, options }));
  const appGone = options && options.githubApp?.available !== true;
  return [
    statusSummary({ label: "Connection", items }),
    repo.method === "ssh-deploy-key" && repo.publicKey ? keyBlock(repo, { copy: !readOnly }) : null,
    repo.method === "github-app" && (!readOnly || appGone) ? appBlock(options) : null,
    h("div", { class: "field mt-6" },
      h("strong", {}, "Last test"),
      h("div", {},
        statusPill(connectionSemantic(c), connectionStatus(repo), c ? (c.ok ? "ok" : "fail") : ""),
        c ? [" ", h("span", { class: "muted", title: new Date(c.at).toLocaleString() }, `tested ${timeAgo(c.at)}`)] : null),
      connectionLines(repo, { all: true }).map((l) => h("div", { class: l.ok ? "status ok" : "status bad" }, l.text)),
      ctx.testError ? h("div", { class: "status bad" }, ctx.testError) : null),
    readOnly ? null : h("div", { class: "row" }, testButton(ctx), ctx.foreign ? null : authButton(ctx, `auth-${repo.id}`)),
  ];
}

function danger(ctx) {
  const { repo, readOnly } = ctx;
  const deployKey = repo.method === "ssh-deploy-key";
  if (readOnly) {
    return h("p", { class: "muted" }, deployKey ? "Generate a new key and Remove are not available in a read-only view." : "Remove is not available in a read-only view.");
  }
  if (ctx.foreign) return h("p", { class: "muted" }, "Only the owner can remove this repository or generate a new key.");
  return h("div", { class: "row" },
    deployKey ? h("button", { class: "danger", "data-action": "newKey", onClick: ctx.act.newKey }, "Generate a new key") : null,
    h("button", { class: "danger", "data-action": "remove", onClick: ctx.act.remove }, "Remove"));
}

/** The `keys` of `old` that it has, as a new object; `{}` when `old` is not a non-null object. */
export function keptFields(old, keys) {
  if (old === null || typeof old !== "object") return {};
  return Object.fromEntries((keys ?? []).filter((k) => k in old).map((k) => [k, old[k]]));
}

/** The lower-case GitHub "owner/name" of an address, read like the server does (https, ssh, "git@host:path", "owner/name"; repeated ".git" dropped); "" for another host. */
export function githubOf(url) {
  const t = String(url ?? "").trim();
  let host;
  let path;
  const schemed = /^(?:https|ssh):\/\/(?:[^@/:]+@)?([^/:@]+)(?::\d+)?\/(.+)$/i.exec(t);
  const scp = /^git@([^\s:/@]+):\/?(.+)$/i.exec(t);
  if (schemed) [, host, path] = schemed;
  else if (scp) [, host, path] = scp;
  else if (/^[^\s/:@]+\/[^\s/:@]+$/.test(t)) [host, path] = ["github.com", t];
  if (!host || host.toLowerCase() !== "github.com") return "";
  path = path.replace(/\/$/, "");
  while (path.length > 4 && /\.git$/i.test(path) && !/\/\.git$/i.test(path)) path = path.slice(0, -4);
  path = path.toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/.test(path) && !path.endsWith("/.") && !path.endsWith("/..") && path !== "owner/repo" ? path : "";
}

const outcomesNote = (what, e, retry) =>
  errorState(explainError(e, { what: `Could not load ${what}.`, safe: "The rest of the page is shown." }), { onRetry: retry });

function outcomes(ctx) {
  const name = githubOf(ctx.repo.url);
  if (!name) return h("p", { class: "muted" }, "Outcomes are measured for GitHub repositories only.");
  return ctx.part(`outcomes:${name}`, () => outcomesSection({ load: api.outcomes, note: outcomesNote, repo: name, admin: ctx.viewerAdmin, embedded: true })).el;
}

function productFaults(ctx) {
  const name = githubOf(ctx.repo.url);
  if (!name) return h("p", { class: "muted" }, "Product faults are reported for GitHub repositories only.");
  return ctx.part(`faults:${name}`, () => productFaultsPart(name, { note: outcomesNote })).el;
}

/** The only address linked in the Preview section: the preview of this computer. */
const PREVIEW_URL = /^http:\/\/127\.0\.0\.1:\d{1,5}\/$/;

/** The Preview section: the state, the version, the address and the output (redacted by the server), all as text. */
function previewPart(id) {
  const el = h("div", {});
  let loads = 0;
  const draw = (v) => {
    if (!v?.version) {
      mount(el, h("p", { class: "muted" }, "No preview is running."), h("button", { type: "button", onClick: reload }, "Read again"));
      return;
    }
    const stateWord = String(v.state || "unknown");
    const stateOf = v.state === "ready" ? ["success", "ok"] : v.state === "failed" ? ["danger", "fail"] : ["neutral", ""];
    const url = typeof v.url === "string" && PREVIEW_URL.test(v.url)
      ? h("a", { href: v.url, target: "_blank", rel: "noopener noreferrer" }, v.url)
      : "—";
    const items = [
      { label: "State", value: statusPill(stateOf[0], stateWord, stateOf[1]) },
      { label: "Version", value: v.version === "checking" && v.runId ? `checking (run ${v.runId})` : String(v.version) },
      v.reason ? { label: "Reason", value: v.detail ? `${v.reason}: ${v.detail}` : String(v.reason) } : null,
      { label: "Address", value: url },
      v.startedAt ? { label: "Started", value: timeAgo(v.startedAt) } : null,
    ].filter(Boolean);
    const output = typeof v.output === "string" ? v.output : "";
    mount(el,
      statusSummary({ label: "Preview", items }),
      output ? h("pre", { class: "mono preview-output" }, output) : h("p", { class: "muted" }, "No output yet."),
      h("button", { type: "button", onClick: reload }, "Read again"));
  };
  function reload() {
    const my = ++loads;
    mount(el, loadingState("Loading the preview…", { rows: 2 }));
    Promise.resolve().then(() => api.preview(id)).then(
      (v) => { if (my === loads) draw(v); },
      (e) => { if (my === loads) mount(el, outcomesNote("the preview", e, reload)); });
  }
  reload();
  return { el };
}

/** The "GitHub CI" section: what the server last read, all as text. Only github.com story addresses are linked. */
function ciPart(id) {
  const el = h("div", {});
  let loads = 0;
  const redLine = (r) => {
    const story = r.story && typeof r.story.url === "string" && r.story.url.startsWith("https://github.com/")
      ? h("a", { href: r.story.url, target: "_blank", rel: "noopener noreferrer" }, `#${r.story.issue}`)
      : null;
    return h("div", { class: "status bad" },
      `${r.workflow} fails since ${timeAgo(r.since)}`,
      story ? [" · bug-fix change ", story] : null,
      r.problem ? h("div", { class: "muted" }, plainServerText(r.problem)) : null);
  };
  const botBlock = (b) => b ? h("div", { class: "field" },
    h("strong", {}, "Bot pull requests"),
    h("div", {}, `Setting: ${b.setting === "close" ? "Close" : b.setting === "keep" ? "Keep" : "Ask"}`),
    h("div", { class: "muted" }, b.readAt ? `Open: ${b.open}` : "Not read yet"),
    b.error ? h("div", { class: "status bad" }, b.error) : null,
    b.closed?.length ? [h("div", {}, "Closed lately:"), b.closed.map((c) => h("div", { class: "muted" }, `#${c.number} ${c.title} · ${timeAgo(c.at)}`))] : null) : null;
  const draw = (v) => {
    const again = h("button", { type: "button", onClick: reload }, "Read again");
    if (!v?.watched) {
      mount(el, h("p", { class: "muted" }, "CI has not been read. The Foundry reads it for GitHub repositories with an enabled issues watcher."), botBlock(v?.botPrs), again);
      return;
    }
    mount(el,
      (v.branches ?? []).map((b) => h("div", { class: "field" },
        h("strong", {}, b.branch),
        b.red?.length ? b.red.map(redLine) : h("div", { class: "muted" }, v.readAt ? "No red workflow" : "Not read yet"))),
      h("p", { class: "muted" }, v.readAt ? `CI last read ${timeAgo(v.readAt)}` : "CI has not been read yet."),
      v.error ? h("div", { class: "status bad" }, v.error) : null,
      botBlock(v.botPrs),
      again);
  };
  function reload() {
    const my = ++loads;
    mount(el, loadingState("Loading GitHub CI…", { rows: 2 }));
    Promise.resolve().then(() => api.repoCi(id)).then(
      (v) => { if (my === loads) draw(v); },
      (e) => { if (my === loads) mount(el, outcomesNote("GitHub CI", e, reload)); });
  }
  reload();
  return { el };
}

/** The lines the "Run image" section shows for the server's answer (#1464): where the image stands, all as text. */
export function runImageText(v) {
  const lines = [];
  if (!v || !v.image) return ["The Foundry's run image is used."];
  if (v.containers === "off") lines.push("Used only when Run every step in a container is on.");
  if (!v.allowed) {
    lines.push("Waiting for an administrator to allow it (Settings, Allowed repository run images). Until then, runs in a container fail before their first step.");
    return lines;
  }
  lines.push("Allowed by an administrator.");
  if (!v.base) lines.push("Not checked yet: the next run in a container checks it.");
  else if (v.base.verdict === "older") lines.push(`Built on the base run image ${v.base.version}; this Foundry uses ${v.foundry ?? "a newer version"}. Build it again on the new base.`);
  else if (v.base.verdict === "newer") lines.push(`Built on the base run image ${v.base.version}, which is newer than this Foundry (${v.foundry ?? "unknown"}). Update the Foundry.`);
  else lines.push(`Built on the base run image ${v.base.version}.`);
  return lines;
}

/** The "Run image" section (#1464): the image of this repository's own, named by its digest. No input when read-only. */
export function runImagePart(id, { readOnly = false } = {}) {
  const el = h("div", {});
  let loads = 0;
  const inputId = `run-image-${id}`;
  const draw = (v, problem) => {
    const input = h("input", { id: inputId, type: "text", value: v?.image ?? "", placeholder: "ghcr.io/me/java-run:1@sha256:…", size: 60 });
    const send = (image) => {
      const my = ++loads;
      Promise.resolve().then(() => api.setRepoRunImage(id, image)).then(
        (next) => { if (my === loads) draw(next); },
        (e) => { if (my === loads) draw(v, explainError(e, { what: "Could not save the run image." }).what); });
    };
    mount(el,
      h("p", { class: "muted" }, "Runs of this repository in a container can use an image of its own. Name it by its digest (name@sha256:…); it is used only after an administrator allows that exact image."),
      v?.image ? h("div", {}, `Image: ${v.image}`) : null,
      runImageText(v).map((line) => h("div", { class: "muted" }, line)),
      problem ? h("div", { class: "status bad" }, problem) : null,
      readOnly ? null : h("div", { class: "field" },
        h("label", { for: inputId }, "Image (name@sha256:…)"),
        input,
        h("div", { class: "row" },
          h("button", { type: "button", onClick: () => send(input.value) }, "Save"),
          h("button", { type: "button", onClick: () => send(null) }, "Use the Foundry's image"),
          h("button", { type: "button", onClick: reload }, "Read again"))));
  };
  function reload() {
    const my = ++loads;
    mount(el, loadingState("Loading the run image…", { rows: 2 }));
    Promise.resolve().then(() => api.repoRunImage(id)).then(
      (v) => { if (my === loads) draw(v); },
      (e) => { if (my === loads) mount(el, outcomesNote("the run image", e, reload)); });
  }
  reload();
  return { el };
}

/** The sections of the view, in order: { id, title, tone?, show(ctx), draw(ctx) }. "danger" stays last; new sections go before it. */
export const SECTIONS = [
  { id: "overview", title: "Overview", show: () => true, draw: overview },
  { id: "connection", title: "Connection", show: () => true, draw: connection },
  { id: "outcomes", title: "Outcomes", show: () => true, draw: outcomes },
  { id: "preview", title: "Preview", show: () => true, draw: (ctx) => ctx.part(`preview:${ctx.repo.id}`, () => previewPart(ctx.repo.id)).el },
  { id: "environments", title: "Environments", show: () => true, draw: (ctx) => ctx.part(`environments:${ctx.repo.id}`, () => environmentsPart(ctx.repo.id, { admin: ctx.viewerAdmin === true && !ctx.readOnly, readOnly: ctx.readOnly === true })).el },
  { id: "safe-points", title: SAFE.title, show: () => true, draw: (ctx) => ctx.part(`safe:${ctx.repo.id}`, () => safePointsPart(ctx.repo.id)).el },
  { id: "github-ci", title: "GitHub CI", show: () => true, draw: (ctx) => ctx.part(`ci:${ctx.repo.id}`, () => ciPart(ctx.repo.id)).el },
  { id: "run-image", title: "Run image", show: () => true, draw: (ctx) => ctx.part(`run-image:${ctx.repo.id}`, () => runImagePart(ctx.repo.id, { readOnly: ctx.readOnly })).el },
  { id: "product-faults", title: "Product faults", show: () => true, draw: productFaults },
  { id: "danger", title: "Dangerous actions", tone: "fail", show: () => true, draw: danger },
];

/** Where the record comes from: the signed-in account's own repositories. */
const OWN = { load: async (id) => ({ repo: (await api.repos()).find((r) => r.id === id) ?? null }) };

/**
 * The view of one repository (`#/repos/:id`). `onName` gets the name once loaded; `nav` changes the address.
 * `source.load(id)` resolves { repo, foreign?, extra?, back? } (`foreign`: another account's repository, so only what an
 * admin may do there is offered; `back`: { label, href }); the source may also have `foreign(repo)`, `back(repo)` and `keep` (record keys that the answer of the
 * authentication call, which lacks them, must not drop). Sections get `ctx.viewerAdmin` (the viewer's own role, unlike `ctx.admin`)
 * `ctx.part(key, make)` (the same object for a key on every redraw) and `ctx.busy()` (an action runs). `attention` says what needs attention. Returns a cleanup.
 */
export async function renderRepo(main, { id, admin = false, readOnly = false, onName, nav = (hash) => { location.hash = hash; }, sections = SECTIONS, source = OWN, attention = repoAttention } = {}) {
  const mine = ++generation;
  const parts = new Map(); // pieces that keep their state over redraws, by key
  const part = (key, make) => {
    if (!parts.has(key)) parts.set(key, make());
    return parts.get(key);
  };
  let seq = 0; // only the newest fetch draws
  const state = { repo: null, extra: undefined, options: undefined, at: null, stale: false, notice: null, testError: undefined, runs: undefined, pending: null };
  const live = () => mine === generation && onRepo(id);

  const fetchAll = async (n) => {
    const [loaded, methods] = await Promise.all([source.load(id), api.repoMethods().then((options) => ({ options }), () => ({}))]);
    if (n !== seq) return;
    Object.assign(state, { repo: loaded.repo ?? null, extra: loaded.extra, foreign: loaded.foreign, back: loaded.back, options: methods.options, at: new Date(), stale: false });
  };
  const loadRuns = (n) => {
    loadActiveRuns().then((runs) => {
      if (n !== seq || !live()) return;
      state.runs = runs;
      const el = main.querySelector("span[data-runs]");
      if (el && state.repo) fillRuns(el, runs, state.repo);
    });
  };
  const lock = () => {
    for (const b of main.querySelectorAll("button[data-action]")) b.disabled = !!state.pending;
  };
  // Only one action runs at a time: every action button is disabled while one is pending, also after a redraw.
  const once = (name, fn) => async (e) => {
    if (state.pending) return;
    state.pending = name;
    lock();
    try {
      await fn(e);
    } finally {
      state.pending = null;
      if (live()) lock();
    }
  };
  const reload = async () => {
    const n = ++seq;
    try {
      await fetchAll(n);
    } catch {
      if (n === seq) state.stale = true; // the page on screen stays
    }
    if (n === seq && live()) settle(n);
  };
  const settle = (n) => {
    if (state.repo) onName?.(repoName(state.repo));
    draw();
    if (state.repo) loadRuns(n);
  };

  const act = {
    test: once("test", (e) => {
      const btn = e.currentTarget;
      state.testError = undefined;
      return test(btn, state.repo, ({ connection: c, error }) => {
        if (c) state.repo = { ...state.repo, connection: c };
        if (error) state.testError = error;
        return reload();
      });
    }),
    auth: once("auth", async () => {
      await repoDialog({ admin, options: state.options, repo: state.repo });
      return reload();
    }),
    ready: once("ready", () => readyView(state.repo)),
    newKey: once("newKey", (e) => newKey(e.currentTarget, state.repo, ({ repo, error }) => {
      state.notice = error ? { text: error } : null;
      // the answer is the public record: keep the admin fields it lacks
      if (repo) state.repo = { ...keptFields(state.repo, source.keep), ...repo };
      return reload();
    })),
    remove: once("remove", (e) => doRemove(e.currentTarget, false)),
    review: once("review", async () => {
      const github_repo = githubOf(state.repo?.url);
      if (!github_repo) return;
      state.notice = null;
      try {
        const res = await api.startRun({ flow: REVIEW_FLOW, vars: { github_repo } });
        if (typeof res?.runId !== "string" || !res.runId) throw new Error("The server did not return a run.");
        if (live()) nav(`#/runs/${encodeURIComponent(res.runId)}`);
      } catch (e) {
        state.notice = { text: explainError(e, { what: "Could not start the review." }).what };
        if (live()) draw();
      }
    }),
  };
  const doRemove = (btn, again) => remove(btn, state.repo, ({ removed, error, retry }) => {
    if (removed) return live() ? nav("#/repos") : undefined;
    state.notice = { text: error, retry };
    if (live()) draw();
  }, { again });
  const retry = once("remove", (e) => doRemove(e.currentTarget, true));

  const notFound = () => h("div", { class: "empty" }, h("p", {}, NO_REPO), h("a", { href: "#/repos" }, "Back to My repositories"));
  const draw = () => {
    const repo = state.repo;
    if (!repo) return mount(main, notFound());
    const foreign = !!(state.foreign ?? source.foreign?.(repo));
    const asAdmin = foreign ? repo.account?.role === "admin" : admin;
    const att = attention(repo, { admin: asAdmin, options: state.options });
    const setRepo = (row) => { if (row?.id === state.repo?.id) state.repo = row; };
    const ctx = { repo, admin: asAdmin, readOnly, options: state.options, runs: state.runs, testError: state.testError, att, act, foreign, extra: state.extra, reload, once, setRepo, viewerAdmin: admin, part, busy: () => !!state.pending };
    mount(main,
      pageHeader({ title: repoName(repo), back: state.back ?? source.back?.(repo) ?? BACK, meta: [pill(att)] }),
      state.stale ? staleNote(state.at, { failed: true, onRetry: reload }) : null,
      state.notice ? h("p", { class: "status bad", role: "alert" }, state.notice.text,
        state.notice.retry && !readOnly ? [" ", h("button", { class: "small", "data-action": "remove", onClick: retry }, "Try again")] : null) : null,
      sections.filter((s) => s.show(ctx)).map((s) => card({ title: s.title, tone: s.tone ?? "neutral", id: `repo-section-${s.id}` }, s.draw(ctx))));
    lock();
  };
  const load = async () => {
    if (live()) mount(main, loadingState("Loading the repository", { rows: 4, shape: "detail" }));
    const n = ++seq;
    try {
      await fetchAll(n);
    } catch (e) {
      if (n !== seq || !live()) return;
      return mount(main, loadFailed(e, { what: "The repository could not be loaded.", denied: "You are not allowed to see this repository.", onRetry: load, back: { href: "#/repos", label: "Back to My repositories" } }));
    }
    if (n === seq && live()) settle(n);
  };
  await load();
  return () => {
    if (generation === mine) generation++;
  };
}
