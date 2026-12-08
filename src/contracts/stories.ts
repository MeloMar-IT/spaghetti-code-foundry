// The stories of the nightly contract run (flow contracts-nightly, #1064): result lines, the difference text, the story
// and the duplicate check. Pure logic; tools/contracts-nightly runs the suites, reads and writes the issues and calls this.
// The output of a runner is untrusted: nothing of it reaches a story before cleanDifference().

export type NightlyOutcome = "match" | "differs" | "skipped";
export interface ToolResult { tool: string; outcome: NightlyOutcome; why?: string; difference?: string }
export interface NightlyStory { tool: string; title: string; body: string }
export interface StoryPlan { file: NightlyStory[]; open: { tool: string; issue: number }[] }
export interface StoryContext { branch?: string; commit?: string; release?: boolean }

const TOOL = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const DIFFERENCE_LINES = 60;
export const DIFFERENCE_MAX = 6000;
const LINE_MAX = 300;

/** The tools of FACTORY_CONTRACTS_NIGHTLY_TOOLS: plain tool names, each once. */
export const toolList = (raw: string): string[] => [...new Set(raw.split(/[\s,]+/).filter((t) => TOOL.test(t)))];

/** What `tools/contracts run --only <tool>` said: its result is the last line. */
export function parseResult(tool: string, stdout: string): ToolResult {
  const last = stdout.trimEnd().split("\n").at(-1)?.trim() ?? "";
  if (last === `${tool}: match`) return { tool, outcome: "match" };
  if (last === `${tool}: differs`) return { tool, outcome: "differs" };
  const skipped = `${tool}: skipped: `;
  if (last.startsWith(skipped)) return { tool, outcome: "skipped", why: last.slice(skipped.length, skipped.length + 200) };
  return { tool, outcome: "skipped", why: last.startsWith("contracts: ") ? last.slice(11, 211) : "the contract run printed no result" };
}

export const resultText = (r: ToolResult): string => `${r.tool}: ${r.outcome === "skipped" ? `skipped: ${r.why ?? "no reason"}` : r.outcome}`;

export interface CleanOptions {
  /** Takes secrets out of a text; it may throw, and then no difference is shown. */
  redact: (text: string) => string;
  /** Values that are always taken out (the token of this run). */
  secrets?: readonly string[];
  /** Folders that are written as `.` (the clone, the run folder). */
  folders?: readonly string[];
}

const NOT_SHOWN = "(the output could not be checked for secrets, so it is not shown; see the log of the run)";

/** The end of a runner's output without colour codes, secrets, mail addresses and private paths; safe inside a code block. */
export function cleanDifference(raw: string, o: CleanOptions): string {
  let t = raw.slice(-150_000).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  for (const s of o.secrets ?? []) if (s.length >= 4) t = t.split(s).join("[removed]");
  try {
    t = o.redact(t);
  } catch {
    return NOT_SHOWN;
  }
  for (const f of [...(o.folders ?? [])].filter((x) => x.length > 1).sort((a, b) => b.length - a.length)) t = t.split(f).join(".");
  t = t
    .replace(/\/(?:Users|home)\/[^/\s:'")]+/g, "~")
    .replace(/[A-Za-z0-9._%+-]+(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?/g, (word, at?: string) => (at ? "[removed: an address]" : word))
    .replace(/`{3,}/g, "'''")
    .replace(/<!--/g, "<! --");
  const lines = t.split("\n").map((l) => (l.length > LINE_MAX ? `${l.slice(0, LINE_MAX)}…` : l.trimEnd()));
  const text = lines.filter((l, i) => l !== "" || lines[i - 1] !== "").slice(-DIFFERENCE_LINES).join("\n").trim();
  return text.length > DIFFERENCE_MAX ? text.slice(-DIFFERENCE_MAX) : text;
}

export const storyTitle = (tool: string): string => `The fake of ${tool} no longer matches ${tool}`;
export const storyMarker = (tool: string): string => `<!-- contracts-nightly: ${tool} -->`;

export function storyBody(r: ToolResult, ctx: StoryContext = {}): string {
  const at = ctx.branch && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ctx.branch)
    ? ` on \`${ctx.branch}\`${ctx.commit && /^[0-9a-f]{40}$/.test(ctx.commit) ? ` at \`${ctx.commit.slice(0, 7)}\`` : ""}`
    : "";
  return [
    `The ${ctx.release ? "release" : "nightly"} contract run${at} ran the contract suite of \`${r.tool}\` against the real \`${r.tool}\`, and it failed.`,
    "", "## The difference", "", "```text", r.difference || "(the run printed nothing)", "```", "",
    "## Acceptance criteria", "",
    `- [ ] The fake of \`${r.tool}\` answers as the real \`${r.tool}\` does now, and the contract and its recorded answers say the same.`,
    `- [ ] The contract suite of \`${r.tool}\` passes against the fake and against the real tool.`,
    "", storyMarker(r.tool),
  ].join("\n");
}

/** One story per tool that differs, unless an open issue already carries the marker of that tool. */
export function planStories(results: readonly ToolResult[], open: readonly { number: number; body: string }[], ctx: StoryContext = {}): StoryPlan {
  const plan: StoryPlan = { file: [], open: [] };
  for (const r of results.filter((x) => x.outcome === "differs")) {
    const have = open.find((i) => i.body.includes(storyMarker(r.tool)));
    if (have) plan.open.push({ tool: r.tool, issue: have.number });
    else plan.file.push({ tool: r.tool, title: storyTitle(r.tool), body: storyBody(r, ctx) });
  }
  return plan;
}

export interface NightlyReport extends StoryContext { why?: string; results: ToolResult[] }

/** What contracts.json says, checked again before it goes into an issue. */
export function validReport(v: unknown): NightlyReport | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  if (!Array.isArray(o.results)) return undefined;
  const results: ToolResult[] = [];
  for (const r of o.results as Record<string, unknown>[]) {
    if (!r || typeof r.tool !== "string" || !TOOL.test(r.tool) || !["match", "differs", "skipped"].includes(r.outcome as string) || results.some((x) => x.tool === r.tool)) continue;
    results.push({
      tool: r.tool, outcome: r.outcome as NightlyOutcome,
      ...(typeof r.why === "string" ? { why: r.why.replace(/[\u0000-\u001f]/g, " ").slice(0, 200) } : {}),
      ...(typeof r.difference === "string" ? { difference: r.difference.slice(-DIFFERENCE_MAX).replace(/`{3,}/g, "'''").replace(/<!--/g, "<! --") } : {}),
    });
  }
  return {
    results,
    ...(typeof o.why === "string" ? { why: o.why.replace(/[\u0000-\u001f]/g, " ").slice(0, 300) } : {}),
    ...(typeof o.branch === "string" ? { branch: o.branch } : {}),
    ...(typeof o.commit === "string" ? { commit: o.commit } : {}),
  };
}
