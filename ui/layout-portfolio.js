// Atlas on the Changes list (Advanced and Admin): the portfolio above the list the page already has. It shows only the
// repositories and runs that the server gives this account.
import { api } from "./api.js";
import { h, mount, timeAgo } from "./dom.js";
import { homeModel, projectsModel, runPhase } from "./simple-model.js";
import { layoutAdmin, layoutHome, title } from "./layout-screens.js";
import { repoActivity } from "./layout-activity.js";

export function portfolio({ a = api, owner = "" } = {}) {
  const el = h("div", { class: "layout-screen ls-portfolio" });
  void Promise.all([a.repos(), a.runs(), a.queue()]).then(([repos, runs, queue]) => {
    const model = homeModel(runs, queue?.pending, repos, projectsModel(repos, runs, queue?.pending));
    const phased = (runs ?? []).map((r) => ({ ...r, phaseKey: runPhase(r)?.key }));
    const home = layoutHome("atlas", model, { runs: phased, focus: "atlas-portfolio" });
    const blocks = ["a-feature", "a-working", "a-counts"].map((c) => [...home.children].find((n) => String(n.getAttribute?.("class") ?? "").includes(c)));
    const rows = repoActivity(repos, runs, timeAgo).map((r, i) => ({ ...r, owner: repos[i]?.account?.name ?? (owner || "You") }));
    const table = [...layoutAdmin("atlas", { tiles: [], tabs: [], rows, problems: {} }).children].find((n) => String(n.getAttribute?.("class") ?? "").includes("a-table"));
    mount(el, title("Your work, with the detail.", "A clear view across projects, without losing the next action."), ...blocks, table);
  }, () => {}); // the list below stays complete, and shows its own failure
  return el;
}
