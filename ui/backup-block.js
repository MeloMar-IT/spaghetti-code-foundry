import { h } from "./dom.js";

// The Backups block of the admin Home (#1045): when the last backup and the last restore drill were, and whether they
// passed. Drawn from `health.backup`; without it (no backup folder is set) there is no block.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n) => String(n).padStart(2, "0");

function dayTime(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return "";
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const result = (what, r) => `${what}: ${dayTime(r.at)}, ${r.ok ? "passed" : `failed${r.why ? `: ${r.why}` : ""}`}`;

/** The lines of the block, or null when there is none. */
export function backupModel(health) {
  const b = health?.backup;
  if (!b) return null;
  const lines = [{ key: "backup", ok: b.backup?.ok !== false, text: b.backup ? result("Last backup", b.backup) : "No backup yet." }];
  if (b.backup && !b.backup.ok) lines.push({ key: "good", ok: true, text: b.lastOk ? `Last backup that worked: ${dayTime(b.lastOk)}` : "No backup has worked yet." });
  lines.push({ key: "drill", ok: b.drill?.ok !== false, text: b.drill ? result("Last restore drill", b.drill) : "No restore drill yet." });
  return { lines };
}

export function backupView(model) {
  return h("section", { class: "home-section" },
    h("h2", {}, "Backups"),
    h("ul", { class: "home-list" }, model.lines.map((line) => h("li", { class: "home-row" },
      h("div", { class: line.ok ? "home-main" : "home-main status bad" }, line.text)))));
}
