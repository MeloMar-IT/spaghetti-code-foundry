// The pure parts of the Campaigns pages: words, counts, links, spend text and form parsing. No DOM, no api.
// The server decides which rows a person may see; this file only turns the answer into words.

const STATES = {
  draft: ["Draft", "neutral"],
  dry_run: ["Dry run", "running"],
  awaiting_approval: ["Waits for approval", "waiting"],
  running: ["Running", "running"],
  cap_reached: ["Cap reached", "warning"],
  paused: ["Paused", "waiting"],
  stopped: ["Stopped", "disabled"],
  finished: ["Finished", "success"],
  taken_back: ["Taken back", "disabled"],
};
export const CAMPAIGN_STATES = Object.keys(STATES);

/** The state of a campaign in words, and the semantic of its pill. An unknown state shows as its own text. */
export function campaignStateView(state) {
  if (Object.hasOwn(STATES, state)) return { word: STATES[state][0], semantic: STATES[state][1] };
  return { word: String(state ?? ""), semantic: "neutral" };
}

const REPO = {
  queued: ["Queued", "neutral"],
  building: ["Building", "running"],
  pull_request: ["Pull request", "accent"],
  waiting: ["Waiting", "waiting"],
  pending: ["Filing", "running"],
  done: ["Done", "success"],
  failed: ["Failed", "danger"],
  not_watched: ["Not watched", "disabled"],
  not_filed: ["Not filed yet", "neutral"],
};
/** The states of a repository row, in the order the counts show them. */
export const REPO_STATES = Object.keys(REPO);

/** A repository row's state: `{ id, word, semantic }`. A row without a state is not filed yet. */
export function repoStateView(row) {
  const id = typeof row?.state === "string" && row.state ? row.state : "not_filed";
  if (Object.hasOwn(REPO, id)) return { id, word: REPO[id][0], semantic: REPO[id][1] };
  return { id, word: id, semantic: "neutral" };
}

/** Non-zero counts per repository state: known states in order, unknown ones after. */
export function stateCounts(repos) {
  const counts = new Map();
  for (const r of repos ?? []) {
    const v = repoStateView(r);
    counts.set(v.id, { ...v, count: (counts.get(v.id)?.count ?? 0) + 1 });
  }
  const known = REPO_STATES.filter((id) => counts.has(id)).map((id) => counts.get(id));
  const other = [...counts.keys()].filter((id) => !REPO_STATES.includes(id)).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)).map((id) => counts.get(id));
  return [...known, ...other];
}

/** "3 repositories: 1 Done, 2 Not filed yet", with a note when rows are not shown. */
export function countsText(repos, hidden = 0) {
  const n = repos?.length ?? 0;
  let text = n === 0 ? "No repositories" : `${n} ${n === 1 ? "repository" : "repositories"}: ${stateCounts(repos).map((c) => `${c.count} ${c.word}`).join(", ")}`;
  if (hidden > 0) text += `. ${hidden} more ${hidden === 1 ? "is" : "are"} outside your workspaces and not shown.`;
  return text;
}

/** "$12.34", or "" when the number is not finite. */
export function usd(n) {
  return typeof n === "number" && Number.isFinite(n) ? `$${n.toFixed(2)}` : "";
}

/** The money spent against the cap. "" without a cap. */
export function spendText(view) {
  if (typeof view?.capUsd !== "number") return "";
  if (typeof view.spentUsd !== "number") return `Cap ${usd(view.capUsd)}; the spend cannot be read right now`;
  return `${usd(view.spentUsd)} of ${usd(view.capUsd)} spent`;
}

const ISSUE_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+$/;
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

/** The story of a row: its number as text, and a link only for a checked GitHub address (a local story is plain text). */
export function storyLink(row) {
  if (typeof row?.issue !== "number") return null;
  return { text: `#${row.issue}`, href: typeof row.url === "string" && ISSUE_URL.test(row.url) ? row.url : "" };
}

/** The pull request of a row, only for a checked GitHub address. */
export function pullRequestLink(row) {
  const url = row?.pullRequest;
  if (typeof url !== "string" || !PR_URL.test(url)) return null;
  return { text: `#${url.slice(url.lastIndexOf("/") + 1)}`, href: url };
}

