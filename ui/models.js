import { rolesCard } from "./agent-roles.js";
import { api, configVersion } from "./api.js";
import { copilotTokenPanel } from "./copilot-token-panel.js";
import { confirmDialog, fieldFor, glyph, h, markInvalid, mount, table as domTable, toast, unconfirmedWarning } from "./dom.js";
import { statusPill } from "./icons.js";
import { pageHeader } from "./kit/product.js";
import { emptyState, errorState, explainError, loadingState, permissionState } from "./states.js";

/** The budget fallback checkbox (#1697): GitHub Copilot reports no usage, so budgets cannot count its steps. */
export const BUDGET_FALLBACK_LABEL = "Continue on the first free one (local / ChatGPT / GitHub Copilot) when a budget runs out, instead of pausing. GitHub Copilot's usage is not reported, so its steps are not counted";

const f = (label, el, hint) => h("label", { class: "field" }, h("span", {}, label), el, hint ? h("small", {}, hint) : null);
const input = (value, attrs = {}) => h("input", { value: value ?? "", ...attrs });
const section = (title, ...children) => h("div", { class: "card mb-14" }, h("h3", {}, title), ...children);
const okPill = (ok, text) => statusPill(ok ? "success" : "danger", text ?? (ok ? "ready" : "not ready"));

/** Model specs to suggest in every model field. */
function specSuggestions(providers) {
  const out = ["sonnet", "opus", "haiku", "codex", "copilot"];
  for (const p of providers) {
    if (!p.ok || !p.models.length) continue;
    for (const m of p.models) {
      out.push(`${p.name}:${m}`);
      if (p.agents.includes("codex")) out.push(`codex:${p.name}:${m}`);
    }
  }
  return out;
}

/** Body-level datalists (#models, #provider-names) used by every model/provider field. */
export async function refreshModelLists(st) {
  try {
    st ??= await api.providers();
  } catch {
    st = { providers: [] };
  }
  const put = (id, values) => {
    let dl = document.getElementById(id);
    if (!dl) document.body.append((dl = h("datalist", { id })));
    mount(dl, values.map((v) => h("option", { value: v })));
  };
  put("models", specSuggestions(st.providers));
  put("provider-names", st.providers.map((p) => p.name));
  return st;
}

// The last model test lives here, not in the page: Reload draws the page again and the result stays.
// `owner` is the page the last test was started on ("" is the list, else a provider name): other pages do not show its answer.
const test = { spec: "", busy: false, result: null, error: null, view: null, owner: "" };

// The page that drew last. A load that finishes after another page was mounted must not touch the shared test state.
let activePage = null;

/** The provider a test went through: the first name in the target (or the typed spec) that is a provider. */
const testedProvider = (providers) => {
  const names = new Set(providers.map((p) => p.name));
  const tokens = [...String(test.result?.target ?? "").split(":"), ...String(test.spec).split(":")];
  return tokens.find((t) => names.has(t));
};

const testSummary = () => (test.result ? `${test.result.ok ? "works" : "failed"} · ${test.result.seconds}s` : "");

function paintTest() {
  const v = test.view;
  if (!v) return;
  test.marks?.();
  v.btn.disabled = test.busy;
  if (v.owner !== test.owner) return mount(v.out, null);
  if (test.busy) return mount(v.out, h("span", { class: "spinner" }), " asking the model… (local models can take a few minutes)");
  const r = test.result;
  if (r) {
    return mount(v.out, okPill(r.ok, r.ok ? "works" : "failed"), h("span", { class: "mono" }, ` ${r.target} · ${r.seconds}s`),
      !r.ok ? h("span", { class: "status bad", role: "alert" }, ` ${r.error ?? r.output}`) : null);
  }
  if (test.error) mount(v.out, h("span", { class: "status bad", role: "alert" }, `The model could not be tested. ${test.error.message}`));
  else mount(v.out, null);
}

