import { api } from "./api.js";
import { errorText } from "./auth.js";
import { fieldFor, h, modal, showError } from "./dom.js";
import { card } from "./kit/display.js";
import { statusSummary } from "./kit/product.js";

// These lists mirror AI_ACCOUNT_KINDS and AGENT_KINDS in src/auth/ai-accounts.ts (ui/ cannot import src/); a test pins them.
export const AI_KINDS = ["anthropic-api-key", "claude-oauth-token", "openai-api-key"];
export const AGENT_KINDS = { claude: ["anthropic-api-key", "claude-oauth-token"], codex: ["openai-api-key"] };
export const KIND_TEXT = {
  "anthropic-api-key": "Claude API key",
  "claude-oauth-token": "Claude token (Team or Enterprise)",
  "openai-api-key": "OpenAI API key",
};
export const AGENT_TEXT = { claude: "Claude steps", codex: "Codex steps" };
export const OWNER_SETUP = "Owner's setup";
const AGENTS = ["claude", "codex"];

/** The account each agent of this user uses: `{ claude, codex }`, each an account or null. */
export function aiChoiceOf(accounts, userId) {
  const found = (agent) => (accounts ?? []).find((a) => (a.assigned ?? []).some((x) => x.userId === userId && x.agent === agent)) ?? null;
  return { claude: found("claude"), codex: found("codex") };
}

/** The options of one select: Owner's setup, then the ready accounts of the kinds the agent takes. The current one is always there. */
export function aiOptions(accounts, agent, currentId) {
  const kinds = AGENT_KINDS[agent] ?? [];
  const label = (a) => `${a.name} (${KIND_TEXT[a.kind]})`;
  const picks = (accounts ?? []).filter((a) => kinds.includes(a.kind) && a.ready)
    .map((a) => ({ value: a.id, label: label(a) }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const current = currentId ? (accounts ?? []).find((a) => a.id === currentId) : null;
  if (current && !picks.some((p) => p.value === current.id)) picks.push({ value: current.id, label: `${current.name} (secret missing)` });
  return [{ value: "", label: OWNER_SETUP }, ...picks];
}

/** Only the agents whose choice changed ("" becomes null); null when nothing changed. `current` and `picked`: `{ claude, codex }` of ids or "". */
export function aiChangeBody(current, picked) {
  const body = {};
  for (const agent of AGENTS) {
    const was = current[agent] ?? "";
    const now = picked[agent] ?? "";
    if (was !== now) body[agent] = now === "" ? null : now;
  }
  return Object.keys(body).length ? body : null;
}

const accountName = (a) => a?.name ?? OWNER_SETUP;

/** The "AI accounts" card of a user's page. `accounts` null: the list could not be loaded. */
export function aiAccountCard(u, accounts, { readOnly = false, onChange } = {}) {
  const choice = accounts ? aiChoiceOf(accounts, u.id) : null;
  // a node is one place in the page: each row gets its own
  const items = AGENTS.map((agent) => ({
    label: AGENT_TEXT[agent],
    value: choice ? accountName(choice[agent]) : h("span", { class: "muted" }, "not available"),
  }));
  const change = accounts && !readOnly ? h("div", { class: "row" }, h("button", { onClick: () => onChange?.() }, "Change AI accounts")) : null;
  return card({ title: "AI accounts" }, statusSummary({ label: "AI accounts", items }), change);
}

const field = (label, el) => h("label", { class: "field" }, h("span", {}, label), el);

/**
 * The dialog that changes the AI accounts of a user. `reloadAccounts()` reads the list again (after an error, because a change may
 * have been saved). Resolves with the answer of the server once saved, or undefined.
 */
export function aiAccountDialog(u, accounts, { reloadAccounts } = {}) {
  let list = accounts;
  let busy = false;
  return modal(`AI accounts of ${u.name}`, (close) => {
    const baseline = () => {
      const c = aiChoiceOf(list, u.id);
      return { claude: c.claude?.id ?? "", codex: c.codex?.id ?? "" };
    };
    let current = baseline();
    const fields = {};
    const fill = (agent) => {
      const sel = fields[agent];
      sel.replaceChildren(...aiOptions(list, agent, current[agent]).map((o) => h("option", { value: o.value }, o.label)));
      sel.value = current[agent];
    };
    for (const agent of AGENTS) fields[agent] = h("select", { name: agent });
    for (const agent of AGENTS) fill(agent);
    const err = h("p", { class: "status bad flush", role: "alert" });
    const show = (m) => showError(err, m, { fields: Object.values(fields), field: fields[fieldFor(m, [[/claude/i, "claude"], [/codex/i, "codex"]])] });
    const save = h("button", { class: "primary", onClick: () => go() }, "Save");
    const refresh = async () => {
      if (!reloadAccounts) return;
      try {
        const fresh = await reloadAccounts();
        if (!fresh) return;
        // The picks the person made stay; only the baseline of the comparison and the options come from the server.
        const picked = { claude: fields.claude.value, codex: fields.codex.value };
        list = fresh;
        current = baseline();
        for (const agent of AGENTS) {
          fill(agent);
          if (aiOptions(list, agent, current[agent]).some((o) => o.value === picked[agent])) fields[agent].value = picked[agent];
        }
      } catch {
        // the list stays as it was; the error of the save is already shown
      }
    };
    const go = async () => {
      if (busy) return;
      const body = aiChangeBody(current, { claude: fields.claude.value, codex: fields.codex.value });
      if (!body) return close(undefined);
      busy = true;
      save.disabled = true;
      show("");
      let answer;
      try {
        answer = await api.setUserAiAccount(u.id, body);
      } catch (e) {
        busy = false;
        show(errorText(e));
        await refresh();
        save.disabled = false;
        return;
      }
      busy = false;
      close(answer ?? {});
    };
    const empty = AGENTS.every((agent) => aiOptions(list, agent, "").length === 1);
    return h("div", { class: "stack" },
      empty ? h("p", { class: "flush" }, "There is no AI account yet. ", h("a", { href: "#/ai-accounts" }, "Add one on the AI accounts page"), ".") : null,
      ...AGENTS.map((agent) => field(AGENT_TEXT[agent], fields[agent])),
      err,
      h("div", { class: "row" }, h("span", { class: "spacer" }), save));
  }, { busy: () => busy });
}
