// Verification only: the ten layouts in a real browser on the seeded server's real data (no sample answers).
// Run: node --import tsx tests/browser/layouts-checks.ts
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { chromium, type Browser, type Page } from "@playwright/test";

const ALL = ["hearth", "launchpad", "storyboard", "workbench", "studio", "fieldnotes", "signal", "playroom", "concierge", "atlas"];
const LAYOUTS = process.argv[2] ? process.argv[2].split(",") : ALL;
const child = spawn(process.execPath, ["--import", "tsx", "tests/browser/layouts-server.ts"], { stdio: ["ignore", "pipe", "inherit"] });
const seed = await new Promise<any>((ok, bad) => {
  child.once("exit", () => bad(new Error("the seeded server stopped")));
  createInterface({ input: child.stdout! }).on("line", (l) => { if (l.startsWith("UI_TEST_SEED ")) ok(JSON.parse(l.slice(13))); });
});

const failures: string[] = [];
let passed = 0;
const check = (ok: unknown, what: string) => { if (ok) passed++; else { failures.push(what); console.log("FAIL", what); } };
const errors: string[] = [];

async function open(browser: Browser, role: "admin" | "user", prefs: object, width = 1504) {
  const context = await browser.newContext({ viewport: { width, height: 870 }, reducedMotion: "reduce" });
  await context.request.post(seed.url + "/api/session", { data: { email: seed[role].email, password: seed[role].password } });
  await context.addInitScript((p) => {
    try { if (!localStorage.getItem("scf.prefs")) localStorage.setItem("scf.prefs", JSON.stringify({ v: 1, last: p, accounts: {} })); } catch { /* no storage on about:blank */ }
  }, prefs);
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  return { context, page };
}
const ready = (page: Page) => page.locator("body:not(.signed-out) #main[aria-label]").waitFor({ timeout: 15_000 });
async function go(page: Page, path: string) {
  await page.goto("about:blank");
  await page.goto(seed.url + path, { waitUntil: "domcontentloaded" });
  await ready(page);
}
async function setView(page: Page, view: string) {
  await page.evaluate(`(async () => { const { api, setCsrf } = await import("/api.js"); setCsrf((await api.session()).csrfToken); await api.setView(${JSON.stringify(view)}); })()`);
}
const overflow = (page: Page) => page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth") as Promise<number>;
const viewNames = (page: Page) => page.locator(".layout-views button").allTextContents();
const shows = (page: Page, selector: string) => page.locator(selector).first().waitFor({ timeout: 10_000 }).then(() => true, () => false);
const base = { theme: "light", density: "comfortable", look: "calm" };