function testBox(defaultSpec, owner = "") {
  const spec = input((test.owner === owner && test.spec) || defaultSpec, { class: "mono", list: "models", placeholder: "e.g. ollama:qwen3-coder", "aria-label": "Model to try" });
  const out = h("span", { class: "muted" });
  const btn = h("button", { onClick: async () => {
    if (test.busy) return;
    test.busy = true;
    test.owner = owner;
    test.spec = spec.value.trim();
    markInvalid([spec]);
    paintTest();
    try {
      test.result = await api.testModel(test.spec);
      test.error = null;
    } catch (e) {
      test.result = null;
      test.error = e;
    } finally {
      test.busy = false;
      // The page may have been drawn again meanwhile: the newest one shows the answer.
      paintTest();
      if (test.error?.status === 400 && test.view?.owner === owner) markInvalid([test.view.spec], test.view.spec);
    }
  } }, "Test");
  test.view = { spec, btn, out, owner };
  paintTest();
  return h("div", { class: "row", "data-model-test-row": "" }, spec, btn, out);
}

// Every change to the config is read, changed and written inside this queue: two actions cannot overwrite each other.
let configLock = Promise.resolve();
// `form` belongs to one drawn page: it holds the version of the file that page was drawn from.
function changeConfig(form, change) {
  const run = configLock.then(async () => {
    const version = form.version; // before the fresh read: a reload that ends meanwhile must not give this save a newer one
    const c = await api.config();
    change(c);
    const saved = await api.saveConfig(c, version);
    const warning = unconfirmedWarning(saved);
    if (warning) toast(`Saved, but ${warning}`, "error");
    form.version = configVersion(saved) ?? version;
  });
  configLock = run.catch(() => {});
  return run;
}

const AGENT_LABELS = { claude: "Claude Code", codex: "Codex (ChatGPT)", copilot: "GitHub Copilot" };
// Why a Copilot token is not usable: the pill text and the line under the table.
const COPILOT_TOKEN_PILLS = { missing: "token not stored", invalid: "token not valid", unreadable: "token not readable" };
const COPILOT_TOKEN_HINTS = {
  missing: "To use GitHub Copilot: store a token in the GitHub Copilot token card below.",
  invalid: "The stored GitHub Copilot token is not valid: store a new one in the GitHub Copilot token card below.",
  unreadable: "The stored GitHub Copilot token could not be read. See the detail above and the GitHub Copilot token card below.",
};

function agentPill(a) {
  if (!a.installed) return "not installed";
  if (a.loggedIn !== false) return "ready";
  if (a.agent === "copilot") return COPILOT_TOKEN_PILLS[a.tokenState] ?? COPILOT_TOKEN_PILLS.missing;
  return "not logged in";
}

/** `reload` redraws the whole page after a token change: the agent row and the coder and reviewer lists depend on the token. */
function agentsCard(agents, reload) {
  const copilotProblem = agents.find((a) => a.agent === "copilot" && a.installed && a.loggedIn === false);
  return section("Coding agents",
    h("p", { class: "muted flush" }, "Agent steps run on Claude Code, on OpenAI's Codex CLI (with your ChatGPT account) or on GitHub Copilot. Pick one per step, per flow, or with routing rules below."),
    domTable(["Agent", "Status", "Version", "Detail"], agents.map((a) => h("tr", {},
      h("td", {}, h("b", {}, AGENT_LABELS[a.agent] ?? a.agent)),
      h("td", {}, okPill(a.installed && a.loggedIn !== false, agentPill(a))),
      h("td", { class: "mono muted" }, a.version ?? ""),
      h("td", { class: "muted" }, a.detail))), { label: "Coding agents", class: "compact" }),
    agents.find((a) => a.agent === "codex" && (!a.installed || a.loggedIn === false))
      ? h("p", { class: "muted flush" }, "To use ChatGPT: run ", h("code", {}, "npm i -g @openai/codex"), " then ", h("code", {}, "codex login"), " in a terminal, and reload this page.")
      : null,
    copilotProblem ? h("p", { class: "muted flush" }, COPILOT_TOKEN_HINTS[copilotProblem.tokenState] ?? COPILOT_TOKEN_HINTS.missing) : null,
    copilotTokenPanel(reload));
}

