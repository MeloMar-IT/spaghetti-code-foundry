// The Deploy control of an environment (#1790): ask the server for a dry run (it names the commit), confirm, then deploy that exact commit.
import { api } from "./api.js";
import { confirmDialog, h, mount } from "./dom.js";
import { explainError } from "./states.js";

const OPEN = ["starting", "queued", "running"];
const RUN_LINK = "https://github.com/";
export const POLL_MS = 10_000;

/** One plain line about a deploy: its state, a fixed reason when there is one, the short commit and the ref. */
export function deployText(d) {
  const state = typeof d?.state === "string" ? d.state : "unknown";
  const reason = typeof d?.reason === "string" && d.reason !== "" ? `: ${d.reason}` : "";
  const commit = typeof d?.commit === "string" ? ` · ${d.commit.slice(0, 7)}${typeof d?.ref === "string" ? ` (${d.ref})` : ""}` : "";
  return `Deploy: ${state}${reason}${commit}`;
}

/** The link to the run: only an address on github.com. */
function runLink(url) {
  return typeof url === "string" && url.startsWith(RUN_LINK) ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, "Run on GitHub") : null;
}

/**
 * The deploy line and the Deploy control of one environment. `deploy` is the stored deploy (or undefined). With `readOnly` only the
 * line is shown. `a` is the API, `ask` the confirmation dialog; `pollMs` 0 turns the polling off.
 */
export function deployControls(repoId, env, { deploy, readOnly = false, a = api, ask = confirmDialog, pollMs = POLL_MS } = {}) {
  const line = h("div", { role: "status" });
  const problem = h("div", { class: "status bad", role: "alert" });
  const inputId = `deploy-ref-${repoId}-${env}`;
  const input = h("input", { id: inputId, type: "text", value: "develop", size: 24 });
  const button = h("button", { type: "button" }, "Deploy…");
  const el = h("div", { class: "stack" },
    line,
    problem,
    readOnly ? null : h("div", { class: "field" },
      h("label", { for: inputId }, "Branch or commit"),
      h("div", { class: "row" }, input, button)));
  let timer;
  let busy = false;

  const show = (d) => {
    mount(line, d ? h("span", {}, deployText(d), " ", runLink(d.url)) : null);
    clearTimeout(timer);
    if (d && OPEN.includes(d.state) && pollMs > 0) timer = setTimeout(poll, pollMs);
  };
  const say = (text) => { problem.textContent = text; };
  function poll() {
    if (el.isConnected === false) return;
    Promise.resolve().then(() => a.repoDeploys(repoId)).then(
      (v) => { say(""); show(Array.isArray(v?.deploys) ? v.deploys.find((d) => d.environment === env) : undefined); },
      () => { say("Could not read the stored deploys."); timer = setTimeout(poll, pollMs); });
  }

  const press = async () => {
    if (busy) return;
    busy = true;
    button.disabled = true;
    say("");
    try {
      const ref = String(input.value ?? "").trim();
      const plan = await a.deployEnvironment(repoId, env, ref, true);
      const text = `Deploy commit ${String(plan.commit).slice(0, 7)} (${plan.ref}) to ${env}? This starts ${plan.workflow} on GitHub.`;
      if (!(await ask({ title: `Deploy to ${env}?`, text, confirm: "Yes, deploy", danger: true }))) return;
      const done = await a.deployEnvironment(repoId, env, plan.commit, false);
      show(done?.deploy);
    } catch (e) {
      say(explainError(e, { what: "Could not deploy." }).what);
    } finally {
      busy = false;
      button.disabled = false;
    }
  };
  button.addEventListener("click", () => { void press(); });
  show(deploy);
  return el;
}
