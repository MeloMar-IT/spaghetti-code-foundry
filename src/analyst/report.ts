import { MIN_VISITS, type Advice, type Verdict } from "./advise.js";
import type { Collected } from "./collect.js";
import { modelOf, trusted, type Reference } from "./reference.js";
import { compareCodeUnits } from "../code-unit-order.js";

const HEAD: Record<Verdict, string> = {
  raise: "Try a higher level",
  time: "Time limit, not model",
  watch: "Look at this",
  lower: "Try a lower level",
  keep: "Keep as it is",
  few: "Too few visits to judge",
};

const day = (iso: string) => iso.slice(0, 10);
/** "claude:anthropic:claude-sonnet-5-5" names its model; "codex:openai" runs the model set in the tool itself. */
const modelName = (agent: string) => (agent.split(":").length >= 3 ? modelOf(agent) : `${agent.split(":")[0]} (its own default)`);
const pct = (n: number, of: number) => (of ? `${Math.round((100 * n) / of)}%` : "–");
/** Text from outside (a model's answer, a flow file) on one line and safe in a table cell. */
const cell = (s: string) => s.replace(/\s+/g, (run) => (/[\r\n]/.test(run) ? " " : run)).replace(/\|/g, "\\|");
/** Only a plain web address is printed as a source. */
const isUrl = (s: string) => /^https?:\/\/\S+$/.test(s);

/** The report as Markdown: advice first, then the numbers behind it, then the published figures and how they were weighed. */
export function report(c: Collected, advice: Advice[], ref: Reference, note = "", tuning: string[] = []): string {
  const judged = (a: Advice) => a.stats.visits - a.stats.limited;
  const out = [`# Model performance report`, "", `Runs from ${day(c.from)} to ${day(c.to)}: ${c.runs} runs, ${advice.length} step and model pairs.`, "", "The advice rests on what happened in your runs, not on a trial of the other model.", ""];
  out.push(...tuning);
  for (const verdict of Object.keys(HEAD) as Verdict[]) {
    const rows = advice.filter((a) => a.verdict === verdict);
    if (!rows.length || verdict === "few") continue;
    out.push(`## ${HEAD[verdict]}`, "");
    for (const a of rows) {
      const on = `${modelName(a.agent)}${a.effort ? `, effort ${a.effort}` : ""}`;
      out.push(`- **${a.flow} / ${a.step}** (${on}; ${(a.share * 100).toFixed(1)}% of all tokens)${a.to ? ` → **${a.to}**` : ""}. ${a.why.replace(/\s+/g, (run) => (/[\r\n]/.test(run) ? " " : run))}`);
    }
    out.push("");
  }
  out.push("## The numbers", "", "| Flow / step | Model | Effort | Visits | Worked | Timed out | Repaired | Sent back | Minutes | Input k | Output k | Token share |", "|---|---|---|---|---|---|---|---|---|---|---|---|");
  const shown = advice.filter((a) => judged(a) >= MIN_VISITS).sort((x, y) => y.share - x.share);
  for (const a of shown) {
    const s = a.stats;
    out.push(
      `| ${cell(`${s.flow} / ${s.step}`)} | ${cell(modelName(s.agent))} | ${s.effort || "default"} | ${s.visits} | ${pct(s.ok, s.visits - s.limited)} | ${pct(s.timeouts, s.visits - s.limited)} | ${pct(s.fixed, s.ok)} | ${pct(s.changed, s.ok)} | ${(s.minutes / s.visits).toFixed(1)} | ${Math.round(s.inputTokens / s.visits / 1000)} | ${(s.outputTokens / s.visits / 1000).toFixed(1)} | ${(a.share * 100).toFixed(1)}% |`,
    );
  }
  out.push("", ...(advice.length > shown.length ? [`${advice.length - shown.length} pairs with fewer than ${MIN_VISITS} visits are left out.`, ""] : []), "\"Repaired\": a `fix_*` step came next. \"Sent back\": a review led to an `address_*` or `revise_*` step. For a review step, \"Sent back\" is how often the review led to a change. A flow rule also decides when work is sent back (for example the risk above which a plan is revised), so compare these rates only between periods with the same flow settings.", "");

  out.push("## Published figures", "");
  if (!ref.figures.length) out.push(`None yet${note ? ` (${note})` : ""}. The advice above rests on your own runs only.`, "");
  else {
    out.push(`Checked ${day(ref.checkedAt)}${note ? ` (${note})` : ""}. Independent measurements are used when they exist. Makers' own figures and unattributed ones are lowered by a tenth and never outweigh your own runs.`, "", "| Model | Agentic coding | Test | Based on | Makers' figure above independent |", "|---|---|---|---|---|");
    for (const model of [...new Set(ref.figures.map((f) => f.model))].sort(compareCodeUnits)) {
      const t = trusted(ref, model, "agentic-coding");
      if (t) out.push(`| ${cell(model)} | ${t.value.toFixed(0)} | ${cell(t.test) || "–"} | ${t.basis === "independent" ? "independent runs" : "makers' figures, lowered"} (${t.figures}) | ${t.gap !== undefined ? `${(t.gap * 100).toFixed(0)}%` : "–"} |`);
    }
    out.push("", "Sources:", ...[...new Set(ref.figures.map((f) => f.source.trim()).filter(isUrl))].sort(compareCodeUnits).map((u) => `- ${cell(u)}`), "");
  }
  return out.join("\n");
}