function providersCard(cfg, providers, reload, problem, form) {
  const name = input("", { class: "mono", placeholder: "my-proxy" });
  const kind = h("select", {}, ["ollama", "lmstudio", "anthropic-compatible"].map((k) => h("option", { value: k }, k)));
  const url = input("", { class: "mono", placeholder: "http://localhost:11434" });
  const keyEnv = input("", { class: "mono", placeholder: "MY_API_KEY (optional)" });
  const defModel = input("", { class: "mono", placeholder: "qwen3-coder" });
  const add = async () => {
    const n = name.value.trim();
    const inputs = [name, kind, url, keyEnv, defModel];
    if (!/^[a-z][\w-]*$/.test(n)) {
      markInvalid(inputs, name);
      return toast("Name: lowercase letters, digits, - or _", "error");
    }
    markInvalid(inputs);
    // What was typed when the button was pressed is what is saved, even if the fields change while the config loads.
    const entry = { kind: kind.value, base_url: url.value.trim() || undefined, api_key_env: keyEnv.value.trim() || undefined, default_model: defModel.value.trim() || undefined };
    try {
      await changeConfig(form, (c) => { c.providers[n] = entry; });
    } catch (e) {
      markInvalid(inputs, fieldFor(e.message, [[/base_url/, url], [/api_key_env/, keyEnv], [/default_model/, defModel], [/"kind"/, kind], [/providers/, name]]));
      return toast(e.message, "error");
    }
    toast(`Provider ${n} saved`);
    reload();
  };
  // The provider row the last test went through says so; a new test result updates it without drawing the page again.
  const marks = new Map(providers.map((p) => [p.name, h("div", { class: "muted text-2xs" })]));
  test.marks = () => {
    const tested = testedProvider(providers);
    for (const [name, slot] of marks) {
      const on = name === tested && testSummary();
      if (on) slot.setAttribute("data-model-test", "");
      else slot.removeAttribute("data-model-test");
      mount(slot, on ? `Last test: ${testSummary()}` : null);
    }
  };
  test.marks();
  const table = problem
    ? errorState(problem, { onRetry: reload })
    : providers.length
      ? domTable(["Provider", "Status", "Used by", "Models"], providers.map((p) => h("tr", {},
        h("td", {}, h("a", { href: `#/models/${encodeURIComponent(p.name)}` }, h("b", { class: "mono" }, p.name)), h("div", { class: "muted mono text-3xs" }, p.base_url ?? p.kind)),
        h("td", {}, okPill(p.ok), h("div", { class: "muted text-2xs" }, p.detail),
          marks.get(p.name)),
        h("td", { class: "muted" }, p.agents.join(", ")),
        h("td", {}, p.models.length ? h("div", { class: "row tighter" }, p.models.map((m) => h("span", { class: "pill mono" }, m))) : h("span", { class: "muted" }, "—")))),
      { label: "Providers", class: "compact" })
      : emptyState("No providers.");
  return section("Providers",
    h("p", { class: "muted flush" }, "Where models run. Local providers cost nothing and keep code on your Mac; runs record them at $0."),
    table,
    providers.some((p) => p.kind === "ollama" && p.ok && !p.models.some((m) => /coder|gpt-oss|devstral/.test(m)))
      ? h("p", { class: "muted flush" }, "Tip: general chat models are weak at tool use. Pull a coding model, e.g. ", h("code", {}, "ollama pull qwen3-coder:30b"), " or ", h("code", {}, "ollama pull gpt-oss:20b"), ".")
      : null,
    h("div", { class: "field" }, h("span", {}, "Try a model"),
      testBox(providers.find((p) => p.kind === "ollama" && p.models.length) ? `ollama:${providers.find((p) => p.kind === "ollama").models[0]}` : "haiku"),
      h("small", {}, "Sends one tiny read-only prompt through the agent and provider.")),
    h("details", {}, h("summary", {}, "Add a provider (another Ollama/LM Studio host, or an Anthropic-compatible API)"),
      h("div", { class: "grid mt-10" }, f("Name", name), f("Kind", kind), f("Base URL", url), f("API key env var", keyEnv), f("Default model", defModel)),
      h("div", { class: "row mt-8" }, h("button", { class: "primary", onClick: add }, "Add provider"))));
}

