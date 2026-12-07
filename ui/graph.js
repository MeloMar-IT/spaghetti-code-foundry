import { h, svg } from "./dom.js";

const W = 200, H = 48, GAP = 34, X = 16, TOP = 12, LANE = 18;

/** Next step in top-to-bottom order (jump_only steps are skipped). */
function nextSequential(steps, i) {
  while (i < steps.length && steps[i].jump_only) i++;
  return i;
}

function targetIndex(steps, i, target) {
  if (target === "next") return nextSequential(steps, i + 1); // may equal steps.length → END
  if (target === "end") return steps.length;
  if (target === "fail" || target === "stop") return -1;
  const j = steps.findIndex((s) => s.id === target);
  return j === -1 ? -2 : j; // -2: dangling reference
}

const ICON = { claude: "◆", shell: "$", approval: "✋", parallel: "⇉", flow: "⧉" };

const str = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));

/** One line that says what a step does. */
export function subtitle(s) {
  if (s.type === "shell") return "$ " + str(s.run).split("\n")[0];
  if (s.type === "approval") return str(s.message);
  if (s.type === "parallel") return (Array.isArray(s.steps) ? s.steps : []).join(" + ");
  if (s.type === "flow") return `flow: ${str(s.flow)}`;
  return (s.model ? `${str(s.model)} · ` : "") + (s.resume ? `↺ ${str(s.resume)}` : str(s.prompt).split("\n")[0]);
}

const clip = (t, n) => (t.length > n ? t.slice(0, n - 1) + "…" : t);

/**
 * Render a flow as a vertical node list with jump arcs on the right.
 * Green = on_success, red dashed = on_failure, grey = fall-through to next.
 */
