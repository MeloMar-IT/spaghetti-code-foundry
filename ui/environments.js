// Environments (#1813): what GitHub's deployments say is live in each environment of a repository. The list is the admin's (#1812).
import { api } from "./api.js";
import { h, mount, timeAgo } from "./dom.js";
import { deployControls } from "./environment-deploy.js";
import { errorState, explainError, loadingState } from "./states.js";

export const NO_PRODUCTION = "no production environment set";
const BAD = "the answer could not be read";

/** One plain line about what is deployed. */
export function deployedText(d) {
  if (d?.state === "deployed" && typeof d.sha === "string") {
    return `Commit ${d.sha.slice(0, 7)} · ${d.at ? `deployed ${timeAgo(d.at)}` : "time not known"}`;
  }
  if (d?.state === "none") return "Nothing deployed yet";
  if (d?.state === "unknown" && typeof d.reason === "string") return `Unknown: ${d.reason}`;
  return `Unknown: ${BAD}`;
}

/** The address: a link only for https, text for anything else. */
function addressOf(url) {
  if (typeof url !== "string" || url === "") return null;
  if (url.startsWith("https://")) return h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, url);
  return h("span", {}, url);
}

/** The Environments section. `admin` adds the editor. Its buttons carry no data-action, so the page's one-action lock leaves them alone. */
export function environmentsPart(id, opts) {
  const admin = opts?.admin === true;
  const el = h("div", {});
  let loads = 0;
  const textId = `environments-${id}`;
  let deploys = []; // null when the stored deploys could not be read
  let rollbacks = []; // the open rollback proposals (#1793); null when they could not be read
  const draw = (v, problem, typed) => {
    const list =Array.isArray(v?.environments) ? v.environments : [];
    const saved = Array.isArray(v?.list) ? v.list : [];
    const area = h("textarea", { id: textId, rows: 10, cols: 60 });
    area.value = typed ?? (saved.length > 0 ? JSON.stringify(saved, null, 2) : "");
    const previewId = `preview-env-${id}`;
    const previewInput = h("input", { id: previewId, type: "text", maxlength: 40, size: 24, value: typeof v?.preview_environment === "string" ? v.preview_environment : "" });
    const save = () => {
      const my = ++loads;
      const text = area.value;
      const preview = previewInput.value.trim();
      Promise.resolve().then(() => api.setRepoEnvironments(id, text, preview)).then(
        () => { if (my === loads) reload(); },
        (e) => { if (my === loads) draw(v, explainError(e, { what: "Could not save the environments." }).what, text); });
    };
    mount(el,
      v?.error ? h("div", { class: "status bad" }, v.error) : null,
      list.length === 0 ? h("p", { class: "muted" }, "No environments are named for this repository.") : null,
      list.map((e) => h("div", { class: "environment" },
        h("strong", {}, e.production ? `${e.name} (production)` : String(e.name)),
        h("div", {}, deployedText(e.deployed)),
        e.deployed?.state === "deployed" ? addressOf(e.deployed.url) : null,
        deployControls(id, String(e.name), {
          deploy: (deploys ?? []).find((d) => d.environment === e.name),
          rollback: (rollbacks ?? []).find((r) => r.environment === e.name),
          onChange: reload,
          readOnly: opts?.readOnly === true,
        }))),
      deploys === null ? h("p", { class: "muted" }, "Could not read the stored deploys.") : null,
      rollbacks === null ? h("p", { class: "muted" }, "Could not read the rollback proposals.") : null,
      list.length > 0 && !list.some((e) => e.production === true) ? h("p", { class: "muted" }, `Production: ${NO_PRODUCTION}.`) : null,
      v?.readAt ? h("p", { class: "muted" }, `Read from GitHub ${timeAgo(v.readAt)}`) : null,
      problem ? h("div", { class: "status bad" }, problem) : null,
      h("div", { class: "row" }, h("button", { type: "button", onClick: reload }, "Read again")),
      !admin && typeof v?.preview_environment === "string" ? h("p", { class: "muted" }, `Preview environment: ${v.preview_environment}`) : null,
      admin ? h("div", { class: "field" },
        h("label", { for: textId }, "Environments (YAML or JSON)"),
        area,
        h("label", { for: previewId }, "Preview environment (name of an environment with a workflow; empty for none)"),
        previewInput,
        h("div", { class: "row" }, h("button", { type: "button", onClick: save }, "Save"))) : null);
  };
  function reload() {
    const my = ++loads;
    mount(el, loadingState("Loading the environments…", { rows: 2 }));
    // the deploy lines are an extra: a failure does not stop the page, but it is said
    const stored = Promise.resolve().then(() => api.repoDeploys(id)).then(
      (d) => ({ deploys: Array.isArray(d?.deploys) ? d.deploys : [], rollbacks: Array.isArray(d?.rollbacks) ? d.rollbacks : d?.rollbacks === null ? null : [] }),
      () => ({ deploys: null, rollbacks: [] }));
    Promise.resolve().then(() => api.repoEnvironments(id)).then(
      async (v) => { const d = await stored; if (my === loads) { deploys = d.deploys; rollbacks = d.rollbacks; draw(v); } },
      (e) => {
        if (my !== loads) return;
        mount(el, errorState(explainError(e, { what: "Could not load the environments.", safe: "The rest of the page is shown." }), { onRetry: reload }));
      });
  }
  reload();
  return { el };
}
