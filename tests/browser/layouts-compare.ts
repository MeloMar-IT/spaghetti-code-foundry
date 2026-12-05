// Verification only: captures a new layout at the reference frame size with fixed sample answers, and builds a
// side-by-side and a difference image against the frozen reference PNGs, which are read and never written.
// Run: node --import tsx tests/browser/layouts-compare.ts <reference folder> <output folder> [layout,layout | all]
// It starts the seeded test server (temporary data, fake agents). The sample answers exist only in this file.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { chromium, type Page } from "@playwright/test";

const [refDir, outDir, which = "all"] = process.argv.slice(2);
const ALL = ["hearth", "launchpad", "storyboard", "workbench", "studio", "fieldnotes", "signal", "playroom", "concierge", "atlas"];
const LAYOUTS = which === "all" ? ALL : which.split(",");
if (!refDir || !outDir) throw new Error("usage: layouts-compare.ts <reference folder> <output folder> [layout]");
const DARK = ["studio", "signal"];

const child = spawn(process.execPath, ["--import", "tsx", "tests/browser/layouts-server.ts"], { stdio: ["ignore", "pipe", "inherit"] });
const seed = await new Promise<any>((ok, bad) => {
  child.once("exit", () => bad(new Error("the seeded server stopped")));
  createInterface({ input: child.stdout! }).on("line", (l) => { if (l.startsWith("UI_TEST_SEED ")) ok(JSON.parse(l.slice(13))); });
});

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const repo = (id: string, name: string) => ({ id, url: `melomar/${name}`, github: `melomar/${name}`, method: "github-token", account: { name: "Sam", email: "sam@example.com", role: "admin" } });
const REPOS = [repo("r1", "customer-portal"), repo("r2", "workshop-booking"), repo("r3", "stock-tracker")];
const run = (id: string, name: string, title: string, status: string, kind: string, minutes: number, task: string) => ({
  runId: id, flow: "issue-gitflow", status, task, vars: { github_repo: `melomar/${name}` }, startedAt: ago(minutes),
  history: [{ id: "plan" }], state: { next: status === "running" ? "implement" : "approve" }, next: { kind, title, who: kind === "running" ? "The Foundry" : "You", why: "" },
});
const RUNS = [
  run("f-plan", "customer-portal", "Customer portal", "waiting", "approve_plan", 12, "Customer portal\nLet customers see their requests and receive progress updates."),
  run("f-build", "workshop-booking", "Workshop booking", "running", "running", 3, "Workshop booking\nA calendar and a booking form."),
  run("f-stock", "stock-tracker", "Stock tracker", "running", "running", 35, "Stock tracker\nKeep track of stock."),
];
const API: Record<string, unknown> = {
  "/api/repos": REPOS, "/api/admin/repos": REPOS, "/api/runs": RUNS, "/api/queue": { pending: [], active: [], concurrency: 4 }, "/api/your-turn/mine": { items: [] }, "/api/account/metrics-sharing": { answer: "no" },
};

// The Administration overview: two open findings and six running runs, as drawn. Spend is left to the server.
API["/api/health"] = { holds: [], repos: [], watchers: [], monitorFindings: { open: 2, total: 2 } };
const ADMIN_API: Record<string, unknown> = { "/api/queue": { pending: [], active: Array.from({ length: 6 }, (_, i) => ({ runId: `a${i}` })), concurrency: 12 } };

// The selected change at its plan: the run page reads one summary and its event stream.
const CHANGE = {
  ...RUNS[0], branch: "feature/customer-status", state: { next: "approve", steps: {}, visits: {} }, history: [{ id: "plan", ok: true }],
  flowDef: { steps: [{ id: "plan", type: "agent" }, { id: "approve", type: "approval" }] },
  planPoints: ["A secure page for each customer", "A clear list of requests and their status", "Email updates when work is completed"].map((text) => ({ kind: "asked", text })),
  checks: [], waiting: { message: "Review the plan" },
};
API["/api/runs/f-plan"] = CHANGE;
// Today reads the stored plan from the list of runs
Object.assign(RUNS[0]!, { planPoints: CHANGE.planPoints, flowDef: CHANGE.flowDef, state: CHANGE.state });

const SCREENS = [
  { id: "simple", role: "admin", view: "simple", path: "/user/#/home", ready: ".layout-screen" },
  { id: "advanced", role: "admin", view: "advanced", path: "/user/#/runs/f-plan", ready: ".layout-screen" },
  { id: "admin", role: "admin", view: "admin", path: "/#/operations", ready: ".layout-screen" },
];