/** What a row says about a failure: its stored reason, or for a failed row the status text. "" for the others. */
export function failureReason(row) {
  const id = repoStateView(row).id;
  if (id === "failed" || id === "not_watched" || id === "pending") {
    if (typeof row.reason === "string" && row.reason) return row.reason;
    if (id === "failed" && typeof row.status === "string" && row.status) return row.status;
  }
  return "";
}

/** One entry per repository of the answer. */
export function repoRows(view) {
  return (view?.repos ?? []).map((r) => {
    const state = repoStateView(r);
    const reason = failureReason(r) || (state.id === "failed" ? "No reason recorded" : "");
    return { name: String(r.name ?? ""), state, story: storyLink(r), pullRequest: pullRequestLink(r), reason };
  });
}

/** The approve form is shown only where the server accepts an approval. */
export const approveFormShown = (state) => state === "awaiting_approval" || state === "cap_reached";
export const startShown = (state) => state === "draft";

export const CONTROLS = ["pause", "resume", "stop", "take-back"];
const STARTED = ["dry_run", "awaiting_approval", "running", "cap_reached", "paused"];
const CONTROL_STATES = {
  pause: ["running", "cap_reached"],
  resume: ["paused"],
  stop: STARTED,
  "take-back": [...STARTED, "stopped", "finished"],
};

/** The control buttons shown for a state: the actions the server accepts there, in a fixed order. */
export function controlsShown(state) {
  return CONTROLS.filter((c) => CONTROL_STATES[c].includes(state));
}

const NOT_REVERTED = "Merged pull requests are listed, not reverted.";
const list = (v) => (Array.isArray(v) ? v : []);
const count = (v) => list(v).length;

/** The take-back preview as items for the dialog. Links only for checked GitHub addresses. */
export function takeBackItems(preview) {
  return {
    stories: list(preview?.stories).map((s) => ({
      name: String(s?.name ?? ""),
      story: storyLink({ issue: s?.issue, url: s?.url }),
      pullRequests: list(s?.pullRequests).map((p) => pullRequestLink({ pullRequest: p?.url })).filter((p) => p !== null),
      cancel: count(s?.cancel),
      running: count(s?.running),
    })),
    unknown: list(preview?.unknown).map((n) => String(n)),
    notFiled: list(preview?.notFiled).map((n) => String(n)),
    notReverted: typeof preview?.notReverted === "string" && preview.notReverted ? preview.notReverted : NOT_REVERTED,
  };
}

/** Plain words for a call that got no answer (a timeout or no connection). "" for any other error. */
export function noAnswerText(e) {
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return "The server did not answer in time. It may still have done it, so the page reads the state again.";
  if (e?.name === "TypeError") return "The server could not be reached. The page reads the state again.";
  return "";
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** "2 stories were skipped and left alone: a/b (reason); c/d." The reasons come from the server, shown as text only. */
function skippedSentence(items, how) {
  const names = items.map((s) => `${String(s?.name ?? "")}${typeof s?.reason === "string" && s.reason ? ` (${s.reason})` : ""}`);
  return `${plural(items.length, "change was", "changes were")} skipped and ${how}: ${names.join("; ")}.`;
}

/** The status line after a control call, with the partial failures next to the successes. */
export function controlDoneText(action, answer) {
  if (action === "pause") return "The campaign is paused. Changes already filed go on.";
  if (action === "resume") return "The campaign runs again.";
  const stories = list(answer?.stories);
  if (action === "stop") {
    const removed = stories.filter((s) => s?.label === "removed").length;
    const failed = stories.filter((s) => s?.label === "failed").length;
    const parts = [`The campaign is stopped. ${plural(removed, "trigger label", "trigger labels")} removed.`];
    if (failed) parts.push(`${plural(failed, "label", "labels")} could not be changed now; the server tries again.`);
    const skippedLabels = stories.filter((s) => s?.label === "skipped");
    if (skippedLabels.length) parts.push(skippedSentence(skippedLabels, "left as they are"));
    if (count(answer?.unknown)) parts.push(`${plural(count(answer.unknown), "repository is", "repositories are")} still checked; their filing is not known yet.`);
    return parts.join(" ");
  }
  const prs = stories.flatMap((s) => list(s?.pullRequests));
  const closed = stories.filter((s) => s?.story === "closed").length;
  const prClosed = prs.filter((p) => p?.state === "closed").length;
  const runs = stories.reduce((n, s) => n + count(s?.cancelled), 0);
  const parts = [`Taken back: ${plural(closed, "change", "changes")} closed, ${plural(prClosed, "pull request", "pull requests")} closed, ${plural(runs, "run", "runs")} cancelled.`];
  const merged = count(answer?.merged);
  if (merged) parts.push(`${plural(merged, "merged pull request is", "merged pull requests are")} left as they are.`);
  const skipped = stories.filter((s) => s?.story === "skipped");
  if (skipped.length) parts.push(skippedSentence(skipped, "left alone"));
  const failed = stories.filter((s) => s?.story === "failed").length + prs.filter((p) => p?.state === "failed").length;
  if (failed) parts.push(`${plural(failed, "item", "items")} could not be closed; the server tries again.`);
  const unknown = stories.filter((s) => s?.story === "unknown").length || count(answer?.unknown);
  if (unknown) parts.push(`${plural(unknown, "repository is", "repositories are")} still checked; their filing is not known yet.`);
  return parts.join(" ");
}

const WHOLE = /^\d+$/;

/** The approve form: `{ body }` or `{ errors: { parallel?, cap? } }`. An empty parallel is left out; the cap is required. */
export function parseApproveForm(input) {
  const { parallel = "", cap = "" } = input ?? {};
  const errors = {};
  const body = {};
  const p = String(parallel).trim();
  if (p !== "") {
    const n = WHOLE.test(p) ? Number.parseInt(p, 10) : Number.NaN;
    if (Number.isNaN(n) || n < 1 || n > 20) errors.parallel = "Give a whole number from 1 to 20, or leave it empty.";
    else body.parallel = n;
  }
  const c = String(cap).trim();
  const amount = c === "" ? Number.NaN : Number(c);
  if (c === "") errors.cap = "Give the most you want to spend, in dollars.";
  else if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) errors.cap = "Give an amount above 0 and up to 1000000.";
  else body.capUsd = amount;
  return Object.keys(errors).length ? { errors } : { body };
}