const PRESETS = (local) => [
  { label: "Retries on Opus", rules: [{ step: "^(fix|fix_tests|fix_ci|address_review)$", min_visit: 2, model: "opus" }] },
  { label: "Codex reviews Claude's code", rules: [{ step: "^review$", model: "codex" }] },
  ...(local ? [{ label: `Small jobs on ${local}`, rules: [{ step: "^(triage|learn)$", model: local }] }] : []),
];

function routingCard(cfg, specs, localSpec, form) {
  const rules = cfg.router.rules.map((r) => ({ ...r }));
  // The shared table draws the box and the head; the rules are mounted into its body.
  const rulesBox = domTable(["Step", "Flow", "From visit", "Agent", "Max plan risk", "Model", "Else", h("span", { class: "sr-only" }, "Actions")], [], { label: "Routing rules", class: "compact" });
  const body = rulesBox.querySelector("tbody");
  const defModel = input(cfg.default_model ?? "", { class: "mono", list: "models", placeholder: "Claude Code's default" });
  const fallback = input(cfg.router.fallback.join(", "), { class: "mono", placeholder: `e.g. codex, ${localSpec ?? "ollama:qwen3-coder"}` });
  const onRate = h("input", { type: "checkbox", class: "fit", checked: cfg.router.fallback_on.includes("rate_limit") });
  const onBudget = h("input", { type: "checkbox", class: "fit", checked: cfg.router.fallback_on.includes("budget") });

  const COLUMN = { step: "Step", flow: "Flow", min_visit: "From visit", agent: "Agent", max_risk: "Max plan risk", model: "Model", else: "Else" };
  // the inputs of each rule by key, filled by `cell` on every draw
  let ruleInputs = [];
  const cell = (r, key, attrs, i) => {
    const el = input(r[key] ?? "", { class: "mono", ...attrs, "aria-label": `${COLUMN[key]} of rule ${i + 1}`, onInput: (e) => {
      const v = e.target.value.trim();
      if (key === "min_visit" || key === "max_risk") r[key] = v ? Number(v) : undefined;
      else r[key] = v || undefined;
    } });
    ruleInputs[i][key] = el;
    return h("td", {}, el);
  };
  // Only steps whose own target runs on this agent (before the router).
  const agentCell = (r, i) => {
    const sel = h("select", { "aria-label": `${COLUMN.agent} of rule ${i + 1}`, onChange: (e) => { r.agent = e.target.value || undefined; } },
      [["", "any agent"], ["claude", "Claude Code steps"], ["codex", "Codex steps"], ["copilot", "Copilot steps"]].map(([v, t]) => h("option", { value: v }, t)));
    sel.value = r.agent ?? "";
    ruleInputs[i].agent = sel;
    return h("td", {}, sel);
  };
  const draw = () => {
    ruleInputs = rules.map(() => ({}));
    mount(body, rules.length ? rules.map((r, i) => h("tr", {},
      cell(r, "step", { placeholder: "any step (regex)" }, i),
      cell(r, "flow", { placeholder: "any flow (regex)" }, i),
      cell(r, "min_visit", { type: "number", min: 1, class: "mono w-70", placeholder: "1" }, i),
      agentCell(r, i),
      cell(r, "max_risk", { type: "number", min: 0, max: 100, class: "mono w-70", placeholder: "any" }, i),
      cell(r, "model", { list: "models", placeholder: "model spec" }, i),
      cell(r, "else", { list: "models", placeholder: "none" }, i),
      h("td", {}, h("button", { class: "small", title: "Move up", "aria-label": `Move rule ${i + 1} up`, disabled: i === 0, onClick: () => { rules.splice(i - 1, 0, rules.splice(i, 1)[0]); draw(); } }, "↑"),
        h("button", { class: "small danger", title: "Remove rule", "aria-label": `Remove rule ${i + 1}`, onClick: () => { rules.splice(i, 1); draw(); } }, glyph("✕"))))) :
      h("tr", {}, h("td", { colspan: 8, class: "muted" }, "No rules: steps use their own model, then the flow's, then the default.")));
  };
  draw();
  const everyInput = () => [defModel, fallback, ...ruleInputs.flatMap((x) => Object.values(x))];
  // the control a saved-config error names: `"rules", 2, "model"` is the model of rule 3
  const configField = (m) => {
    const rule = /"rules",\s*(\d+),\s*"(\w+)"/.exec(m);
    if (rule) return ruleInputs[Number(rule[1])]?.[rule[2]];
    return fieldFor(m, [[/default_model/, defModel], [/fallback/, fallback]]);
  };

  const save = async () => {
    const bad = rules.find((r) => !r.model);
    if (bad) {
      markInvalid(everyInput(), ruleInputs[rules.indexOf(bad)]?.model);
      return toast("Every rule needs a model", "error");
    }
    markInvalid(everyInput());
    // Snapshot first: the fields may change while the config loads.
    const snap = {
      default_model: defModel.value.trim() || undefined,
      router: {
        rules: rules.map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined && v !== ""))),
        fallback: fallback.value.split(",").map((s) => s.trim()).filter(Boolean),
        fallback_on: [onRate.checked && "rate_limit", onBudget.checked && "budget"].filter(Boolean),
      },
    };
    try {
      await changeConfig(form, (c) => { Object.assign(c, snap); });
    } catch (e) {
      markInvalid(everyInput(), configField(e.message));
      return toast(e.message, "error");
    }
    toast("Routing saved");
  };

  return section("Routing",
    h("p", { class: "muted flush" },
      "A model spec picks agent, provider and model: ", h("code", {}, "sonnet"), " · ", h("code", {}, "codex"), " · ", h("code", {}, "codex:gpt-5"), " · ",
      h("code", {}, "ollama:qwen3-coder"), " · ", h("code", {}, "codex:ollama:gpt-oss:20b"),
      ". The first matching rule wins — even over models set in flows and blocks. Otherwise: the step's model, the flow's default, then the default below.",
      " A rule with a max plan risk (0–100) matches only when the run's plan risk score is at or below it; a run with no score never matches.",
      " Else is a second model: it takes over once when the rule's model cannot be reached, runs out of time or gives no usable result."),
    f("Default model", defModel),
    h("div", {}, h("div", { class: "row mb-6" }, h("b", {}, "Rules"), h("span", { class: "spacer" }),
      ...PRESETS(localSpec).map((p) => h("button", { class: "small", onClick: () => { rules.push(...p.rules.map((r) => ({ ...r }))); draw(); } }, `+ ${p.label}`)),
      h("button", { class: "small", onClick: () => { rules.push({ model: "" }); draw(); } }, "+ Rule")),
      rulesBox),
    f("Fallback models", fallback, "Comma-separated, tried in order."),
    h("div", { class: "row" },
      h("label", { class: "row tight" }, onRate, h("span", {}, "Use them when a model hits a rate or usage limit")),
      h("label", { class: "row tight" }, onBudget, h("span", {}, BUDGET_FALLBACK_LABEL))),
    h("div", { class: "row" }, h("span", { class: "spacer" }), h("button", { class: "primary", onClick: save }, "Save routing")));
}

