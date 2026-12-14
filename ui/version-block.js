import { h } from "./dom.js";
import { timeText } from "./turn.js";

// The Version block of the admin Home: the running version, the last update, how main compares with the running commit and
// what self-update does. Read-only. Every text is written here from the fields of `health.selfUpdate`; `health.update`
// is never read, because its text can hold test names, paths and the repository.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n) => String(n).padStart(2, "0");

/** "28 Nov, 12:49", also for today; "" for no valid time. */
function dayTime(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return "";
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const short = (sha) => String(sha ?? "").slice(0, 7);
const own = (table, key) => (Object.hasOwn(table, key) ? table[key] : undefined);

const COMPARED = {
  same: () => "This is the newest version",
  newer: (sha, date) => `A newer version is waiting: ${sha}${date ? ` (${date})` : ""}`,
  behind: (sha) => `The running version has commits that are not on main (main is at ${sha}).`,
  diverged: (sha) => `The running version and main (${sha}) have gone different ways.`,
  unknown: (sha) => `Main is at ${sha}; it is not known whether that is newer.`,
};

const FAILED = {
  install: () => "its install failed",
  build: () => "its build failed",
  test: (f) => (f.tries > 1 ? `its tests failed ${f.tries} times` : "its tests failed"),
  apply: () => "it could not be installed",
  start: (f) => `it did not start healthy and the Foundry went back to ${f.back ? short(f.back) : "the previous version"}`,
};

const failedWhy = (f) => (f && own(FAILED, f.stage)?.(f)) || "it failed before";

const CANNOT = "Self-update cannot update";
const BLOCKED = {
  broken_state: () => "Self-update is stopped: its record could not be read. Check the checkout (git status, git log), then delete self-update.json in the data folder.",
  needs_repair: ({ failed: f }) => `Self-update is stopped: the update to ${f ? short(f.commit) : "a new version"} failed and the Foundry could not go back to ${f?.back ? short(f.back) : "the version before it"}. Repair the checkout by hand (git status, npm ci, npm run build), then delete self-update.json in the data folder.`,
  not_git: () => "Self-update does nothing: the Foundry does not run from a git checkout.",
  unsupervised: () => "Self-update does nothing: stop and start the Foundry once, so that it can go back after a bad update.",
  wrong_repo: () => "Self-update does nothing: the origin of the checkout is not the configured repository.",
  unreachable: () => "Self-update does nothing: main could not be read from GitHub.",
  not_main: () => `${CANNOT}: the checkout is not on main.`,
  local_changes: () => `${CANNOT}: the checkout has local changes.`,
  no_fast_forward: () => `${CANNOT}: the checkout has commits that are not on main.`,
  slot_wait: () => "The tests of the update did not start: no test slot could be taken. The Foundry tries again at a later check; this is not a failed try.",
  calm_wait: () => "The new version did not start in time on a busy machine; it is installed again once the machine is calm.",
  needs_restart: () => "Stop and start the Foundry once, so that it can try this update again.",
  later_wait: ({ commit, failed: f, nextAt }) => {
    const t = timeText(nextAt);
    return `${CANNOT}${commit ? ` to ${short(commit)}` : ""} yet: ${failedWhy(f)}. It looked like a busy machine; the Foundry tries it again ${t ? `at ${t}` : "later"}.`;
  },
  image_wait: ({ commit, nextAt }) => {
    const t = timeText(nextAt);
    return `${CANNOT}${commit ? ` to ${short(commit)}` : ""} yet: the run image of its version could not be fetched. The running version stays; the Foundry tries again ${t ? `at ${t}` : "later"}.`;
  },
  later_calm: ({ commit, failed: f }) => `${CANNOT}${commit ? ` to ${short(commit)}` : ""} yet: ${failedWhy(f)}. It looked like a busy machine; it is tried again once the machine is calm.`,
  failed_before: ({ commit, failed: f }) => {
    const why = failedWhy(f);
    const retry = f?.stage === "start" ? ' "scf update retry" tries it again.' : "";
    return `${CANNOT}${commit ? ` to ${short(commit)}` : ""}: ${why}. The Foundry waits for a newer commit on main.${retry}`;
  },
};

function runningText(health) {
  const v = health.version;
  const date = v ? dayTime(v.date) : "";
  const name = v ? (typeof v.tag === "string" && v.tag ? `${v.tag} (${short(v.commit)})` : short(v.commit)) : "";
  const parts = [v ? `${name}${date ? ` (${date})` : ""}` : "", health.package ? `version ${health.package}` : ""].filter(Boolean);
  return parts.length ? `Running: ${parts.join(", ")}` : "The running version is not known.";
}

/** The lines of what self-update does now. */
function stageLines(stage) {
  const at = (iso, word) => {
    const t = timeText(iso);
    return t ? ` ${word} ${t}` : "";
  };
  switch (stage?.kind) {
    case undefined: return [];
    case "building": {
      const lines = [{ key: "stage", text: `Being built and tested${at(stage.since, "since")}` }];
      const t = stage.tests;
      // a total below what is done is wrong (a later commit can count its files differently): leave it out
      if (t?.done > 0) {
        const total = t.total >= t.done ? t.total : undefined;
        lines.push({ key: "tests", text: `${t.done}${total ? ` of ${total}` : ""} test file${(total ?? t.done) === 1 ? "" : "s"} done` });
      }
      return lines;
    }
    case "tested": return [{ key: "stage", text: "Tested; installed when the active runs are done", ...(stage.runs?.length ? { runs: [...stage.runs] } : {}) }];
    case "retry": {
      const next = timeText(stage.nextAt);
      return [{ key: "stage", text: `Tests failed (try ${stage.tries} of ${stage.of})${next ? `; next try at ${next}` : ""}` }];
    }
    case "restarting": return [{ key: "stage", text: "Restarting" }];
    case "off": return [{ key: "stage", text: stage.reason === "container" ? "Updates come from the image: change the image tag." : "Self-update is off." }];
    case "blocked": return [{ key: "stage", text: own(BLOCKED, stage.reason)?.(stage) ?? `${CANNOT}.` }];
    default: return [];
  }
}

/** The lines of the block. `health`: the last good answer; `failed`: the newest request failed. */
export function versionModel(health, { failed = false } = {}) {
  if (!health) return { lines: [{ key: "state", text: failed ? "The version could not be read." : "Loading the version…" }] };
  const lines = [{ key: "running", text: runningText(health) }];
  const s = health.selfUpdate;
  if (!s) {
    lines.push({ key: "stage", text: "Self-update does not run on this server." });
    return { lines };
  }
  const last = s.last;
  const on = last ? dayTime(last.at) : "";
  lines.push({ key: "last", text: last ? `Updated from ${short(last.from)} to ${short(last.to)}${on ? ` on ${on}` : ""}` : "No update was installed yet." });
  const m = s.main;
  const compared = m ? own(COMPARED, m.relation)?.(short(m.commit), dayTime(m.date)) : undefined;
  if (compared) lines.push({ key: "main", text: compared });
  if (m?.relation === "newer" && m.checkedOut) lines.push({ key: "checkout", text: "The checkout already has it, but the running Foundry does not." });
  if (!s.checkedAt && s.stage?.kind !== "off") lines.push({ key: "main", text: "Not checked yet whether main has a newer version." });
  lines.push(...stageLines(s.stage));
  return { lines };
}

/** The section on the page. Its only links are the runs a tested update waits for. */
export function versionView(model, { focus = "home" } = {}) {
  return h("section", { class: "home-section" },
    h("h2", {}, "Version"),
    h("ul", { class: "home-list" }, model.lines.map((line) => h("li", { class: "home-row" },
      h("div", { class: "home-main" }, line.text,
        line.runs ? h("div", {}, "Waiting for: ", line.runs.map((id) => [h("a", { href: `#/runs/${id}`, "data-focus": `${focus}-version-run-${id}` }, id), " "])) : null)))));
}
