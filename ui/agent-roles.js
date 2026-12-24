// The coder and the reviewer, picked from lists (#1389): `roles.coder` and `roles.reviewer` on the Models page, and
// `roles.repositories["owner/name"]` in the repository view. The server sends the choices with their readiness
// (installed, signed in, reachable) and refuses one that is not ready; no model is typed here, the controls are <select>s.
// An API choice (`via: "api"`) is offered to the reviewer only and shows the server's note on where the code is sent.
import { api } from "./api.js";
import { h, markInvalid, mount, toast } from "./dom.js";
import { statusPill } from "./icons.js";
import { errorState, explainError, loadingState, permissionState } from "./states.js";

export const STATE_TEXT = {
  ready: "ready",
  "not-checked": "not checked",
  "not-installed": "not installed",
  "signed-out": "not signed in",
  "provider-down": "not reachable",
  "model-missing": "model not found",
  invalid: "not valid",
};

const SAME_AGENT_NAMES = { claude: "Claude", codex: "Codex", copilot: "GitHub Copilot" };

/** The warning for one agent ("claude", "codex" or "copilot") in both roles; the same words as the server's. */
export const sameAgentText = (agent) => `Coder and reviewer are both ${SAME_AGENT_NAMES[agent] ?? agent}: the review is less independent.`;

const ROLES = [["coder", "Main coder"], ["reviewer", "Reviewer"]];
const stateOf = (c) => (c.via === "api" && c.state === "signed-out" ? "no API key" : STATE_TEXT[c.state] ?? c.state);

/** The agent a spec runs on, as far as the list knows it. "" is the Foundry setting in a repository, else the default: Codex reviews, the coder follows the flow (unknown). */
function agentOf(view, role, spec) {
  if (spec) return view.choices.find((c) => c.spec === spec)?.agent;
  const set = view.repository === undefined ? null : view.foundry[role];
  if (set) return view.choices.find((c) => c.spec === set)?.agent;
  return role === "reviewer" ? "codex" : undefined;
}

/** One form: two labelled lists, a state next to each, the warning, and the buttons. `save(change, from)` returns the new view. */
function rolesForm(view, { save, readOnly, repo, redraw }) {
  const own = (role) => (repo ? view.own[role] : view.foundry[role]) ?? "";
  const selects = {};
  const states = {};
  const alerts = {};
  const notes = {};
  const warning = h("p", { class: "muted", role: "status" });
  const choiceOf = (role, spec) => (spec ? view.choices.find((c) => c.spec === spec) : view.defaults[role]);

  const paint = () => {
    const picked = {};
    for (const [role] of ROLES) {
      picked[role] = selects[role].value;
      const c = choiceOf(role, picked[role]);
      mount(states[role], c ? statusPill(c.ready ? "success" : c.state === "not-checked" ? "warning" : "danger", stateOf(c)) : null);
      mount(alerts[role], c && !c.ready ? h("small", { class: "status bad", role: "alert" }, c.detail) : null);
      mount(notes[role], c?.note ? h("small", { class: "muted" }, c.note) : null);
    }
    const a = agentOf(view, "coder", picked.coder);
    warning.textContent = a && a === agentOf(view, "reviewer", picked.reviewer) ? sameAgentText(a) : "";
  };

  const field = (role, title) => {
    const current = own(role);
    const offered = view.choices.filter((c) => role !== "coder" || c.via !== "api" || c.spec === current);
    const options = [view.defaults[role], ...offered].map((c) =>
      h("option", { value: c.spec, ...(!c.ready && c.spec !== current ? { disabled: true } : {}) }, `${c.label} — ${stateOf(c)}`));
    const select = h("select", { name: role, disabled: readOnly || undefined, onChange: paint }, ...options);
    select.value = current;
    selects[role] = select;
    states[role] = h("span", { "data-role-state": role });
    alerts[role] = h("span");
    notes[role] = h("span", { "data-role-note": role });
    return h("label", { class: "field" }, h("span", {}, title), select, states[role], alerts[role], notes[role]);
  };

  const run = async (change, button) => {
    button.disabled = true;
    try {
      const answer = await save(change, view);
      toast(repo && !Object.keys(change).some((k) => change[k]) ? "The Foundry setting is used" : "Coder and reviewer saved");
      redraw(answer);
    } catch (e) {
      const status = Number(e?.status);
      const bad = (e?.data?.issues ?? []).map((i) => selects[i.path]).filter(Boolean);
      if (status === 400 && bad.length) markInvalid(Object.values(selects), bad[0]);
      toast(e?.message || "The coder and reviewer could not be saved.", "error");
      button.disabled = false;
    }
  };

  const fields = ROLES.map(([role, title]) => field(role, title));
  paint();
  const saveButton = h("button", { type: "button", "data-roles": "save", onClick: (e) => {
    const change = {};
    for (const [role] of ROLES) {
      const now = selects[role].value;
      if (now !== own(role)) change[role] = now || null;
    }
    if (!Object.keys(change).length) return toast("Nothing changed");
    return run(change, e.currentTarget);
  } }, "Save");
  const resetButton = h("button", { type: "button", "data-roles": "reset", onClick: (e) => run({ coder: null, reviewer: null }, e.currentTarget) }, "Use the Foundry setting");
  return [
    ...fields, warning,
    readOnly ? null : h("div", { class: "row" }, saveButton, repo ? resetButton : null),
  ];
}

/** The box that loads its own data (a stalled call must not hold the rest of the page) and draws the form. */
function rolesBox({ load, save, readOnly, repo, denied }) {
  const box = h("div");
  let gen = 0;
  const draw = async () => {
    const mine = ++gen;
    mount(box, loadingState("Checking the agents…"));
    let view;
    try {
      view = await load();
    } catch (e) {
      if (mine !== gen) return;
      mount(box, Number(e?.status) === 403
        ? permissionState(denied)
        : errorState(explainError(e, { what: "The coder and reviewer could not be loaded." }), { onRetry: draw }));
      return;
    }
    if (mine !== gen) return;
    if (view.note) return mount(box, h("p", { class: "muted" }, view.note));
    const again = (answer) => {
      ++gen;
      mount(box, rolesForm(answer, { save, readOnly, repo, redraw: again }));
    };
    mount(box, rolesForm(view, { save, readOnly, repo, redraw: again }));
  };
  draw().catch((e) => mount(box, errorState(explainError(e, { what: "The coder and reviewer could not be shown." }), { onRetry: draw })));
  return box;
}

/** The "Coder and reviewer" card of the Models page. */
export function rolesCard() {
  return h("div", { class: "card mb-14" }, h("h3", {}, "Coder and reviewer"),
    h("p", { class: "muted" }, "Which agent writes the code and which one reviews it. Default: Claude codes and Codex reviews."),
    rolesBox({
      load: () => api.agentRoles(),
      save: (change, from) => api.saveAgentRoles(change, from),
      denied: "You may not change the coder and reviewer.",
    }));
}

/** The "Coder and reviewer" section of a repository (admin view): its own choice, or the Foundry setting. */
export function repoRolesSection(ctx) {
  const id = ctx.repo.id;
  // kept over redraws of the view, so a redraw does not run the setup check again
  return ctx.part(`agent-roles:${id}`, () => ({ el: rolesBox({
    load: () => api.repoAgentRoles(id),
    save: (change, from) => api.saveRepoAgentRoles(id, change, from),
    readOnly: ctx.readOnly,
    repo: true,
    denied: "You may not change the coder and reviewer of this repository.",
  }) })).el;
}