/** The start control: an empty value leaves the number out; otherwise a whole number from 1 to 5. */
export function parseStartForm(input) {
  const v = String(input?.dryRun ?? "").trim();
  if (v === "") return { body: {} };
  const n = WHOLE.test(v) ? Number.parseInt(v, 10) : Number.NaN;
  if (Number.isNaN(n) || n < 1 || n > 5) return { errors: { dryRun: "Give a whole number from 1 to 5, or leave it empty." } };
  return { body: { dryRun: n } };
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const length = (s) => [...s].length;

/** The create form: `{ body }` or `{ errors: { title?, text?, repos?, search? } }`. The server checks everything again. */
export function parseCreateForm(input) {
  const { title = "", text = "", repos = "", search = "" } = input ?? {};
  const errors = {};
  const t = String(title).trim();
  if (t === "" || length(t) > 200) errors.title = "Give a title of 1 to 200 characters.";
  else if (CONTROL.test(t)) errors.title = "The title cannot have line breaks or tabs.";
  const x = String(text).trim();
  if (x === "" || length(x) > 20_000) errors.text = "Describe the change in 1 to 20000 characters.";
  else if (CONTROL.test(x)) errors.text = "Write the change as one paragraph: line breaks and tabs are not allowed.";
  const names = String(repos).split(/[\n,]/).map((n) => n.trim()).filter(Boolean);
  const s = String(search).trim();
  if (names.length && s) errors.repos = "Give repository names or a search, not both.";
  else if (!names.length && !s) errors.repos = "Give repository names or a search.";
  else if (names.length > 200) errors.repos = "Give at most 200 repositories.";
  else if (length(s) > 100) errors.search = "Give a search of at most 100 characters.";
  if (Object.keys(errors).length) return { errors };
  return { body: { title: t, text: x, ...(names.length ? { repos: names } : { search: s }) } };
}

export const campaignHref = (id) => `#/campaigns/${encodeURIComponent(String(id))}`;

/** One row per campaign of the list, in the order the server sent (newest first). */
export function listRows(list) {
  return (list?.campaigns ?? []).map((c) => ({
    id: c.id,
    href: campaignHref(c.id),
    title: String(c.title ?? ""),
    state: campaignStateView(c.state),
    repos: c.repos?.length ?? 0,
    hidden: c.hiddenRepos ?? 0,
    created: typeof c.created === "string" ? c.created.slice(0, 10) : "",
  }));
}
