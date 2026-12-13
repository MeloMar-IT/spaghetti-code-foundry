// The delivery of the kept SonarQube fixes of release-daily to develop (#1406). Pure: values in, values out. tools/sonar-fix
// does the git and file work. Every text shown comes from this file (fixed text) or goes through `safeText`.
import { isSonarObject } from "./sonar-check.js";
import { FIX_SEVERITIES, orderFindings, parseFinding, type FixSeverity } from "./sonar-fix.js";
import { LIST_MAX, safeText, type SonarListedFinding } from "./sonar-scan.js";

/** The reasons a delivery can fail, as fixed text for the pull request. */
export const DELIVER_REASONS = {
  locked: "the merge turn of develop was not given in time",
  fetch: "develop could not be fetched",
  checkout: "the checkout could not be prepared",
  conflicts: "the fixes conflict with the newest develop",
  moved: "develop kept moving",
  risky: "the change touches a risky area and needs a reliability approval",
  tests: "the tests failed on the merge with the newest develop",
  rule: "a branch rule or the autonomy level does not allow the push to develop",
  busy: "the local folder of the project is busy",
  push: "the push to develop failed",
  unknown: "the delivery did not finish",
} as const;
export type DeliverReason = keyof typeof DELIVER_REASONS;

export type Delivery = { state: "none" } | { state: "delivered"; commit: string } | { state: "not-delivered"; reason: DeliverReason };

export interface DeliveryInput {
  endOutput: string;
  ran: { merge: number; risky: number; tests: number; push: number };
  mergeOutput: string;
  pushOutput: string;
  pushFailed: boolean;
}

const MERGE_CODE = /^SONAR DELIVER: not delivered — (locked|fetch|checkout|conflicts|moved)[ \t\r]*$/m;
const DELIVER_LINE = /^SONAR FIX: deliver /m;

/** What became of the delivery, from the recorded step outputs only. The output of the test step is never read. */
export function deliveryOutcome(i: DeliveryInput): Delivery {
  if (!DELIVER_LINE.test(i.endOutput)) return { state: "none" };
  const order = ["merge", "risky", "tests", "push"] as const;
  let last: (typeof order)[number] | undefined;
  let most = 0;
  for (const step of order) {
    if (i.ran[step] > 0 && i.ran[step] >= most) {
      last = step;
      most = i.ran[step];
    }
  }
  const no = (reason: DeliverReason): Delivery => ({ state: "not-delivered", reason });
  switch (last) {
    case undefined:
      return no("unknown");
    case "push": {
      const commit = /^COMMIT: ([0-9a-f]{40})[ \t\r]*$/m.exec(i.pushOutput)?.[1];
      if (!i.pushFailed && commit) return { state: "delivered", commit };
      if (/^LOCAL_BUSY\s*$/m.test(i.pushOutput)) return no("busy");
      if (/reliability approval/.test(i.pushOutput)) return no("risky");
      if (/GH013|GH006|rule violations|through a pull request|protected branch|autonomy/i.test(i.pushOutput)) return no("rule");
      return no("push");
    }
    case "merge": {
      const code = MERGE_CODE.exec(i.mergeOutput)?.[1];
      return no(code === undefined ? "unknown" : (code as DeliverReason));
    }
    case "risky":
      return no("risky");
    case "tests":
      return no("tests");
  }
}

/**
 * A push was tried in this delivery and the delivery did not end as delivered. Whatever the end was (also a refusal by a branch rule:
 * an earlier try of the push may have lost its answer and reached the remote), that push may have arrived, also when the delivery
 * then went on to merge again and ended there. The caller asks the remote before it calls the outcome "not delivered".
 */
export function mayHaveArrived(d: Delivery, ran: DeliveryInput["ran"]): boolean {
  return d.state === "not-delivered" && ran.push > 0;
}

type FixState = "fixed" | "dropped" | "open" | "excepted";
type Counts = Record<FixSeverity, number>;

/** The part of `sonar-fix.json` that is shown. The file is in the run folder, so every field is checked again. */
export interface FixReportView {
  ended: string;
  branch: string;
  base: string;
  head: string;
  rounds: number;
  counts: Record<FixState, Counts>;
  fixed: SonarListedFinding[];
  excepted: SonarListedFinding[];
  dropped: SonarListedFinding[];
  open: SonarListedFinding[];
  /** The entries added to docs/SONAR_EXCEPTIONS.md in this run. A report of an older version has none. */
  added: { rule: string; file: string; line?: number }[];
}

function parseAdded(v: unknown): FixReportView["added"] | undefined {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return undefined;
  const out: FixReportView["added"] = [];
  for (const raw of v as unknown[]) {
    if (!isSonarObject(raw) || typeof raw.rule !== "string" || typeof raw.file !== "string") return undefined;
    const { line } = raw;
    if (line !== undefined && !(isCount(line) && line > 0)) return undefined;
    out.push({ rule: raw.rule, file: raw.file, ...(line === undefined ? {} : { line }) });
  }
  return out;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function parseCounts(v: unknown): Counts | undefined {
  if (!isSonarObject(v)) return undefined;
  const { Blocker, High, Medium, Low } = v;
  if (!isCount(Blocker) || !isCount(High) || !isCount(Medium) || !isCount(Low)) return undefined;
  return { Blocker, High, Medium, Low };
}

function parseList(v: unknown, withWhy: boolean): SonarListedFinding[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: SonarListedFinding[] = [];
  for (const raw of v as unknown[]) {
    const f = parseFinding(raw);
    if (!f || (withWhy && (!isSonarObject(raw) || typeof raw.why !== "string"))) return undefined;
    out.push(f);
  }
  return out;
}

/** The report of the loop, or undefined when it is missing or not whole. */
export function parseFixReport(text: string): FixReportView | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (!isSonarObject(doc) || doc.version !== 1) return undefined;
  const { ended, branch, base, head, rounds } = doc;
  if (typeof ended !== "string" || typeof branch !== "string" || typeof base !== "string" || typeof head !== "string" || !isCount(rounds)) return undefined;
  if (!isSonarObject(doc.counts)) return undefined;
  const fixedC = parseCounts(doc.counts.fixed);
  const droppedC = parseCounts(doc.counts.dropped);
  const openC = parseCounts(doc.counts.open);
  const exceptedC = parseCounts(doc.counts.excepted);
  const fixed = parseList(doc.fixed, false);
  const excepted = parseList(doc.excepted, true);
  const dropped = parseList(doc.dropped, true);
  const open = parseList(doc.open, true);
  const added = parseAdded(doc.added);
  if (!fixedC || !droppedC || !openC || !exceptedC || !fixed || !excepted || !dropped || !open || !added) return undefined;
  return { ended, branch, base, head, rounds, counts: { fixed: fixedC, dropped: droppedC, open: openC, excepted: exceptedC }, fixed, excepted, dropped, open, added };
}

