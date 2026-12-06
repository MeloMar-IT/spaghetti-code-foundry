// The parts a new layout adds to the frame: logo, workspace name, view switch and Appearance. They exist only while
// <html data-layout> is set, so the current interface is not changed. The view switch uses the checks of view-mode.js,
// and lists only the views this account has: it grants nothing.
import { h, toast } from "./dom.js";
import { appearanceDialog, LAYOUTS } from "./prefs.js";
import { VIEW_LABELS, chooseView, typedText, unsavedWork, unsentText, viewOf, viewsOf } from "./view-mode.js";

/** The layouts with a side rail; the others have their navigation along the top. */
export const RAIL = ["hearth", "signal", "playroom"];
export const shellOf = (layout) => (RAIL.includes(layout) ? "rail" : "top");

/** The layout on the page, or "" for the current interface. */
export function currentLayout(root = globalThis.document?.documentElement) {
  const layout = root?.getAttribute?.("data-layout");
  return LAYOUTS.includes(layout) ? layout : "";
}

export function viewButtons(user, { choose = chooseView, problem = (text) => toast(text, "error") } = {}) {
  const shown = viewOf(user);
  let busy = false;
  return h("div", { class: "layout-views", role: "group", "aria-label": "View" }, viewsOf(user).map((v) => h("button", {
    type: "button",
    "aria-pressed": String(v === shown),
    onClick: async () => {
      if (busy || v === shown) return;
      busy = true;
      try {
        const text = await choose(v);
        if (text) problem(text);
      } finally {
        busy = false;
      }
    },
  }, VIEW_LABELS[v] ?? v)));
}

export const KEEP_TEXT = "Your layout changed. This page is redrawn when you open it again, so the text you typed stays.";

/**
 * Draws the open page again for a new layout, once the Appearance dialog is closed. Never over typed or unsaved work:
 * then the page stays as it is, with a note.
 */
export async function redrawPage(doc, { unsaved = unsavedWork, typed = typedText, unsent = unsentText, note = toast, redraw = () => globalThis.dispatchEvent(new Event("hashchange")), wait = (fn) => setTimeout(fn, 200) } = {}) {
  if (doc?.getElementById?.("modal-root")?.children?.length) {
    wait(() => void redrawPage(doc, { unsaved, typed, unsent, note, redraw, wait }));
    return "waiting";
  }
  let busy = true;
  try {
    busy = unsaved() || typed() || (await unsent());
  } catch {
    // the check could not run: keep the page
  }
  if (busy) {
    note(KEEP_TEXT);
    return "kept";
  }
  redraw();
  return "redrawn";
}

/** Adds or removes the parts as the layout changes. Returns a stop function. `views` is false in a read-only preview. */
export function initLayoutShell(user, { doc = globalThis.document, views = true, workspace = "Workspace" } = {}) {
  if (!doc?.documentElement) return () => {};
  let added = [];
  let moved = []; // [node, parent, next]: the page's own elements, put back as they were
  const clear = () => {
    for (const [node, parent, next] of moved.splice(0).reverse()) parent.insertBefore(node, next);
    for (const node of added.splice(0)) node.remove();
    doc.documentElement.removeAttribute("data-shell");
    doc.documentElement.removeAttribute("data-nav-rows");
  };
  const move = (node, into) => {
    moved.push([node, node.parentNode, node.nextSibling]);
    into.append(node);
  };
  const draw = () => {
    clear();
    if (!currentLayout(doc.documentElement)) return;
    const side = doc.getElementById("side");
    const top = doc.getElementById("top");
    const actions = doc.getElementById("top-actions");
    if (!side || !top || !actions) return;
    const shape = shellOf(currentLayout(doc.documentElement));
    doc.documentElement.setAttribute("data-shell", shape);
    const logo = h("img", { class: "layout-logo", src: "/layouts/assets/scf-logo.jpg", alt: "Spaghetti Code Foundry" });
    const appearance = h("button", { type: "button", class: "layout-appearance", onClick: () => appearanceDialog(user) }, "Appearance");
    if (shape === "rail") {
      const head = h("span", { class: "layout-nav-head" }, "Workspace");
      const foot = h("div", { class: "layout-foot" }, appearance,
        h("span", { class: "layout-who" }, [user?.name, user?.role === "admin" ? "Admin" : "User"].filter(Boolean).join(" · ")));
      const name = h("span", { class: "layout-workspace" }, workspace);
      side.prepend(logo, head);
      side.append(foot);
      top.prepend(name);
      added = [logo, head, foot, name];
    } else {
      const brand = h("a", { class: "layout-brand", href: "#/home" }, logo, h("span", {}, h("strong", {}, "SCF"), h("span", { class: "layout-workspace" }, workspace)));
      // the links beyond the five shared places, the repository switcher and Appearance get a row of their own
      const extraLinks = h("span", { class: "layout-extra-links" });
      const row = h("div", { class: "layout-extras" }, extraLinks);
      top.prepend(brand);
      const content = doc.getElementById("content");
      content.prepend(row);
      for (const link of [...side.querySelectorAll("a[data-extra]")]) move(link, extraLinks);
      const context = doc.getElementById("context");
      if (context) move(context, row);
      row.append(appearance);
      added = [brand, row];
    }
    if (views) {
      const buttons = viewButtons(user);
      actions.insertBefore(buttons, actions.querySelector('[data-nav="start"]'));
      added.push(buttons);
    }
  };
  // The top family: the links sit between the brand and the actions only while they fit there.
  const fit = () => {
    const root = doc.documentElement;
    if (root.getAttribute("data-shell") !== "top") return;
    root.removeAttribute("data-nav-rows");
    const links = [...(doc.getElementById("side")?.querySelectorAll("a[data-nav]") ?? [])].filter((x) => !x.hidden);
    const last = links.at(-1)?.getBoundingClientRect?.();
    const first = [...(doc.getElementById("top-actions")?.children ?? [])].find((x) => x.getBoundingClientRect?.().width > 0)?.getBoundingClientRect();
    if (last && first && last.right + 8 > first.left) root.setAttribute("data-nav-rows", "2");
  };
  const later = () => globalThis.requestAnimationFrame?.(fit);
  const sizes = typeof ResizeObserver === "function" ? new ResizeObserver(later) : null;
  draw();
  for (const id of ["top-actions", "top"]) {
    const node = doc.getElementById(id);
    if (node) sizes?.observe(node);
  }
  later();
  let shown = currentLayout(doc.documentElement);
  const changed = () => {
    draw();
    later();
    const next = currentLayout(doc.documentElement);
    if (next !== shown) {
      shown = next;
      void redrawPage(doc);
    }
  };
  const watcher = typeof MutationObserver === "function" ? new MutationObserver(changed) : null;
  watcher?.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-layout"] });
  return () => {
    watcher?.disconnect();
    sizes?.disconnect();
    clear();
  };
}
