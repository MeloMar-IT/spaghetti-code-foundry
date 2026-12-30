import { h } from "./dom.js";

/**
 * The check of the running app after a deploy or preview (#1934): pure text functions and one DOM builder, `proofNode`.
 * The values come from team settings, GitHub and the app: each goes in as text. Only a value that starts with
 * https://github.com/ becomes a link; a probed address never does.
 */

export const PREVIEW_WHERE = "the preview";
const STATES = ["starting", "running", "passed", "failed", "unknown"];
const WORKFLOW_WORDS = { starting: "starting", queued: "queued", running: "running", succeeded: "succeeded", failed: "failed", unknown: "state unknown" };
const MAX_PATHS = 11;
const MAX_ARTIFACTS = 20;
const GITHUB = "https://github.com/";

const isText = (v) => typeof v === "string" && v !== "";
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const linkOf = (u) => (typeof u === "string" && u.startsWith(GITHUB) ? { href: u } : {});

/** `{ tone, text }` for the line under "Deployed to …" (or the preview line), or null when there is nothing to show. */
export function checkLine(check, where) {
  if (typeof check !== "object" || check === null || typeof where !== "string" || !STATES.includes(check.state)) return null;
  if (check.state === "passed") return { tone: "ok", text: `Checks passed on ${where}` };
  if (check.state === "failed") return { tone: "fail", text: `Checks failed on ${where}${isText(check.failing) ? `: ${check.failing}` : ""}` };
  if (check.state === "unknown") return { tone: "muted", text: `Checks unknown on ${where}${isText(check.reason) ? `: ${check.reason}` : ""}` };
  return { tone: "sem-neutral", text: `Checks running on ${where}` };
}

/** "checks failed on staging (/health)" for a failed check, else "". */
export function checkTail(check, where) {
  if (check?.state !== "failed" || typeof where !== "string") return "";
  return `checks failed on ${where}${isText(check.failing) ? ` (${check.failing})` : ""}`;
}

/** The Proof list: `{ text, href? }` items — probed paths, the workflow and its artifacts. */
export function proofItems(check) {
  if (typeof check !== "object" || check === null) return [];
  const out = [];
  const paths = Array.isArray(check.paths) ? check.paths.slice(0, MAX_PATHS) : [];
  for (const p of paths) {
    if (typeof p !== "object" || p === null || !isText(p.url)) continue;
    const what = isNum(p.status) ? String(p.status) : p.error === "timeout" ? "timed out" : "no answer";
    out.push({ text: `${p.url} — ${what}${isNum(p.ms) ? ` · ${p.ms} ms` : ""}` });
  }
  if (isNum(check.skipped) && check.skipped > 0) out.push({ text: `${check.skipped} more ${check.skipped === 1 ? "path" : "paths"} not checked` });
  const w = check.workflow;
  if (typeof w === "object" && w !== null && isText(w.file) && Object.hasOwn(WORKFLOW_WORDS, w.state)) {
    out.push({ text: `Smoke workflow ${w.file}: ${WORKFLOW_WORDS[w.state]}${isText(w.reason) ? ` — ${w.reason}` : ""}`, ...linkOf(w.url) });
    const artifacts = Array.isArray(w.artifacts) ? w.artifacts.slice(0, MAX_ARTIFACTS) : [];
    for (const a of artifacts) {
      if (typeof a !== "object" || a === null || !isText(a.name)) continue;
      out.push({ text: `Artifact ${a.name}${isNum(a.bytes) ? ` (${a.bytes} bytes)` : ""}`, ...linkOf(a.url) });
    }
    if (isNum(w.artifactsLeft) && w.artifactsLeft > 0) out.push({ text: `${w.artifactsLeft} more artifacts on GitHub` });
    if (isText(w.artifactsError)) out.push({ text: w.artifactsError });
  }
  return out;
}

/** The Proof block of one check (a `div`), or null when there is nothing to list. */
export function proofNode(check, where) {
  const items = proofItems(check);
  if (!items.length) return null;
  const d = new Date(check.checkedAt ?? "");
  const when = Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
  return h("div", { class: "mt-8" },
    h("b", {}, `Proof on ${where}`),
    when ? h("p", { class: "muted flush" }, `Checked ${when}`) : null,
    h("ul", { class: "flush" }, items.map((it) => h("li", {},
      it.text,
      it.href ? [" ", h("a", { href: it.href, target: "_blank", rel: "noopener noreferrer" }, it.href)] : null))));
}