export function renderGraph(flow, { selected, onSelect } = {}) {
  const steps = Array.isArray(flow?.steps) ? flow.steps.filter((s) => s && typeof s === "object") : [];
  if (!steps.length) return h("div", { class: "empty" }, "No steps yet");

  const y = (i) => TOP + i * (H + GAP);
  const edges = [];
  steps.forEach((s, i) => {
    const ok = targetIndex(steps, i, s.on_success ?? "next");
    const fail = targetIndex(steps, i, s.on_failure ?? "fail");
    edges.push({ from: i, to: ok, kind: "ok", label: s.on_success });
    if (s.on_failure) edges.push({ from: i, to: fail, kind: "fail", label: s.on_failure });
    if (s.on_no_result) edges.push({ from: i, to: targetIndex(steps, i, s.on_no_result), kind: "fail", label: s.on_no_result });
    for (const r of s.routes ?? []) edges.push({ from: i, to: targetIndex(steps, i, r.goto), kind: "route", label: r.if });
    if (s.type === "parallel") for (const id of s.steps ?? []) edges.push({ from: i, to: steps.findIndex((x) => x.id === id), kind: "par" });
  });

  // Straight edges go down the middle; everything else gets its own lane on the right.
  let lanes = 0;
  const arcs = [];
  const straight = [];
  for (const e of edges) {
    if (e.to < 0) continue;
    if (e.to === e.from + 1 && e.kind === "ok") straight.push(e);
    else arcs.push({ ...e, lane: lanes++ });
  }

  const width = X + W + 24 + lanes * LANE + 16;
  const height = y(steps.length) + H + TOP;
  const cx = X + W / 2;
  const defs = svg("defs", {},
    ["ok", "fail", "seq", "route", "par"].map((k) =>
      svg("marker", { id: `arrow-${k}`, viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "7", markerHeight: "7", orient: "auto-start-reverse" },
        svg("path", { d: "M0,0 L10,5 L0,10 z", class: `arrow ${k}` }))));

  const lines = straight.map((e) =>
    svg("path", { class: "edge seq", d: `M${cx},${y(e.from) + H} L${cx},${y(e.to) - 2}`, "marker-end": "url(#arrow-seq)" }));

  const arcEls = arcs.map((e) => {
    const x0 = X + W;
    const lx = x0 + 24 + e.lane * LANE;
    const y0 = y(e.from) + H / 2 + ({ fail: 8, route: 0, par: 0 }[e.kind] ?? -8);
    const y1 = y(e.to) + H / 2 + (e.to > e.from ? -8 : 8);
    const r = 8;
    const dir = y1 > y0 ? 1 : -1;
    const d = `M${x0},${y0} L${lx - r},${y0} Q${lx},${y0} ${lx},${y0 + r * dir} L${lx},${y1 - r * dir} Q${lx},${y1} ${lx - r},${y1} L${x0 + 2},${y1}`;
    return svg("g", {},
      svg("path", { class: `edge ${e.kind}`, d, "marker-end": `url(#arrow-${e.kind})` }),
      svg("title", {}, `${steps[e.from].id} ${{ ok: "on success", fail: "on failure", route: `if /${e.label}/`, par: "runs in parallel" }[e.kind]} → ${e.to === steps.length ? "end" : steps[e.to]?.id}`));
  });

  const nodes = steps.map((s, i) =>
    svg("g", { class: `node${selected === i ? " sel" : ""}${s.jump_only ? " jump" : ""}`, transform: `translate(${X},${y(i)})`,
      role: "button", tabindex: "0", "aria-label": `Step ${i + 1}: ${s.id ?? "?"}, ${s.type}`, "aria-pressed": String(selected === i), "data-focus": `graph-step-${i}`,
      onClick: () => onSelect?.(i),
      onKeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault?.(); onSelect?.(i); } } },
      svg("rect", { width: W, height: H, rx: 8 }),
      svg("rect", { class: `bar ${s.type}`, width: 4, height: H - 12, x: 6, y: 6, rx: 2 }),
      svg("text", { x: 18, y: 20, "font-weight": 600, "font-size": 13 }, svg("tspan", { "aria-hidden": "true" }, `${ICON[s.type] ?? "?"} `), clip(s.id ?? "?", 24)),
      svg("text", { x: 18, y: 37, class: "sub" }, clip(subtitle(s), 28)),
      s.on_success === "stop" || s.on_failure === "stop"
        ? svg("text", { x: W - 8, y: 20, "text-anchor": "end", class: "sub stop" }, "■ stop") : null,
      svg("title", {}, (s.jump_only ? "[only via jumps] " : "") + (s.description ?? s.id ?? ""))));

  const end = svg("g", { class: "terminal", transform: `translate(${X},${y(steps.length)})` },
    svg("rect", { width: W, height: H, rx: 24 }),
    svg("text", { x: W / 2, y: H / 2 + 4, "text-anchor": "middle", class: "sub" }, "end ✓"));

  const dangling = edges.filter((e) => e.to === -2);
  return h("div", {},
    svg("svg", { class: "graph", role: "group", "aria-label": "Flow steps", width, height, viewBox: `0 0 ${width} ${height}` }, defs, lines, arcEls, nodes, end),
    h("div", { class: "legend" },
      h("span", {}, h("i", { class: "seq" }), "next"),
      h("span", {}, h("i", { class: "ok" }), "on success"),
      h("span", {}, h("i", { class: "fail" }), "on failure"),
      h("span", {}, h("i", { class: "route" }), "route"),
      h("span", {}, h("i", { class: "par" }), "parallel")),
    dangling.length ? h("p", { class: "status bad" }, `${dangling.length} jump(s) point to missing steps`) : null);
}

const CW = 168, CH = 44, CGAP = 40, RGAP = 12, CPAD = 8, LANE_GAP = 8;

/**
 * Where the stories of an epic's chains go: columns are the build levels (left to right), rows follow the server's order
 * inside a level. Edges run from a dependency (left) to the story that waits for it. null without nodes.
 */