/** The marker that starts the fix part of sonar.md: everything after it is replaced by a repeat. */
export const FIX_MARK = "<!-- sonar-fix -->";

const parts = (c: Counts) => FIX_SEVERITIES.map((s) => `${s} **${c[s]}**`).join(" · ");
const sum = (c: Counts) => FIX_SEVERITIES.reduce((n, s) => n + c[s], 0);

/**
 * The still-open findings. With `accepted` (the findings of the last scan of the last accepted commit) that list is the truth: the
 * whole open list of SonarQube for that commit, without what was left as SonarQube is wrong. Without an accepted scan no fix was
 * approved, so the findings that were not fixed (open or dropped) are still open.
 */
function stillOpen(report: FixReportView, accepted: readonly SonarListedFinding[] | undefined): SonarListedFinding[] {
  if (accepted) {
    const excepted = new Set(report.excepted.map((f) => f.key));
    return orderFindings(accepted.filter((f) => !excepted.has(f.key)));
  }
  return orderFindings([...report.open, ...report.dropped]);
}

const countBy = (list: readonly SonarListedFinding[]): Counts => {
  const c: Counts = { Blocker: 0, High: 0, Medium: 0, Low: 0 };
  for (const f of list) if (FIX_SEVERITIES.includes(f.severity as FixSeverity)) c[f.severity as FixSeverity]++;
  return c;
};

/**
 * The fix part of sonar.md: the state of the delivery, the counts per severity and up to 20 findings that are still open. Empty
 * when the loop never ran (the pull request stays as it was). `accepted`: the findings of the last scan of the last accepted commit.
 */
export function renderFixSection(report: FixReportView | undefined, d: Delivery, branch?: string, accepted?: readonly SonarListedFinding[]): string {
  if (!report || (report.rounds === 0 && d.state === "none")) return "";
  const name = safeText(branch ?? report.branch, undefined, 100);
  const out = [FIX_MARK, ""];
  if (d.state === "delivered") {
    out.push(`**SonarQube fixes** — delivered to \`develop\` in the merge \`${d.commit.slice(0, 7)}\` (from \`${name}\`).`);
  } else if (d.state === "not-delivered") {
    out.push(`**SonarQube fixes** — not delivered: ${DELIVER_REASONS[d.reason]}. The fixes are kept local on \`${name}\`; \`develop\` is as it was.`);
  } else {
    out.push(`**SonarQube fixes** — nothing was fixed (\`${safeText(report.ended, undefined, 200)}\`).`);
  }
  const open = stillOpen(report, accepted);
  out.push("", `Fixed: ${parts(report.counts.fixed)}`, `Still open: ${parts(countBy(open))}`);
  const left = sum(report.counts.excepted);
  if (left > 0) out.push(`Left as SonarQube is wrong (Claude and Codex agree): **${left}**`);
  if (report.added.length > 0) {
    out.push("", `**Added to \`docs/SONAR_EXCEPTIONS.md\`** (${d.state === "delivered" ? "delivered" : "kept local, not delivered"})`, "");
    for (const a of report.added.slice(0, LIST_MAX)) {
      out.push(`- \`${safeText(a.rule, undefined, 100)}\` — \`${safeText(a.file, undefined, 200)}${a.line ? `:${a.line}` : ""}\``);
    }
    if (report.added.length > LIST_MAX) out.push(`- … and ${report.added.length - LIST_MAX} more`);
  }
  if (open.length > 0) {
    const where = d.state === "delivered" ? "fixes delivered" : "fixes kept local, not delivered";
    out.push("", `**Still open** (${where})`, "");
    for (const f of open.slice(0, LIST_MAX)) {
      const at = f.path ? ` — \`${safeText(f.path, undefined, 200)}${f.line ? `:${f.line}` : ""}\`` : "";
      out.push(`- **${f.severity}** \`${safeText(f.rule, undefined, 100)}\` \`${safeText(f.message)}\`${at}`);
    }
    if (open.length > LIST_MAX) out.push(`- … and ${open.length - LIST_MAX} more`);
  }
  return `${out.join("\n")}\n`;
}

/** sonar.md with the fix part at its end; a repeat replaces the part, so there is only ever one. An empty part takes it off. */
export function withFixSection(sonarMd: string, section: string): string {
  const at = sonarMd.indexOf(FIX_MARK);
  const base = (at >= 0 ? sonarMd.slice(0, at) : sonarMd).trimEnd();
  return section === "" ? `${base}\n` : `${base}\n\n${section}`;
}