export async function renderModels(main) {
  // The page draws into its own box, so an answer that comes after another page was mounted cannot touch it.
  const box = h("div");
  mount(main, box);
  const page = (activePage = {});
  let gen = 0;
  const load = async () => {
    const mine = ++gen;
    mount(box, loadingState("Checking agents and providers…", { shape: "table" }));
    const [cfg, st] = await Promise.allSettled([api.config(), api.providers()]);
    if (mine !== gen || page !== activePage) return;
    if (cfg.status === "rejected") {
      mount(box, Number(cfg.reason?.status) === 403
        ? permissionState("You may not open the model settings.")
        : errorState(explainError(cfg.reason, { what: "The models page could not be loaded." }), { onRetry: load }));
      return;
    }
    const form = { version: configVersion(cfg.value) };
    const head = pageHeader({ layout: "toolbar", title: "Models", meta: h("span", { class: "muted" }, "Agents, providers and which model runs which step"),
      actions: [h("span", { class: "spacer" }), h("button", { onClick: load, "aria-label": "Reload" }, "↻")] });
    if (st.status === "rejected") {
      // The routing rules do not need the provider list: they stay usable and can be saved.
      const problem = explainError(st.reason, { what: "The agents and providers could not be checked.", safe: "Routing below still works and can be saved." });
      mount(box, head, rolesCard(), providersCard(cfg.value, [], load, problem, form), routingCard(cfg.value, specSuggestions([]), undefined, form));
      return;
    }
    void refreshModelLists(st.value);
    const specs = specSuggestions(st.value.providers);
    const localSpec = specs.find((s) => /^(ollama|lmstudio):/.test(s) && /coder|gpt-oss|devstral/.test(s)) ?? specs.find((s) => /^(ollama|lmstudio):/.test(s) && !/:(0\.5b|135m|1b)$/.test(s));
    mount(box, head, agentsCard(st.value.agents, load), rolesCard(), providersCard(cfg.value, st.value.providers, load, undefined, form), routingCard(cfg.value, specs, localSpec, form));
  };
  await load();
}