export function chainLayout(chains) {
  const list = Array.isArray(chains?.nodes) ? chains.nodes : [];
  if (!list.length) return null;
  const rowOf = new Map();
  const seen = new Map();
  for (const n of list) {
    const r = seen.get(n.level) ?? 0;
    seen.set(n.level, r + 1);
    rowOf.set(n.issue, r);
  }
  const nodes = list.map((n) => ({
    issue: n.issue, title: n.title ?? "", state: n.state, critical: n.critical === true,
    x: CPAD + n.level * (CW + CGAP), y: CPAD + rowOf.get(n.issue) * (CH + RGAP), level: n.level,
  }));
  const at = new Map(nodes.map((n) => [n.issue, n]));
  const rows = Math.max(...seen.values());
  const gridBottom = CPAD + rows * CH + (rows - 1) * RGAP;
  let lanes = 0;
  const edges = [];
  for (const e of chains.edges ?? []) {
    const waits = at.get(e.from);
    const dep = at.get(e.to);
    if (!waits || !dep) continue;
    const critical = e.critical === true;
    if (waits.level === dep.level) {
      const x = waits.x - 6;
      edges.push({ d: `M${waits.x},${dep.y + CH / 2} H${x} V${waits.y + CH / 2} H${waits.x - 2}`, critical, cycle: true });
    } else {
      const x0 = dep.x + CW, y0 = dep.y + CH / 2, x1 = waits.x - 2, y1 = waits.y + CH / 2;
      if (waits.level - dep.level > 1) {
        // Skips a level: goes down through the gaps between columns and along its own lane under the boxes, never through one.
        const lane = gridBottom + 8 + lanes++ * LANE_GAP;
        edges.push({ d: `M${x0},${y0} H${x0 + 14} V${lane} H${x1 - 14} V${y1} H${x1}`, critical, cycle: false, lane: true });
      } else {
        const mid = (x0 + x1) / 2;
        edges.push({ d: `M${x0},${y0} C${mid},${y0} ${mid},${y1} ${x1},${y1}`, critical, cycle: false });
      }
    }
  }
  const cols = Math.max(...nodes.map((n) => n.level)) + 1;
  return { width: CPAD * 2 + cols * CW + (cols - 1) * CGAP, height: gridBottom + CPAD + (lanes ? 8 + lanes * LANE_GAP : 0), nodes, edges };
}

/** The dependency chains as an SVG: each story is a link to its issue (`hrefOf(issue)`), with its state in words (`wordsOf(issue)`). */
export function chainGraph(chains, { hrefOf, wordsOf } = {}) {
  const lay = chainLayout(chains);
  if (!lay) return h("div", { class: "empty" }, "No chains");
  const defs = svg("defs", {}, ["", "-critical"].map((k) =>
    svg("marker", { id: `chain-arrow${k}`, viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "7", markerHeight: "7", orient: "auto-start-reverse" },
      svg("path", { d: "M0,0 L10,5 L0,10 z", class: `chain-arrow${k ? " critical" : ""}` }))));
  const edges = lay.edges.map((e) => svg("path", { class: `chain-edge${e.critical ? " critical" : ""}${e.cycle ? " cycle" : ""}`, d: e.d, "marker-end": `url(#chain-arrow${e.critical ? "-critical" : ""})` }));
  const nodes = lay.nodes.map((n) => {
    const words = wordsOf?.(n.issue) ?? n.state ?? "";
    const props = { class: "chain-link", "aria-label": `#${n.issue} ${n.title}, ${words}`, transform: `translate(${n.x},${n.y})` };
    const href = hrefOf?.(n.issue);
    if (href) Object.assign(props, { href, target: "_blank", rel: "noopener" });
    return svg("a", props,
      svg("rect", { class: `chain-node state-${n.state}${n.critical ? " critical" : ""}`, width: CW, height: CH, rx: 8 }),
      svg("text", { x: 8, y: 18, "font-weight": 600, "font-size": 12 }, `#${n.issue} ${clip(n.title, 20)}`),
      svg("text", { x: 8, y: 35, class: "sub" }, `${words}${n.critical ? " · critical path" : ""}`),
      svg("title", {}, `#${n.issue} ${n.title}: ${words}`));
  });
  return h("div", {},
    h("div", { class: "chain-graph" },
      svg("svg", { class: "chains", role: "group", "aria-label": "Dependency chains", width: lay.width, height: lay.height, viewBox: `0 0 ${lay.width} ${lay.height}` }, defs, edges, nodes)),
    h("div", { class: "legend" }, h("span", {}, h("i", { class: "crit" }), "critical path")));
}