const browser = await chromium.launch();
try {
  // a waiting run of the admin, made by the seeded server itself
  const probe = await open(browser, "admin", base);
  await go(probe.page, "/");
  const waiting = await probe.page.evaluate(`(async () => (await (await import("/api.js")).api.runs()).find((r) => r.status === "waiting")?.runId)()`) as string | undefined;
  check(waiting, "the seeded server has a run that waits for approval");
  await probe.context.close();

  for (const layout of LAYOUTS) {
    const prefs = { ...base, layout };

    // an ordinary account: only its own views, and no Administration, by address or by API
    const u = await open(browser, "user", prefs);
    await go(u.page, "/user/#/home");
    await setView(u.page, "simple");
    await go(u.page, "/user/#/home");
    check(await shows(u.page, ".ls-home"), `${layout}: a user sees its Today`);
    check((await viewNames(u.page)).join() === "Simple,Advanced", `${layout}: a user is offered Simple and Advanced only`);
    await go(u.page, "/#/operations");
    await u.page.waitForTimeout(300);
    check(new URL(u.page.url()).pathname === "/user/" && (await u.page.locator(".ls-admin").count()) === 0, `${layout}: a user does not get Administration by its address`);
    check((await u.context.request.get(seed.url + "/api/admin/repos")).status() === 403, `${layout}: the server refuses the admin repositories to a user`);
    await go(u.page, "/user/#/runs");
    check((await u.page.getByRole("button", { name: /Open this in the Advanced view/ }).count()) === 1, `${layout}: Simple keeps the Changes gateway`);
    // the view switch is the real one
    await u.page.locator(".layout-views button", { hasText: "Advanced" }).click();
    check(await shows(u.page, '.layout-views button[aria-pressed="true"]:text-is("Advanced")'), `${layout}: the view switch changes the view`);
    await u.context.close();

    // the admin: the real waiting run, with the page's own Approve button and dialog, reached by keyboard
    const a = await open(browser, "admin", prefs);
    await go(a.page, "/");
    await setView(a.page, "advanced");
    await go(a.page, `/user/#/runs/${waiting}`);
    const drawn = await shows(a.page, layout === "atlas" ? ".ls-change .lb-plan .run-actions button" : ".ls-change .run-actions button");
    check(drawn, `${layout}: the selected change holds the run's own action buttons`);
    if (drawn) {
      const approve = a.page.locator(".ls-change .run-actions button", { hasText: /^Approve$/ });
      await approve.focus();
      await a.page.keyboard.press("Enter");
      const dialog = a.page.locator("#modal-root");
      check(await dialog.getByRole("button", { name: "Not now" }).waitFor({ timeout: 5000 }).then(() => true, () => false), `${layout}: Approve opens the existing dialog from the keyboard`);
      await a.page.keyboard.press("Escape");
      check((await a.page.locator(".run-actions").count()) === 1, `${layout}: the buttons exist once`);
    }
    // Tab reaches the view switch from the top of the page
    await go(a.page, "/user/#/home");
    let reached = false;
    for (let i = 0; i < 40 && !reached; i++) {
      await a.page.keyboard.press("Tab");
      reached = (await a.page.evaluate("!!document.activeElement?.closest('.layout-views')")) as boolean;
    }
    check(reached, `${layout}: Tab reaches the view switch`);
    await a.context.close();

    // tablet and phone widths; Dark with Compact and a saved look
    for (const [width, p, label] of [[768, prefs, "768 px"], [390, prefs, "390 px"], [1504, { theme: "dark", density: "compact", look: "bento", layoutLook: "saved", layout }, "dark, compact, saved look"], [1280, prefs, "1280 px"]] as const) {
      const w = await open(browser, "admin", p, width);
      await go(w.page, "/");
      const own = await open(browser, "user", p, width);
      await go(own.page, "/user/");
      await setView(own.page, "simple");
      await go(own.page, "/user/#/home");
      check(await shows(own.page, ".ls-home"), `${layout} ${label} simple: the screen draws`);
      await own.page.waitForTimeout(150);
      const wide = await overflow(own.page);
      check(wide <= 0, `${layout} ${label} simple: no sideways scrolling (${wide}px)`);
      await own.context.close();
      for (const [view, path, screen] of [["advanced", `/user/#/runs/${waiting}`, ".ls-change, .ls-portfolio"], ["admin", "/#/operations", ".ls-admin"]] as const) {
        await go(w.page, view === "admin" ? "/" : "/user/");
        await setView(w.page, view);
        await go(w.page, path);
        const ok = await shows(w.page, screen);
        check(ok, `${layout} ${label} ${view}: the screen draws`);
        await w.page.waitForTimeout(150);
        const over = await overflow(w.page);
        check(over <= 0, `${layout} ${label} ${view}: no sideways scrolling (${over}px)`);
      }
      await w.context.close();
    }
  }

  // choosing a layout in Appearance applies it, keeps the saved look, and goes back to the current interface
  const c = await open(browser, "user", { ...base, look: "friendly" });
  await go(c.page, "/user/");
  await setView(c.page, "simple");
  await go(c.page, "/user/#/home");
  await c.page.evaluate(`(async () => { const { appearanceDialog } = await import("/prefs.js"); const s = await (await import("/api.js")).api.session(); void appearanceDialog(s.user); })()`);
  await c.page.locator("#modal-root select[name=layout]").selectOption("atlas");
  const stored = () => c.page.evaluate("JSON.parse(localStorage.getItem('scf.prefs')).last") as Promise<Record<string, string>>;
  check((await stored()).layout === "atlas" && (await stored()).look === "friendly", "Appearance stores the layout beside the unchanged look");
  await c.page.keyboard.press("Escape");
  check(await shows(c.page, ".ls-home .lb-feature"), "the open page is redrawn in the chosen layout");
  await c.page.evaluate(`(async () => { const { appearanceDialog } = await import("/prefs.js"); const s = await (await import("/api.js")).api.session(); void appearanceDialog(s.user); })()`);
  await c.page.locator("#modal-root select[name=layout]").selectOption("current");
  await c.page.keyboard.press("Escape");
  // polled with evaluate: waitForFunction evaluates a string, which the server's content policy forbids
  let restored = false;
  for (let i = 0; i < 40 && !restored; i++) {
    await c.page.waitForTimeout(250);
    restored = (await c.page.evaluate("!document.documentElement.hasAttribute('data-layout') && !document.querySelector('.layout-screen, .layout-brand, .layout-logo, .layout-views') && document.querySelector('#side a[data-extra]') !== null")) as boolean;
  }
  check(restored, "Current removes every layout part and puts the page's own links back");
  check((await stored()).look === "friendly" && (await stored()).layout === "current", "the saved record keeps the choice of Current beside the look");
  await c.context.close();

  // one real approval through a layout: the run leaves the waiting state on the server
  const r = await open(browser, "admin", { ...base, layout: "hearth" });
  await go(r.page, "/");
  await setView(r.page, "advanced");
  await go(r.page, `/user/#/runs/${waiting}`);
  await r.page.locator(".ls-change .run-actions button", { hasText: /^Approve$/ }).click();
  await r.page.locator("#modal-root button[type=submit]").click();
  let status = "waiting";
  for (let i = 0; i < 40 && status === "waiting"; i++) {
    await r.page.waitForTimeout(250);
    status = ((await (await r.context.request.get(`${seed.url}/api/runs/${waiting}`)).json()) as any).status ?? "waiting";
  }
  check(status !== "waiting", `approving from the layout changes the run on the server (now ${status})`);
  await r.context.close();
} finally {
  await browser.close();
  child.kill("SIGTERM");
}
console.log(`page errors: ${errors.length ? [...new Set(errors)].join(" | ") : "none"}`);
console.log(`checks passed: ${passed}, failed: ${failures.length}`);
process.exit(failures.length || errors.length ? 1 : 0);
