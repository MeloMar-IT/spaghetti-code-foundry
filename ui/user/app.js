import { initAsk } from "/ask.js";
import { initContext } from "/context.js";
import { enterDisplay, isAdmin, isNoHash, linkToken, userPage } from "/auth.js";
import { h, mount } from "/dom.js";
import { resolve, splitHash } from "/ia.js";
import { needsOf, renderSetupCheck } from "/setup-check.js";
import { renderOnboardingAgents } from "/onboarding-agents.js";
import { renderOnboardingGuide } from "/onboarding-guide.js";
import { parseFilter } from "/runs-filter.js";
import { renderCampaign, renderCampaigns } from "/campaigns.js";
import { renderEpic } from "/epic-page.js";
import { renderProductFault, renderProductFaultList } from "/product-fault.js";
import { renderEpics } from "/epics.js";
import { renderRefinement } from "/refinement.js";
import { renderRepo } from "/repo-view.js";
import { renderRepos } from "/repos.js";
import { renderMyRun, renderMyRuns } from "/user/runs.js";
import { renderHome } from "/home.js";
import { renderSimpleChange } from "/simple-change.js";
import { renderSimpleHelp, renderSimpleHome, renderSimpleProject } from "/simple.js";
import { renderStart } from "/user/start.js";
import { addPluginMenu, loadPluginUi, renderPluginPage } from "/plugins.js";
import { initPalette } from "/palette.js";
import { initLayoutShell } from "/layout-shell.js";
import { initShell, namePage, showPage } from "/shell.js";
import { errorState, explainError } from "/states.js";
import { beginView } from "/view-as.js";
import { SIMPLE_SECTIONS, offerCard, offerFor, showViewNav, viewOf } from "/view-mode.js";

const main = document.getElementById("main");
let cleanup = null;
let generation = 0;
// The Get started guide is offered by itself once per page load (Simple, My projects with no project yet).
let guideOffered = false;
// Set after sign-in: an admin who opened /user/?as=<id> sees a read-only preview of that user.
let readOnly = false;
// The view in effect (Simple or Advanced here; Admin is the display at /), and whether the account is an admin outside a preview.
let shownView = "advanced";
let ownAdmin = false;
// Nothing is drawn when the view has ended, or when it cannot be named: the card on the page says so.
let stopped = false;
// Stops the search dialog when the view ends.
let stopPalette = null;
// The repository switcher; null while the view cannot be shown.
let context = null;

// The switcher changes the address through this: a navigation, or only the address (drawn again or not).
function contextGo(hash, { replace = false, draw = true } = {}) {
  if (!replace) {
    if (hash !== location.hash) location.hash = hash;
    return;
  }
  history.replaceState(null, "", hash);
  if (draw) void route();
}