/** The provider a model spec runs on: the one it names, else the agent's own (codex → openai, copilot → github, others → anthropic). undefined for an empty spec. */
export function providerOfSpec(spec, names) {
  if (!spec?.trim()) return undefined;
  const parts = spec.trim().split(":");
  const agent = parts[0] === "claude" || parts[0] === "codex" || parts[0] === "copilot" ? parts.shift() : undefined;
  if (agent === "copilot") return "github";
  if (parts.length && names.includes(parts[0])) return parts[0];
  return agent === "codex" ? "openai" : "anthropic";
}

/** The lines that say where the config uses this provider. */
function routingUse(cfg, name, names) {
  const uses = (spec) => providerOfSpec(spec, names) === name;
  const out = [];
  if (uses(cfg.default_model)) out.push(`Default model: ${cfg.default_model}`);
  cfg.router.rules.forEach((r, i) => {
    if (uses(r.model)) out.push(`Rule ${i + 1}: ${r.step ?? "any step"} · ${r.flow ?? "any flow"}${r.min_visit ? ` · from visit ${r.min_visit}` : ""}${r.agent ? ` · ${r.agent} steps` : ""}${r.max_risk === undefined ? "" : ` · plan risk up to ${r.max_risk}`} → ${r.model}`);
    if (uses(r.else)) out.push(`Rule ${i + 1} else: ${r.step ?? "any step"} · ${r.flow ?? "any flow"} → ${r.else}`);
  });
  cfg.router.fallback.forEach((spec, i) => {
    if (uses(spec)) out.push(`Fallback ${i + 1}: ${spec}`);
  });
  return out;
}

/** The spec the test box starts with: it names the provider, so the test goes through this one and no other. */
function testSpecFor(name, p, cfg) {
  const model = p.models[0] ?? cfg.providers[name]?.default_model ?? (p.kind === "anthropic" ? "haiku" : undefined);
  // Always name the agent: a provider called "claude" or "codex" would otherwise be read as the agent.
  const agent = p.kind === "openai" ? "codex" : "claude";
  return [agent, name, model].filter(Boolean).join(":");
}

/** Settings of one provider. A built-in one (not in the config yet) keeps its kind: saving adds an override. */
function providerForm(name, entry, reload, builtin, form) {
  const kinds = builtin ? [entry.kind] : [...new Set(["ollama", "lmstudio", "anthropic-compatible", entry.kind].filter(Boolean))];
  const kind = h("select", {}, kinds.map((k) => h("option", { value: k }, k)));
  kind.value = entry.kind;
  const url = input(entry.base_url, { class: "mono", placeholder: "http://localhost:11434" });
  const keyEnv = input(entry.api_key_env, { class: "mono", placeholder: "MY_API_KEY (optional)" });
  const defModel = input(entry.default_model, { class: "mono", placeholder: "qwen3-coder" });
  const inputs = [kind, url, keyEnv, defModel];
  const save = async () => {
    markInvalid(inputs);
    const next = { kind: kind.value, base_url: url.value.trim() || undefined, api_key_env: keyEnv.value.trim() || undefined, default_model: defModel.value.trim() || undefined };
    try {
      await changeConfig(form, (c) => { c.providers[name] = { ...c.providers[name], ...next }; });
    } catch (e) {
      markInvalid(inputs, fieldFor(e.message, [[/base_url/, url], [/api_key_env/, keyEnv], [/default_model/, defModel], [/"kind"/, kind]]));
      return toast(e.message, "error");
    }
    toast(`Provider ${name} saved`);
    reload();
  };
  return h("div", {},
    builtin ? h("p", { class: "muted flush" }, `Built-in provider. Saving adds an entry with the same name to the config; its kind stays ${entry.kind}.`) : null,
    h("div", { class: "grid mt-10" }, f("Kind", kind), f("Base URL", url), f("API key env var", keyEnv), f("Default model", defModel)),
    h("div", { class: "row mt-8" }, h("button", { class: "primary", onClick: save }, builtin ? "Save override" : "Save provider")));
}