async function compare(page: Page, ref: Buffer, shot: Buffer, base: string): Promise<void> {
  await page.setContent("<canvas></canvas>");
  await page.evaluate("globalThis.__name = (f) => f"); // tsx adds calls to this helper to the functions below
  const images = await page.evaluate(async ([a, b]) => {
    const load = (src: string) => new Promise<HTMLImageElement>((ok) => { const i = new Image(); i.onload = () => ok(i); i.src = `data:image/png;base64,${src}`; });
    const [r, s] = [await load(a!), await load(b!)];
    const draw = (w: number, h: number, paint: (c: CanvasRenderingContext2D) => void) => {
      const canvas = document.createElement("canvas");
      canvas.width = w; canvas.height = h;
      paint(canvas.getContext("2d")!);
      return canvas.toDataURL("image/png").split(",")[1]!;
    };
    // the application frame of a reference page (manifest: x 48, y 146, 1504 x 870)
    const crop = (c: CanvasRenderingContext2D, x: number) => c.drawImage(r, 48, 146, 1504, 870, x, 0, 1504, 870);
    return {
      side: draw(3024, 870, (c) => { c.fillStyle = "#f0f"; c.fillRect(0, 0, 3024, 870); crop(c, 0); c.drawImage(s, 1520, 0); }),
      difference: draw(1504, 870, (c) => { crop(c, 0); c.globalCompositeOperation = "difference"; c.drawImage(s, 0, 0); }),
    };
  }, [ref.toString("base64"), shot.toString("base64")]);
  writeFileSync(`${base}-side-by-side.png`, Buffer.from(images.side, "base64"));
  writeFileSync(`${base}-difference.png`, Buffer.from(images.difference, "base64"));
}

const browser = await chromium.launch();
try {
  mkdirSync(outDir, { recursive: true });
  for (const layout of LAYOUTS) for (const base_ of SCREENS) {
    // Atlas draws its Advanced screen as the portfolio on the Changes list
    const screen = layout === "atlas" && base_.id === "advanced" ? { ...base_, path: "/user/#/runs" } : base_;
    const context = await browser.newContext({ viewport: { width: 1504, height: 870 }, deviceScaleFactor: 1, reducedMotion: "reduce" });
    const who = seed[screen.role];
    await context.request.post(seed.url + "/api/session", { data: { email: who.email, password: who.password } });
    await context.addInitScript(([name, theme]) => {
      const prefs = { theme, density: "comfortable", look: "calm", layout: name };
      try { localStorage.setItem("scf.prefs", JSON.stringify({ v: 1, last: prefs, accounts: {} })); } catch { /* about:blank has no storage */ }
    }, [layout, DARK.includes(layout) ? "dark" : "light"] as const);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
    // the view is stored on the server, through the same call the switch makes
    page.on("response", (r) => { if (r.status() === 404) errors.push(`404 ${new URL(r.url()).pathname}`); });
    await page.goto(seed.url + "/", { waitUntil: "domcontentloaded" });
    await page.locator("body:not(.signed-out) #main[aria-label]").waitFor({ timeout: 15_000 });
    await page.evaluate(async (view) => { const { api, setCsrf } = await import("/api.js" as string); const s = await api.session(); setCsrf(s.csrfToken); await api.setView(view); const stored = await api.session(); if (stored.user.view !== view) throw new Error(`view stored as ${JSON.stringify(stored.user.view)}, wanted ${view}`); }, screen.view);
    await page.route("**/api/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/runs/f-plan/events") {
        await route.fulfill({ contentType: "text/event-stream", body: `event: update\ndata: ${JSON.stringify({ summary: CHANGE })}\n\n` });
        return;
      }
      const body = (screen.id === "admin" ? ADMIN_API[path] : undefined) ?? API[path];
      if (route.request().method() === "GET" && body !== undefined) await route.fulfill({ json: body });
      else await route.fallback();
    });
    await page.goto("about:blank"); // a change of the hash alone would keep the page drawn with the old view
    await page.goto(seed.url + screen.path, { waitUntil: "domcontentloaded" });
    await page.locator(screen.ready).waitFor({ timeout: 15_000 }).catch(async (e) => { await page.screenshot({ path: join(outDir, `failed-${screen.id}.png`) }); console.log(page.url(), errors.join(" | ")); throw e; });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForLoadState("load");
    await page.waitForTimeout(500); // lists read after the first draw
    const base = resolve(join(outDir, `${layout}-${screen.id}`));
    const shot = await page.screenshot({ path: `${base}.png`, animations: "disabled" });
    await compare(await context.newPage(), readFileSync(join(refDir, `${layout}-${screen.id}.png`)), shot, base);
    // derived, no reference: the same screen on a phone and in the dark theme; the page itself must not scroll sideways
    await page.setViewportSize({ width: 390, height: 844 });
    const over = await page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth");
    await page.screenshot({ path: `${base}-phone.png`, fullPage: true, animations: "disabled" });
    await page.setViewportSize({ width: 1504, height: 870 });
    await page.evaluate("document.documentElement.setAttribute('data-theme', 'dark')");
    await page.screenshot({ path: `${base}-dark.png`, animations: "disabled" });
    const fonts = await page.evaluate("[...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family).join(', ')");
    console.log(layout, screen.id, `phone sideways overflow: ${over}px; fonts loaded: ${fonts}`);
    console.log(layout, screen.id, "captured", errors.length ? `errors: ${errors.join(" | ")}` : "no page errors");
    await context.close();
    if (base_.id !== "admin") continue;
    // one sheet per layout: reference left, build right; Simple, Advanced, Admin from the top
    const sheet = await browser.newPage({ viewport: { width: 1512, height: 1325 } });
    const rows = SCREENS.map((x) => `<img style="width:1512px;display:block;margin-bottom:5px" src="data:image/png;base64,${readFileSync(join(outDir, `${layout}-${x.id}-side-by-side.png`)).toString("base64")}">`).join("");
    await sheet.setContent(`<body style="margin:0;background:#0f0">${rows}</body>`);
    await sheet.screenshot({ path: join(outDir, `sheet-${layout}.png`), fullPage: true });
    await sheet.close();
  }
} finally {
  await browser.close();
  child.kill("SIGTERM");
}
