import { h, timeAgo } from "./dom.js";

// The red marks of the admin Home (#1021): one line per GitHub repository that has a red workflow on develop or main, from what
// the server last read (GET /api/repos/:id/ci, no call to GitHub). Read-only. A repository with no red workflow is not shown, and
// the block is not drawn at all when nothing is red. Texts are written here from names and times; story links are github.com only.

const str = (v) => (typeof v === "string" ? v : "");

/**
 * `entries`: [{ repo: { id, github }, view }] with `view` the answer of the CI route (or null when it could not be read).
 * Returns { repos: [{ id, name, reds: [{ branch, workflow, since, story? }] }], unread }: the red repositories, sorted by name.
 */
export function ciModel(entries) {
  const repos = [];
  let unread = 0;
  for (const { repo, view } of Array.isArray(entries) ? entries : []) {
    if (!view) { unread++; continue; }
    const reds = [];
    for (const b of Array.isArray(view.branches) ? view.branches : []) {
      for (const r of Array.isArray(b?.red) ? b.red : []) {
        const url = str(r?.story?.url);
        reds.push({
          branch: str(b.branch), workflow: str(r?.workflow), since: str(r?.since),
          ...(r?.story && url.startsWith("https://github.com/") ? { story: { issue: r.story.issue, url } } : {}),
        });
      }
    }
    if (reds.length) repos.push({ id: str(repo?.id), name: str(repo?.github) || str(repo?.id), reds });
  }
  repos.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { repos, unread };
}

/** The section, or null when no repository is red. */
export function ciView(model, { focus = "home" } = {}) {
  if (!model.repos.length) return null;
  return h("section", { class: "home-section" },
    h("h2", {}, "GitHub CI"),
    h("ul", { class: "home-list" }, model.repos.map((r) => h("li", { class: "home-row" },
      h("div", { class: "home-main" },
        h("span", { class: "status bad", role: "img", "aria-label": "red" }, "Red"), " ",
        h("a", { href: `#/repos/${encodeURIComponent(r.id)}`, "data-focus": `${focus}-ci-${r.id}` }, r.name),
        r.reds.map((x) => h("div", { class: "muted" },
          `${x.workflow} on ${x.branch} fails${x.since ? ` since ${timeAgo(x.since)}` : ""}`,
          x.story ? [" · bug-fix change ", h("a", { href: x.story.url, target: "_blank", rel: "noopener noreferrer" }, `#${x.story.issue}`)] : null)))))));
}
