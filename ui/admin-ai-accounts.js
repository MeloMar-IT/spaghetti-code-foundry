import { api } from "./api.js";
import { errorText } from "./auth.js";
import { whenText } from "./admin-credentials.js";
import { confirmDialog, fieldFor, h, modal, mount, showError, showUnexpected, table, toast } from "./dom.js";
import { statusPill } from "./icons.js";
import { pageHeader } from "./kit/product.js";
import { loadFailed } from "./repos.js";
import { emptyState, loadingState } from "./states.js";
import { AI_KINDS, AGENT_TEXT, KIND_TEXT } from "./user-ai-account.js";

/** Who uses an account, as text: "Ann (Claude steps), Bob (Codex steps)"; "nobody" for none. */
export const usedByText = (a) => {
  const used = (a.assigned ?? []).map((x) => `${x.userName ?? "deleted account"} (${AGENT_TEXT[x.agent] ?? x.agent})`);
  return used.length ? used.join(", ") : "nobody";
};

// A render gets a number, and every load gets one: only the newest load of the page that is still shown may draw.
let generation = 0;
const onPage = () => {
  if (typeof location === "undefined") return true;
  try {
    return decodeURIComponent(location.hash.split("?")[0].split("/")[1] ?? "") === "ai-accounts";
  } catch {
    return false;
  }
};

const field = (label, el) => h("label", { class: "field" }, h("span", {}, label), el);

/** The admin page with the shared AI accounts: add, look at and remove. Secrets are never shown. Returns a cleanup. */
export async function renderAiAccounts(main, { readOnly = false } = {}) {
  const mine = ++generation;
  let loads = 0;
  const active = () => mine === generation && onPage();

  const addDialog = () => {
    let busy = false;
    const secretInput = h("input", { name: "secret", type: "password", autocomplete: "off" });
    return modal("Add an AI account", (close) => {
      const name = h("input", { name: "name", autocomplete: "off" });
      const kind = h("select", { name: "kind" }, AI_KINDS.map((k) => h("option", { value: k }, KIND_TEXT[k])));
      const fields = { name, kind, secret: secretInput };
      const err = h("p", { class: "status bad flush", role: "alert" });
      const show = (m) => showError(err, m, { fields: Object.values(fields), field: fields[fieldFor(m, [[/name/i, "name"], [/kind/i, "kind"], [/secret|token|key/i, "secret"]])] });
      const save = h("button", { class: "primary", onClick: () => go() }, "Add");
      const go = async () => {
        if (busy) return;
        if (!name.value.trim()) return show("Fill in the name.");
        if (!secretInput.value) return show("Fill in the secret.");
        busy = true;
        save.disabled = true;
        show("");
        try {
          await api.addAiAccount({ name: name.value.trim(), kind: kind.value, secret: secretInput.value });
        } catch (e) {
          busy = false;
          show(errorText(e));
          save.disabled = false;
          // a 500 can follow a saved change: the list is read again
          load().catch(showUnexpected);
          return;
        }
        busy = false;
        secretInput.value = "";
        toast("AI account added");
        close(true);
        load().catch(showUnexpected);
      };
      return h("div", { class: "stack" },
        h("p", { class: "flush" }, "The secret is stored once and never shown again."),
        field("Name", name), field("Kind", kind), field("Secret", secretInput), err,
        h("div", { class: "row" }, h("span", { class: "spacer" }), save));
    }, { busy: () => busy });
  };

  const remove = async (a) => {
    const yes = await confirmDialog({ title: `Remove ${a.name}?`, text: "The account and its secret are deleted. This cannot be undone.", confirm: "Remove" });
    if (!yes) return;
    try {
      await api.removeAiAccount(a.id);
      toast(`${a.name} was removed`);
    } catch (e) {
      toast(errorText(e), "error");
    }
    if (active()) await load();
  };

  const head = () => pageHeader({ layout: "toolbar", title: "AI accounts",
    meta: h("span", { class: "muted" }, "Shared AI accounts for the Claude and Codex steps. Secrets are never shown."),
    actions: readOnly ? [] : [h("button", { class: "primary", onClick: () => addDialog().catch(showUnexpected) }, "+ Add AI account")] });

  const draw = (list) => {
    const heads = ["Name", "Kind", "Used by", "State", "Fingerprint", "Created", readOnly ? null : h("span", { class: "sr-only" }, "Actions")];
    const row = (a) => h("tr", {},
      h("td", {}, a.name),
      h("td", {}, KIND_TEXT[a.kind] ?? a.kind),
      h("td", {}, usedByText(a)),
      h("td", {}, a.ready ? statusPill("success", "ready") : statusPill("danger", "secret missing")),
      h("td", { class: "mono fingerprint" }, a.fingerprint),
      h("td", { class: "muted", title: a.created }, whenText(a.created)),
      readOnly ? null : h("td", {}, h("button", { class: "danger", "aria-label": `Remove ${a.name}`, onClick: () => remove(a).catch(showUnexpected) }, "Remove")));
    mount(main, head(), list.length
      ? table(heads, list.map(row), { caption: "AI accounts" })
      : emptyState("No AI accounts yet."));
  };

  async function load() {
    if (!active()) return;
    const my = ++loads;
    mount(main, head(), loadingState("Loading the AI accounts", { rows: 3, shape: "table" }));
    let list;
    try {
      list = await api.aiAccounts();
    } catch (e) {
      if (my !== loads || !active()) return;
      return mount(main, head(), loadFailed(e, {
        what: "The AI accounts could not be loaded.", denied: "Only an admin can see the AI accounts.",
        back: { href: "#/repos", label: "My repositories" }, onRetry: () => { load().catch(showUnexpected); },
      }));
    }
    if (my === loads && active()) draw(list);
  }
  await load();
  // Only the page that is still shown ends the generation: a page that was left must not stop the page that replaced it.
  return () => {
    if (generation === mine) generation++;
  };
}