export async function renderModelDetail(main, name, { go = (hash) => { location.hash = hash; } } = {}) {
  const box = h("div");
  mount(main, box);
  const page = (activePage = {});
  const back = { href: "#/models", label: "Back to Models" };
  let gen = 0;
  const load = async () => {
    const mine = ++gen;
    mount(box, loadingState("Checking the provider…", { shape: "detail" }));
    const [cfg, st] = await Promise.allSettled([api.config(), api.providers()]);
    if (mine !== gen || page !== activePage) return;
    if (cfg.status === "rejected") {
      mount(box, Number(cfg.reason?.status) === 403
        ? permissionState("You may not open the model settings.", back)
        : errorState(explainError(cfg.reason, { what: "The provider could not be loaded." }), { onRetry: load, back }));
      return;
    }
    if (st.status === "rejected") {
      mount(box, errorState(explainError(st.reason, { what: "The provider could not be checked." }), { onRetry: load, back }));
      return;
    }
    const c = cfg.value;
    const form = { version: configVersion(c) };
    const p = st.value.providers.find((x) => x.name === name);
    if (!p) {
      mount(box, h("div", { class: "empty" }, h("p", {}, "This provider is not set up."), h("a", { href: "#/models" }, "Back to Models")));
      return;
    }
    void refreshModelLists(st.value);
    test.marks = undefined;
    const inConfig = Object.hasOwn(c.providers, name);
    const used = routingUse(c, name, st.value.providers.map((x) => x.name));
    const head = pageHeader({ layout: "toolbar", title: name, meta: [okPill(p.ok), h("span", { class: "muted" }, p.detail)],
      actions: [h("span", { class: "spacer" }), h("button", { onClick: load, "aria-label": "Reload" }, "↻")] });
    const settings = section("Settings",
      h("p", { class: "muted flush" }, [p.kind, p.base_url, p.agents.length ? `Used by: ${p.agents.join(", ")}` : null].filter(Boolean).join(" · ")),
      p.models.length ? h("div", { class: "row tighter" }, p.models.map((m) => h("span", { class: "pill mono" }, m))) : h("span", { class: "muted" }, "—"),
      providerForm(name, inConfig ? c.providers[name] : { kind: p.kind, base_url: p.base_url }, load, !inConfig, form));
    const tryIt = section("Try a model",
      testBox(testSpecFor(name, p, c), name),
      h("small", {}, "Sends one tiny read-only prompt through the agent and provider."));
    const routing = section("Use in routing",
      used.length ? h("ul", {}, used.map((line) => h("li", {}, line))) : h("p", { class: "muted flush" }, "No default, rule or fallback uses this provider."),
      h("a", { href: "#/models" }, "Change routing on the Models page"));
    const remove = async () => {
      const ok = await confirmDialog({ title: `Remove provider ${name}?`, text: "Rules and fallbacks that name it stop working. You can add it again later.", confirm: "Remove provider" });
      if (!ok) return;
      try {
        await changeConfig(form, (cur) => { delete cur.providers[name]; });
      } catch (e) {
        return toast(e.message, "error");
      }
      toast(`Provider ${name} removed`);
      go("#/models");
    };
    const danger = inConfig ? section("Danger",
      h("p", { class: "muted flush" }, "Removes this provider from the config. Rules that name it stop working."),
      h("button", { class: "danger", onClick: remove }, "Remove provider")) : null;
    mount(box, head, settings, tryIt, routing, danger);
  };
  await load();
}