async function route() {
  // A set-password link is only for the sign-in page: load it again to show that page.
  if (linkToken(location.hash)) return location.reload();
  if (stopped) return;
  const mine = ++generation;
  let hash = location.hash;
  if (isNoHash(hash)) hash = "#/home";
  // A page this view does not have: offer the view that has it. The address stays.
  const offer = readOnly ? null : offerFor(shownView, me.role, hash);
  if (offer) {
    cleanup?.();
    cleanup = null;
    showPage("user", resolve(offer === "admin" ? "admin" : "user", hash));
    const card = h("div", {});
    mount(main, card);
    offerCard(card, offer, shownView);
    return;
  }
  let page = userPage(hash);
  // The address of a plugin page this account has not been given is never drawn: it goes to the Runs list.
  if (page.section === "plugins" && resolve("user", page.hash).redirected) page = userPage("#/runs");
  // Ask for a change sends calls: a read-only preview shows the project page instead.
  if (readOnly && page.section === "change") page = userPage(`#/repos/${page.id}`);
  // Simple has My projects (#/home) and the project page only; anything else, and the bare repository list, goes to My projects.
  const simple = shownView === "simple" && !readOnly;
  if (simple && (!SIMPLE_SECTIONS.includes(page.section) || (page.section === "repos" && !page.id))) page = userPage("#/home");
  // A hash without a page here is never drawn: the address bar goes to the Runs list.
  if (page.hash !== location.hash) history.replaceState(null, "", page.hash);
  cleanup?.();
  cleanup = null;
  let to = resolve("user", page.hash);
  // A bare page that follows the repository context gets it in the address; an address that was replaced does not.
  const scoped = to.redirected || page.hash !== hash ? null : context?.scoped(to.hash);
  if (scoped) { history.replaceState(null, "", scoped); to = resolve("user", scoped); }
  showPage("user", to);
  if (simple) document.getElementById("crumbs")?.setAttribute("hidden", "");
  // Filters change the address without a navigation; with a repository context, clearing the repository writes repo=all.
  const go = (next) => history.replaceState(null, "", context ? context.keep(next) : next);
  // Each call draws into its own box, so a slow page that finishes after a hash change cannot touch the current one.
  const box = h("div", {});
  mount(main, box);
  let done = null;
  try {
    // Decided by the resolved page, not by the address: an unknown plugin address was resolved to the fallback above.
    if (to.page.nav === "plugin") done = await renderPluginPage(box, to.page, { user: me, readOnly });
    else if (simple && page.section === "home") {
      done = await renderSimpleHome(box, {
        list: to.query?.list ?? "",
        alive: () => mine === generation && !stopped,
        openGuide: () => {
          if (guideOffered) return;
          guideOffered = true;
          contextGo("#/start-guide", { replace: true });
        },
      });
    } else if (page.section === "start-guide") {
      guideOffered = true;
      done = await renderOnboardingGuide(box, { admin: ownAdmin, readOnly, simple, credentialsHref: "/#/credentials" });
    }
    else if (simple && page.section === "repos") {
      done = await renderSimpleProject(box, {
        id: page.id, admin: ownAdmin, actions: [{ id: "change", href: `#/change/${encodeURIComponent(page.id)}` }],
        onName: (n) => { if (mine === generation) namePage(n); },
      });
    } else if (page.section === "change") done = await renderSimpleChange(box, { id: page.id, onName: (n) => { if (mine === generation) namePage(n); } });
    else if (page.section === "help") done = await renderSimpleHelp(box);
    else if (page.section === "home") done = await renderHome(box, { readOnly, setup: ownAdmin });
    else if (page.section === "setup") done = await renderSetupCheck(box, { admin: ownAdmin, readOnly, needs: needsOf(splitHash(page.hash).query) });
    else if (page.section === "agents") done = await renderOnboardingAgents(box, { admin: ownAdmin, readOnly, simple, credentialsHref: "/#/credentials", modelsHref: "/#/models" });
    else if (page.section === "start") done = await renderStart(box, { readOnly, admin: ownAdmin, simple, contextRepo: () => context?.current().repo ?? "" });
    else if (page.section === "epics" && page.id) done = await renderEpic(box, { id: page.id, admin: false, me, query: to.query, onName: (n) => { if (mine === generation) namePage(n); } });
    else if (page.section === "epics") done = await renderEpics(box, { admin: false, me, readOnly, query: to.query, go });
    else if (page.section === "product-faults" && page.id) done = await renderProductFault(box, { id: page.id, onName: (n) => { if (mine === generation) namePage(n); } });
    else if (page.section === "product-faults") done = await renderProductFaultList(box, { repo: to.query?.repo ?? "" });
    else if (page.section === "campaigns" && page.id) done = await renderCampaign(box, { id: page.id, admin: false, readOnly, onName: (n) => { if (mine === generation) namePage(n); } });
    else if (page.section === "campaigns") done = await renderCampaigns(box, { admin: false, readOnly });
    else if (page.section === "refinement") done = await renderRefinement(box, { admin: false, id: page.id, readOnly, query: to.query, go });
    else if (page.section === "repos" && page.id) done = await renderRepo(box, { id: page.id, admin: false, readOnly, onName: (n) => { if (mine === generation) namePage(n); } });
    else if (page.section === "repos") done = await renderRepos(box, { admin: false, readOnly, query: to.query, go });
    else if (page.id) done = renderMyRun(box, page.id, { readOnly, tab: page.sub, onName: (n) => { if (mine === generation) namePage(n); } });
    else done = await renderMyRuns(box, { readOnly, query: to.query, go, filter: parseFilter(to.hash), alive: () => mine === generation && !stopped });
  } catch (e) {
    if (mine === generation && !stopped) mount(box, errorState(explainError(e, { what: "This page could not be loaded." }), { onRetry: route }));
    return;
  }
  // A newer call has taken over: stop what this one started and keep nothing of it.
  if (mine !== generation) done?.();
  else cleanup = done;
}

// `as` is read before sign-in. An admin in the Admin view without it is sent to / (enterDisplay does not return); with it, the admin stays
// and gets the read-only preview. A user ignores it.
const as = new URLSearchParams(location.search).get("as") || "";
const me = await enterDisplay("user", { viewAs: as });
initShell("user", { user: me });
const view = beginView(as, me, {
  box: document.getElementById("view-as"),
  main,
  onEnded: () => {
    stopped = true;
    stopPalette?.();
    stopPalette = null;
    context?.stop();
    generation++;
    cleanup?.();
    cleanup = null;
  },
});
readOnly = view.readOnly;
// A read-only preview has no view switch.
initLayoutShell(me, { views: !readOnly });
shownView = readOnly ? "advanced" : viewOf(me);
ownAdmin = isAdmin(me) && !readOnly;
if (!readOnly) showViewNav(shownView);
stopped = !view.ready;
if (view.ready) stopPalette = initPalette({ role: "user", user: me, preview: view.readOnly });
if (view.ready) context = initContext("user", me, { readOnly, go: contextGo });
// Ask Foundry: only for the person's own display (a preview shows no conversations), and only when it is switched on.
if (view.ready && !view.readOnly) void initAsk("user", { simple: shownView === "simple" });
// The pages and links that plugins added; the Simple view has none. Without plugins nothing is added.
if (view.ready) {
  const plugin = await loadPluginUi();
  if (shownView !== "simple" || readOnly) addPluginMenu(plugin.menu);
}
// Only now: before the role is known or the context has loaded, a hash change must not draw a page.
// The first draw below uses the latest address.
await context?.ready;
window.addEventListener("hashchange", route);
await route();
