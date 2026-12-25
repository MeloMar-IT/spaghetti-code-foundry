import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let ui: any;
let api: any;
let view: any;
beforeAll(async () => {
  restore = installFakeDom();
  ui = await import("../ui/repos.js" as string);
  api = (await import("../ui/api.js" as string)).api;
  view = await import("../ui/repo-view.js" as string);
});
afterAll(() => restore());

const TOKEN = ["github", "pat", ""].join("_") + "Zx9".repeat(12);
const KEY_METHOD = { id: "test-key", label: "Test key", help: ["One.", "Two."], fields: [{ key: "key", label: "Private key", secret: true, multiline: true }] };

type Answer = { status: number; error: string } | "throw";
let repos: any[];
let gets: number;
let sent: { method: string; url: string; body: any }[];
let answers: Answer[];
let testResult: any;
/** A saved connection status; a failed one has a read check that failed and a skipped write check. */
const connection = (ok: boolean, over: object = {}) => ({
  at: new Date().toISOString(),
  ok,
  checks: ok
    ? [{ check: "clone", ok: true, code: "ok", message: "The repository can be read." }, { check: "push", ok: true, code: "ok", message: "Write access works. Nothing was pushed." }]
    : [{ check: "clone", ok: false, code: "bad-token", message: "The host did not accept the token." }, { check: "push", ok: false, skipped: true, code: "skipped", message: "Not checked." }],
  ...over,
});
/** The answer of GET /api/repos/methods (undefined: the call fails, and the page behaves as before). */
let methodsAnswer: any;
let methodsCalls = 0;
let methodsFail = false;
/** The answer of GET /api/repos/<id>/ready (undefined: a 404). */
let readyAnswer: any;
const APP_URL = "https://github.com/apps/foundry-app/installations/new";
const appOptions = (over: object = {}) => ({ methods: ["github-token", "https-token", "ssh-deploy-key", "github-app"], githubApp: { available: true, installUrl: APP_URL }, ...over });
let hold: { release: (a?: Answer) => void } | undefined;
let holdNext: boolean;
let runsAnswer: unknown[] = []; // answer of GET /api/runs
let runsFail = false;
let heldGets:(() => void)[][]; // each entry holds one upcoming GET; the test fills it, then calls its functions to release
const realFetch = globalThis.fetch;
let nextId = 1;
let keyCount = 0;
/** A public key as the server shows it (built here, never a real one). */
const nextKey = () => `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${String(++keyCount).padStart(43, "k")}`;

beforeEach(() => {
  repos = [];
  gets = 0;
  sent = [];
  answers = [];
  testResult = connection(true);
  hold = undefined;
  holdNext = false;
  heldGets = [];
  delete (globalThis as any).location;
  (document as any).getElementById("modal-root").replaceChildren();
  // dialogs a test left open must not react to the next test's Escape
  (document as any).listeners.keydown = [];
  (document as any).getElementById("toast").textContent = "";
  const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: "x", json: async () => body });
  methodsAnswer = { methods: ["github-token", "https-token", "ssh-deploy-key", "none"], githubApp: { available: false } };
  methodsFail = false;
  methodsCalls = 0;
  runsAnswer = [];
  runsFail = false;
  readyAnswer = undefined;
  (globalThis as any).fetch = async (url: string, init: { method: string; body?: string }) => {
    if (init.method === "GET" && url === "/api/repos/methods") {
      methodsCalls++;
      return methodsAnswer && !methodsFail ? reply(methodsAnswer) : reply({ error: "not found" }, 404);
    }
    if (init.method === "GET" && url.startsWith("/api/runs")) {
      if (runsFail) return reply({ error: "x" }, 500);
      // like the server: the status filter applies before the cap of 200
      const status = new URL(url, "http://x").searchParams.get("status");
      return reply((runsAnswer as { status?: string }[]).filter((r) => !status || r.status === status).slice(0, 200));
    }
    if (init.method === "GET" && url.endsWith("/ready")) {
      return readyAnswer ? reply(readyAnswer) : reply({ error: "no such repository" }, 404);
    }
    if (init.method === "GET" && url.endsWith("/preview")) return reply({ state: "stopped" });
    if (init.method === "GET" && url.endsWith("/safe-points")) return reply({ branch: "main", gitflow: false, complete: true, points: [] });
    if (init.method === "GET" && url.endsWith("/environments")) return reply({ environments: [], list: [] });
    if (init.method === "GET" && url.endsWith("/deploys")) return reply([]);
    if (init.method === "GET" && url.endsWith("/ci"))return reply({ watched: false, branches: [] });
    if (init.method === "GET" && url.endsWith("/run-image")) return reply({ image: null, allowed: false, base: null, foundry: null, containers: "off" });
    if (init.method === "GET") {
      gets++;
      const snapshot = [...repos];
      const wait = heldGets.shift();
      if (wait) await new Promise<void>((r) => wait.push(r));
      return reply(snapshot);
    }
    const body = init.body ? JSON.parse(init.body) : undefined;
    sent.push({ method: init.method, url, body });
    let answer = answers.shift();
    if (holdNext) {
      holdNext = false;
      answer = await new Promise<Answer | undefined>((r) => (hold = { release: r }));
    }
    if (answer === "throw") throw new TypeError("fetch failed");
    if (answer) {
      // a failed removal that still dropped the record, as the server does when only the cleanup failed
      if (init.method === "DELETE" && answer.status === 500) repos = repos.filter((r) => `/api/repos/${r.id}` !== url);
      return reply({ error: answer.error }, answer.status);
    }
    if (init.method === "POST" && url.endsWith("/test")) return reply(testResult);
    if (init.method === "POST") {
      const rec = {
        id: `id${nextId++}`,
        url: body.url,
        method: body.method,
        ...(body.username ? { username: body.username } : {}),
        ...(body.method === "ssh-deploy-key" ? { publicKey: nextKey() } : {}),
      };
      repos.push(rec);
      return reply(rec, 201);
    }
    if (init.method === "PUT" && repos.some((r) => `/api/repos/${r.id}/auth` === url)) {
      // as the server does: the answer is the updated record, and the status of an older sign-in is gone
      const at = repos.findIndex((r) => `/api/repos/${r.id}/auth` === url);
      const { connection: _old, ...old } = repos[at];
      const method = body.newKey ? "ssh-deploy-key" : body.method;
      const next: any = { ...old, ...(body.url ? { url: body.url } : {}), method };
      if (method === "https-token") next.username = body.username;
      else delete next.username;
      if (method === "ssh-deploy-key") next.publicKey = nextKey();
      else delete next.publicKey;
      repos[at] = next;
      return reply(repos[at]);
    }
    if (init.method === "DELETE") repos = repos.filter((r) => `/api/repos/${r.id}` !== url);
    return reply({});
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const flush = () => new Promise((r) => setTimeout(r, 0));
const main = () => (document as any).getElementById("main") as FakeElement;
const root = () => (document as any).getElementById("modal-root") as FakeElement;
const toastText = () => (document as any).getElementById("toast").textContent as string;
const walk = (el: FakeElement): FakeElement[] => el.children.flatMap((c) => (c instanceof FakeElement ? [c, ...walk(c)] : []));
const byClass = (el: FakeElement, cls: string) => walk(el).filter((e) => (e.attrs.class ?? "").split(" ").includes(cls));
const field = (el: FakeElement, name: string) => walk(el).find((e) => e.attrs.name === name);
const button = (el: FakeElement, text: string) => walk(el).find((e) => e.tag === "button" && e.textContent === text);
const errLine = (el: FakeElement) => byClass(el, "status").filter((e) => (e.attrs.class ?? "").split(" ").includes("bad"));
const press = (el: FakeElement | undefined) => {
  expect(el, "control").toBeDefined();
  el!.click();
};
/** Presses a button of the open dialog (after it has been drawn). */
const answerDialog = async (label: string) => {
  await flush();
  press(button(root(), label));
};
const pressEscape =() => (document as any).listeners.keydown.forEach((fn: any) => fn({ key: "Escape" }));
const rec = (over: object = {}) => ({ id: `r${nextId++}`, url: "https://github.com/o/a", method: "github-token", ...over });
const show = async (admin = false) => {
  await ui.renderRepos(main(), { admin });
};
/** The view of one repository (`#/repos/<id>`). */
const scopeSwitch = () => byClass(main(), "scope-switch")[0];
const showOne = async (id: string, opts: object = {}) => {
  await view.renderRepo(main(), { id, nav: () => {}, ...opts });
};
const type = (name: string, value: string) => {
  field(root(), name)!.value = value;
};
const choose = (id: string) => {
  const s = field(root(), "method")!;
  s.value = id;
  s.fire("change");
};
/** The first step of Add repository: type the address and press Next. */
const address = (url: string) => {
  type("url", url);
  press(button(root(), "Next"));
};
/** What was sent without the automatic connection tests. */
const saves = () => sent.filter((s) => !s.url.endsWith("/test"));
/** Waits for the save and the test, then presses Done. */
const finish = async () => {
  await flush();
  press(button(root(), "Done"));
  await flush();
};
const tick = (on = true) => {
  const c = field(root(), "replace")!;
  c.checked = on;
  c.fire("change");
};
/** Change authentication: Continue, tick the box, Replace the sign-in, then wait for the save and the test. */
const replaceSignIn = async () => {
  press(button(root(), "Continue"));
  tick();
  press(button(root(), "Replace the sign-in"));
  await flush();
};

describe("pure functions", () => {
  it("lists the methods", () => {
    expect(ui.METHODS.map((m: any) => m.id)).toEqual(["github-token", "https-token", "ssh-deploy-key", "github-app", "local", "none"]);
    for (const m of ui.METHODS) {
      expect(m.label).toBeTruthy();
      expect(Array.isArray(m.help)).toBe(true);
      expect(Array.isArray(m.fields)).toBe(true);
    }
    expect(ui.methodsFor(false).map((m: any) => m.id)).not.toContain("none");
    expect(ui.methodsFor(false).map((m: any) => m.id)).not.toContain("local");
    expect(ui.methodsFor(false, appOptions({ methods: ["github-token", "local"] })).map((m: any) => m.id)).toEqual(["github-token"]);
    // without the server's list the GitHub App is left out, because it may not be set up
    expect(ui.methodsFor(true)).toHaveLength(5);
    expect(ui.methodsFor(true).map((m: any) => m.id)).not.toContain("github-app");
    expect(ui.methodsFor(false, appOptions()).map((m: any) => m.id)).toEqual(["github-token", "https-token", "ssh-deploy-key", "github-app"]);
    expect(ui.methodsFor(false, appOptions({ methods: ["github-token"] })).map((m: any) => m.id)).toEqual(["github-token"]);
    expect(ui.methodsFor(true, appOptions({ methods: ["github-token", "none"] })).map((m: any) => m.id)).toEqual(["github-token", "none"]);
    // the server decides: a user never gets the server's own access, even when it is listed
    expect(ui.methodsFor(false, appOptions({ methods: ["github-token", "none"] })).map((m: any) => m.id)).toEqual(["github-token"]);
    const help = ui.METHODS[0].help.join(" ");
    for (const w of ["Contents", "Issues", "Pull requests", '"Read and write"']) expect(help).toContain(w);
    expect(ui.METHODS.find((m: any) => m.id === "none").help.join(" ")).not.toContain("GitHub");
    const deploy = ui.METHODS.find((m: any) => m.id === "ssh-deploy-key");
    expect(deploy.help.join(" ")).toContain("deploy key with write access");
    expect(deploy.fields).toEqual([]);
  });

  it("methodLabel and connectionStatus", () => {
    expect(ui.methodLabel({ method: "github-token" }, false)).toBe(ui.METHODS[0].label);
    const https = ui.methodLabel({ method: "https-token", username: "ann" }, false);
    expect(https).toContain("HTTPS user name + token");
    expect(https).toContain("ann");
    expect(ui.methodLabel({ method: "none" }, false)).toBe("Needs authentication");
    expect(ui.methodLabel({ method: "none" }, true)).toBe("The server's own access (legacy)");
    expect(ui.methodLabel({ method: "ssh-key" }, false)).toBe("ssh-key");
    expect(ui.connectionStatus({})).toBe("Not tested yet");
    expect(ui.connectionStatus({ connection: connection(true) })).toBe("Connected");
    expect(ui.connectionStatus({ connection: connection(false) })).toBe("Failed");
  });

  it("connectionLines: a failed test shows every check, a good one only the skipped ones", () => {
    expect(ui.connectionLines({})).toEqual([]);
    expect(ui.connectionLines({ connection: connection(false) })).toEqual([
      { ok: false, text: "Read: The host did not accept the token." },
      { ok: false, text: "Write: Not checked." },
    ]);
    expect(ui.connectionLines({ connection: connection(true) })).toEqual([]);
    const api = { check: "github-api", ok: true, skipped: true, code: "deploy-key", message: "Issues and pull requests are not checked." };
    const good = connection(true);
    good.checks.push(api as any);
    expect(ui.connectionLines({ connection: good })).toEqual([{ ok: true, text: "GitHub API: Issues and pull requests are not checked." }]);
  });

  it("repoProblem", () => {
    const ok = { url: "https://x/y", method: "github-token", values: { token: "t" } };
    expect(ui.repoProblem({ ...ok, url: " " })).toBe("Fill in the repository URL.");
    expect(ui.repoProblem({ ...ok, url: "", needUrl: false })).toBe("");
    expect(ui.repoProblem({ ...ok, method: "https-token" })).toBe("Fill in the user name.");
    expect(ui.repoProblem({ ...ok, values: {} })).toBe("Fill in the token.");
    expect(ui.repoProblem({ ...ok, values: {}, needSecret: false })).toBe("");
    expect(ui.repoProblem({ url: "u", method: "none" })).toBe("");
    expect(ui.repoProblem(ok)).toBe("");
    expect(ui.repoProblem({ url: "u", method: "test-key", values: {}, methods: [KEY_METHOD] })).toBe("Fill in the private key.");
  });

  it("readyView shows the list read-only, with who set it", async () => {
    repos = [{ id: "r1", url: "https://github.com/o/a", method: "github-token" }];
    readyAnswer = { items: [{ id: "a", text: "first" }, { id: "b", text: "<b>second</b>" }], isDefault: false };
    await showOne("r1");
    press(button(main(), "Definition of Ready"));
    await flush();
    expect(walk(root()).filter((e) => e.tag === "li").map((e) => e.textContent)).toEqual(["first", "<b>second</b>"]);
    expect(walk(root()).some((e) => e.tag === "b")).toBe(false);
    expect(root().textContent).toContain("Set by your administrator.");
    for (const tag of ["input", "textarea"]) expect(walk(root()).filter((e) => e.tag === tag)).toEqual([]);
    expect(button(root(), "Save")).toBeUndefined();
    readyAnswer = { items: [{ id: "a", text: "first" }], isDefault: true };
    pressEscape();
    await flush();
    press(button(main(), "Definition of Ready"));
    await flush();
    expect(root().textContent).toContain("The default list.");
  });

  it("readyView toasts an error and opens no dialog", async () => {
    repos = [{ id: "r1", url: "https://github.com/o/a", method: "github-token" }];
    await showOne("r1");
    press(button(main(), "Definition of Ready"));
    await flush();
    expect(toastText()).toBe("no such repository");
    expect(root().children).toHaveLength(0);
  });

  it("repoBody", () => {
    expect(ui.repoBody({ url: " u ", method: "github-token", values: { username: "x", token: "t" } })).toEqual({ url: "u", method: "github-token", token: "t" });
    expect(ui.repoBody({ url: "u", method: "https-token", values: { username: " ann ", token: " t " } })).toEqual({ url: "u", method: "https-token", username: "ann", token: "t" });
    expect(ui.repoBody({ method: "https-token", withUrl: false, values: { username: "ann", token: "" } })).toEqual({ method: "https-token", username: "ann" });
    expect(ui.repoBody({ url: "u", method: "none", values: { token: "t" } })).toEqual({ url: "u", method: "none" });
    expect(ui.repoBody({ url: "u", method: "none", withUrl: false })).toEqual({ method: "none" });
    expect(ui.repoBody({ url: "u", method: "test-key", values: { key: "\nline one\nline two\n" }, methods: [KEY_METHOD] }).key).toBe("line one\nline two");
  });

  it("plainError", () => {
    expect(ui.plainError(new TypeError("x"))).toBe("Could not reach the server.");
    expect(ui.plainError(new Error('"github-token" works only for a repository on github.com'))).toMatch(/^GitHub fine-grained personal access token works only/);
    expect(ui.plainError(new Error("that repository belongs to another account"))).toBe("that repository belongs to another account");
  });
});

describe("the page", () => {
  it("repoWebUrl turns the supported address formats into the GitHub page, and nothing else", () => {
    const page = "https://github.com/o/a";
    for (const url of ["https://github.com/o/a", "https://github.com/o/a.git", "https://github.com/o/a/", "https://user@github.com/o/a.git", "git@github.com:o/a.git", "ssh://git@github.com/o/a.git", "git@github.com:o/a"]) expect(ui.repoWebUrl(url), url).toBe(page);
    for (const url of ["", undefined, "https://gitlab.com/o/a", "https://github.com.evil.test/o/a", "https://github.com/o", "https://github.com/o/a/b", "javascript:alert(1)", "https://github.com/../a", "file:///tmp/x", "git@github.com:o/a b"]) expect(ui.repoWebUrl(url), String(url)).toBe("");
  });

  it("is a card table: labelled cells, the repository link first and the actions last", async () => {
    repos = [rec({ url: "git@github.com:o/a.git" }), rec({ url: "https://example.test/x/y" })];
    await show();
    const table = walk(main()).find((e) => e.tag === "table")!;
    expect(table.attrs.class).toBe("table cards");
    expect(table.parent!.attrs.class).toBe("table-box");
    expect(walk(table).find((e) => e.tag === "caption")!.textContent).toBe("My repositories");
    const [first, second] = walk(table).filter((e) => e.tag === "tr" && e.parent!.tag === "tbody");
    const cells = (tr: FakeElement) => tr.children.filter((c): c is FakeElement => c instanceof FakeElement);
    expect(cells(first!).map((c) => c.attrs["data-label"])).toEqual(["Repository", "Authentication", "Connection", "Active runs", "Next step", "Actions"]);
    const link = cells(first!)[0]!.children[0] as FakeElement;
    expect(link.tag).toBe("a");
    expect(link.attrs.href).toBe("https://github.com/o/a");
    expect(link.attrs.rel).toContain("noopener");
    expect(link.textContent).toBe("git@github.com:o/a.git");
    const open = walk(cells(first!)[5]!).filter((e) => e.tag === "a");
    expect(open.map((a) => [a.textContent, a.attrs.href])).toEqual([["Open", `#/repos/${repos[0].id}`]]);
    expect(walk(cells(first!)[5]!).some((e) => e.tag === "button")).toBe(false);
    // an address that is not understood stays plain text
    expect(walk(cells(second!)[0]!).some((e) => e.tag === "a")).toBe(false);
    expect(cells(second!)[0]!.textContent).toBe("https://example.test/x/y");
  });

  it("lists the repositories without per-repository settings", async () => {
    repos = [rec(), rec({ url: "https://git.example.com/a/b", method: "https-token", username: "ann" })];
    await show();
    const text = main().textContent;
    expect(text).toContain("https://github.com/o/a");
    expect(text).toContain("https://git.example.com/a/b");
    expect(text).toContain("GitHub · fine-grained token");
    expect(text).toContain("git.example.com · token of ann");
    expect(text.split("Not tested yet")).toHaveLength(3);
    const rowButtons = walk(main()).filter((e) => e.tag === "button").map((b) => b.textContent);
    expect(rowButtons.filter((t) => t !== "+ Add repository")).toEqual(["Test connection", "Test connection"]);
    // the row keeps the next step and an Open link; the other controls are in the view
    expect(walk(main()).filter((e) => e.tag === "a" && e.textContent === "Open").map((a) => a.attrs.href)).toEqual(repos.map((r) => `#/repos/${r.id}`));
    expect(main().all("input").map((i: FakeElement) => i.attrs["data-focus"])).toEqual(["repos-compact"]);
    for (const tag of ["select", "textarea"]) expect(main().all(tag)).toEqual([]);
    expect(errLine(main())).toEqual([]);
  });

  it("shows the connection status: the pill, the time and the messages", async () => {
    repos = [rec({ connection: connection(true) }), rec({ connection: connection(false) }), rec()];
    await show();
    const cells = walk(main()).filter((e) => e.tag === "td" && e.textContent.includes("Connected") || e.textContent.includes("Failed") || e.textContent === "Not tested yet");
    expect(cells.length).toBeGreaterThan(0);
    // the failed row comes first, then the untested one
    const pills = walk(main()).filter((e) => e.tag === "td" && e.attrs["data-label"] === "Connection").flatMap((td) => byClass(td, "pill"));
    expect(pills.map((p) => p.textContent)).toEqual(["Failed", "Not tested yet", "Connected"]);
    expect(pills.map((p) => p.attrs.class)).toEqual(["pill sem-danger fail", "pill sem-neutral", "pill sem-success ok"]);
    for (const p of pills) expect(p.all("svg")).toHaveLength(1); // an icon and a word
    expect(byClass(main(), "muted").filter((e) => e.textContent.startsWith("tested ")).map((e) => e.textContent)).toEqual(["tested just now", "tested just now"]);
    expect(byClass(main(), "muted").find((e) => e.textContent.startsWith("tested "))!.attrs.title).toBeTruthy();
    expect(byClass(main(), "status").map((e) => [e.attrs.class, e.textContent])).toEqual([
      ["status bad", "Read: The host did not accept the token."],
      ["status bad", "Write: Not checked."],
    ]);
  });

  describe("test connection", () => {
    it("sends the call, disables the button while it runs, then reloads and toasts", async () => {
      const r = rec();
      repos = [r];
      await show();
      holdNext = true;
      const btn = button(main(), "Test connection")!;
      press(btn);
      await flush();
      expect(sent).toEqual([{ method: "POST", url: `/api/repos/${r.id}/test`, body: {} }]);
      expect(btn.disabled).toBe(true);
      expect(btn.textContent).toBe("Testing…");
      repos = [{ ...r, connection: connection(true) }];
      hold!.release();
      await flush();
      expect(toastText()).toBe("Connection works");
      expect(gets).toBe(2);
      expect(byClass(main(), "pill")[0]!.textContent).toBe("Connected");
    });

    it("toasts a failed test as an error", async () => {
      repos = [rec()];
      await show();
      testResult = connection(false);
      press(button(main(), "Test connection"));
      await flush();
      expect(toastText()).toBe("Connection failed");
      expect(gets).toBe(2);
    });

    it("toasts a 409 and a network failure", async () => {
      repos = [rec()];
      await show();
      answers.push({ status: 409, error: "a test of this repository is running already; wait for it to finish" });
      press(button(main(), "Test connection"));
      await flush();
      expect(toastText()).toBe("a test of this repository is running already; wait for it to finish");
      expect(gets).toBe(2);
      // the failure stays on the row, and there is one test button
      expect(main().textContent).toContain("The test could not run. a test of this repository is running already");
      expect(button(main(), "Test connection")).toBeUndefined();
      answers.push("throw");
      press(button(main(), "Test again"));
      await flush();
      expect(toastText()).toBe("Could not reach the server.");
      expect(main().textContent).toContain("The test could not run. Could not reach the server.");
      expect(button(main(), "Test again")!.disabled).toBeFalsy();
    });

    it("api.testRepo posts to the escaped address", async () => {
      await api.testRepo("a b");
      expect(sent).toEqual([{ method: "POST", url: "/api/repos/a%20b/test", body: {} }]);
    });
  });

  it("shows an empty list", async () => {
    await show();
    expect(main().textContent).toContain("No repositories yet.");
    expect(button(main(), "+ Add repository")).toBeDefined();
  });

  it("puts the table in its own scroll box", async () => {
    repos = [rec()];
    await show();
    const box = byClass(main(), "table-box");
    expect(box).toHaveLength(1);
    expect(box[0]!.all("table")).toHaveLength(1);
  });

  it("gives the focus back to the new + Add repository button of the toolbar and of the empty list", async () => {
    await show();
    const adds = () => walk(main()).filter((e) => e.tag === "button" && e.textContent === "+ Add repository");
    expect(adds().map((b) => b.attrs["data-focus"])).toEqual(["add-toolbar", "add-empty"]);
    for (const i of [0, 1]) {
      const opener = adds()[i]!;
      opener.focus();
      press(opener);
      pressEscape();
      await flush();
      const now = adds()[i]!;
      expect(now).not.toBe(opener);
      expect((document as any).activeElement).toBe(now);
    }
  });

  it("gives the focus back to Change authentication of the view", async () => {
    repos = [rec(), rec({ url: "https://github.com/o/b" })];
    await showOne(repos[1].id);
    const changes = () => walk(main()).filter((e) => e.tag === "button" && e.textContent === "Change authentication");
    const opener = changes()[0]!;
    opener.focus();
    press(opener);
    pressEscape();
    await flush();
    expect((document as any).activeElement).toBe(changes()[0]);
    expect((document as any).activeElement).not.toBe(opener);
  });

  it("adds a repository as a user", async () => {
    await show();
    press(button(main(), "+ Add repository"));
    expect(field(root(), "url")).toBeDefined();
    expect(field(root(), "method")).toBeUndefined();
    address("https://git.example.com/a/b");
    expect(field(root(), "method")!.all("option")).toHaveLength(3);
    const token = field(root(), "token")!;
    expect(token.attrs.type).toBe("password");
    expect(token.value).toBe("");
    const help = byClass(root(), "field").find((e) => e.all("small").length > 0)!;
    expect(help.all("small")).toHaveLength(2);
    expect(help.textContent).toContain("Pull requests");
    choose("https-token");
    expect(field(root(), "username")).toBeDefined();
    expect(field(root(), "token")!.attrs.type).toBe("password");
    type("username", "ann");
    type("token", TOKEN);
    press(button(root(), "Add repository"));
    await flush();
    expect(saves()).toEqual([{ method: "POST", url: "/api/repos", body: { url: "https://git.example.com/a/b", method: "https-token", username: "ann", token: TOKEN } }]);
    await finish();
    expect(root().children).toEqual([]);
    expect(gets).toBe(2);
    expect(main().textContent).toContain("https://git.example.com/a/b");
    expect(main().textContent).not.toContain(TOKEN);
  });

  it("adds a repository as an admin with the server's own access", async () => {
    await show(true);
    press(button(main(), "+ Add repository"));
    address("https://github.com/o/a");
    expect(field(root(), "method")!.all("option")).toHaveLength(4);
    choose("none");
    expect(root().all("input").map((i) => i.attrs.name)).toEqual([]);
    press(button(root(), "Add repository"));
    await flush();
    expect(saves()[0]!.body).toEqual({ url: "https://github.com/o/a", method: "none" });
    expect(sent).toHaveLength(1);
    await finish();
  });

  it("supports a method with a multi-line secret", async () => {
    await show();
    const done = ui.repoDialog({ admin: false, methods: [KEY_METHOD] });
    address("https://github.com/o/a");
    const ta = field(root(), "key")!;
    expect(ta.tag).toBe("textarea");
    expect(ta.value).toBe("");
    expect(root().all("input").map((i) => i.attrs.name)).toEqual([]);
    press(button(root(), "Add repository"));
    expect(errLine(root())[0]!.textContent).toBe("Fill in the private key.");
    expect(sent).toEqual([]);
    ta.value = "a\nb\n";
    press(button(root(), "Add repository"));
    await finish();
    await done;
    expect(saves()[0]!.body).toEqual({ url: "https://github.com/o/a", method: "test-key", key: "a\nb" });
  });

  it("checks an empty URL before sending", async () => {
    await show();
    press(button(main(), "+ Add repository"));
    press(button(root(), "Next"));
    expect(errLine(root())[0]!.textContent).toBe("Fill in the repository URL.");
    expect(field(root(), "url")!.attrs["aria-invalid"]).toBe("true");
    expect(field(root(), "method")).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it("spaces the dialog like the other dialogs", async () => {
    await show();
    press(button(main(), "+ Add repository"));
    expect(field(root(), "url")!.parent!.parent!.attrs.class).toBe("stack");
    address("https://github.com/o/a");
    expect(field(root(), "token")!.parent!.parent!.attrs.class).toBe("stack");
  });

  it.each([
    [400, "not a repository address: nope"],
    [409, "that repository belongs to another account"],
    [409, "you have that repository already"],
    [400, "at most 50 repositories"],
  ])("shows a server error %i in the dialog", async (status, error) => {
    await show();
    press(button(main(), "+ Add repository"));
    address("https://github.com/o/a");
    type("token", TOKEN);
    answers.push({ status, error });
    press(button(root(), "Add repository"));
    await flush();
    expect(errLine(root())[0]!.textContent).toBe(error);
    expect(root().children.length).toBe(1);
    // an address error is shown on the address view; the others stay with the form
    expect(!!field(root(), "method")).toBe(!/you have that repository|address/.test(error));
    expect(button(root(), "Add repository")?.disabled ?? false).toBe(false);
  });

  it("explains a network failure", async () => {
    await show();
    press(button(main(), "+ Add repository"));
    address("https://github.com/o/a");
    type("token", TOKEN);
    answers.push("throw");
    press(button(root(), "Add repository"));
    await flush();
    expect(errLine(root())[0]!.textContent).toBe("Could not reach the server.");
  });

  describe("change authentication", () => {
    const open = async (r: any, admin = false) => {
      repos = [r];
      await showOne(r.id, { admin });
      press(button(main(), "Change authentication"));
    };
    const https = () => rec({ url: "https://git.example.com/a/b", method: "https-token", username: "ann" });

    it("prefills and sends only what changed", async () => {
      const r = https();
      await open(r);
      expect(field(root(), "url")).toBeUndefined();
      expect(root().textContent).toContain(r.url);
      expect(field(root(), "method")!.value).toBe("https-token");
      expect(field(root(), "username")!.value).toBe("ann");
      expect(field(root(), "token")!.value).toBe("");
      type("username", "ann2");
      press(button(root(), "Continue"));
      expect(sent).toEqual([]);
      tick();
      press(button(root(), "Replace the sign-in"));
      await flush();
      expect(sent).toEqual([{ method: "PUT", url: `/api/repos/${r.id}/auth`, body: { method: "https-token", username: "ann2" } }, { method: "POST", url: `/api/repos/${r.id}/test`, body: {} }]);
      await finish();
      expect(root().children).toEqual([]);
    });

    it("needs a token for a new method", async () => {
      await open(https());
      choose("github-token");
      press(button(root(), "Continue"));
      expect(errLine(root())[0]!.textContent).toBe("Fill in the token.");
      expect(sent).toEqual([]);
      type("token", TOKEN);
      await replaceSignIn();
      expect(saves()[0]!.body).toEqual({ method: "github-token", token: TOKEN });
    });

    it("sends nothing when nothing changed", async () => {
      await open(https());
      press(button(root(), "Continue"));
      await flush();
      expect(sent).toEqual([]);
      expect(root().children).toEqual([]);
    });

    it("goes back to the form on a failed save, reads the record again and asks to confirm again", async () => {
      await open(https());
      type("username", "ann2");
      const msg = "the repository was changed, but an old key is still in the Keychain";
      answers.push({ status: 500, error: msg });
      await replaceSignIn();
      expect(errLine(root())[0]!.textContent).toContain(msg);
      expect(gets).toBe(2);
      // after an uncertain save the token is asked for again
      press(button(root(), "Continue"));
      expect(errLine(root())[0]!.textContent).toBe("Fill in the token.");
      type("token", TOKEN);
      press(button(root(), "Continue"));
      expect(field(root(), "replace")).toBeDefined();
      expect(root().textContent).toContain("The last change may not have finished.");
      tick();
      press(button(root(), "Replace the sign-in"));
      await flush();
      expect(saves()).toHaveLength(2);
      expect(saves()[1]!.body).toEqual({ ...saves()[0]!.body, token: TOKEN });
    });

    it("starts a user's record without a method on GitHub", async () => {
      await open(rec({ method: "none" }));
      expect(field(root(), "method")!.value).toBe("github-token");
      press(button(root(), "Continue"));
      expect(errLine(root())[0]!.textContent).toBe("Fill in the token.");
    });

    it("never shows the token again", async () => {
      await show();
      press(button(main(), "+ Add repository"));
      address("https://github.com/o/a");
      type("token", TOKEN);
      press(button(root(), "Add repository"));
      await finish();
      expect(main().textContent).not.toContain(TOKEN);
      await showOne(repos[0].id);
      expect(main().textContent).not.toContain(TOKEN);
      press(button(main(), "Change authentication"));
      expect(root().textContent).not.toContain(TOKEN);
      expect(walk(root()).some((e) => e.value === TOKEN)).toBe(false);
    });
  });

  describe("remove", () => {
    let navs: string[];
    beforeEach(() => {
      navs = [];
    });
    const open = async (r: any) => {
      repos = [r];
      await showOne(r.id, { nav: (hash: string) => navs.push(hash) });
    };

    it("asks first", async () => {
      const r = rec();
      await open(r);
      press(button(main(), "Remove"));
      await answerDialog("Cancel");
      await flush();
      expect(sent).toEqual([]);
      expect(root().children).toHaveLength(0);
      expect(button(main(), "Remove")!.disabled).toBeFalsy();
      expect(navs).toEqual([]);
    });

    it("removes after a confirmation, disables the button meanwhile and goes back to the list", async () => {
      const r = rec();
      await open(r);
      holdNext = true;
      const btn = button(main(), "Remove")!;
      press(btn);
      await flush();
      expect(root().textContent).toContain(`Remove ${r.url} from the Foundry? Its settings and its watchers are deleted. Its stored token is deleted too. The repository itself is not changed.`);
      await answerDialog("Remove");
      await flush();
      expect(btn.disabled).toBe(true);
      expect(sent).toEqual([{ method: "DELETE", url: `/api/repos/${r.id}`, body: undefined }]);
      hold!.release();
      await flush();
      expect(toastText()).toBe("Repository removed");
      expect(navs).toEqual(["#/repos"]);
      expect(errLine(main())).toEqual([]);
    });

    it("shows a failed removal on the view without a retry", async () => {
      await open(rec());
      answers.push({ status: 409, error: "a run uses this repository" });
      press(button(main(), "Remove"));
      await answerDialog("Remove");
      await flush();
      expect(errLine(main())[0]!.textContent).toBe("a run uses this repository");
      expect(button(main(), "Try again")).toBeUndefined();
      expect(navs).toEqual([]);
    });

    describe("cleanup retry", () => {
      const msg = "the repository was removed, but an old key is still in the Keychain";
      const first = async () => {
        const r = rec();
        await open(r);
        answers.push({ status: 500, error: msg });
        press(button(main(), "Remove"));
        await answerDialog("Remove");
        await flush();
        expect(errLine(main())[0]!.textContent).toContain(msg);
        expect(navs).toEqual([]);
        return r;
      };

      it("a 404 on the repeat means the cleanup is done", async () => {
        const r = await first();
        answers.push({ status: 404, error: "no such repository" });
        press(button(main(), "Try again"));
        await flush();
        expect(sent[1]).toEqual({ method: "DELETE", url: `/api/repos/${r.id}`, body: undefined });
        expect(root().children).toHaveLength(0); // no second question
        expect(toastText()).toBe("Repository removed");
        expect(navs).toEqual(["#/repos"]);
      });

      it("a second 500 keeps the line and the button", async () => {
        await first();
        answers.push({ status: 500, error: msg });
        press(button(main(), "Try again"));
        await flush();
        expect(errLine(main())).toHaveLength(1);
        expect(button(main(), "Try again")).toBeDefined();
        expect(navs).toEqual([]);
      });

      it("a 200 on the repeat goes back to the list", async () => {
        await first();
        press(button(main(), "Try again"));
        await flush();
        expect(navs).toEqual(["#/repos"]);
      });
    });
  });
});

describe("the user display and the stored credentials", () => {
  it("draws no switch and never asks for the stored credentials", async () => {
    repos = [rec()];
    const urls: string[] = [];
    const real = (globalThis as any).fetch;
    (globalThis as any).fetch = (url: string, init: any) => (urls.push(url), real(url, init));
    await ui.renderRepos(main(), {});
    expect(scopeSwitch()).toBeUndefined();
    expect(urls.some((u) => u.includes("/api/admin/credentials"))).toBe(false);
    for (const file of ["user/app.js", "repos.js", "repo-view.js", "integration.js"]) {
      expect(readFileSync(new URL(`../ui/${file}`, import.meta.url), "utf8"), file).not.toContain("allCredentials");
    }
  });
});

describe("the Mine / All switch", () => {
  it("is drawn with switcher: true, with aria-current on Mine", async () => {
    repos = [rec()];
    await ui.renderRepos(main(), { admin: true, switcher: true });
    const links = walk(scopeSwitch()!).filter((e) => e.tag === "a");
    expect(links.map((e) => [e.textContent, e.attrs.href, e.attrs["aria-current"]])).toEqual([["Mine", "#/repos", "page"], ["All", "#/all-repos", undefined], ["Credentials", "#/credentials", undefined]]);
    expect(main().textContent).toContain("My repositories");
  });

  it("is not drawn by default, and the default makes only the three known requests", async () => {
    repos = [rec()];
    const urls: string[] = [];
    const real = (globalThis as any).fetch;
    (globalThis as any).fetch = (url: string, init: any) => (urls.push(`${init.method} ${url.split("?")[0]}`), real(url, init));
    await ui.renderRepos(main(), { admin: false });
    await flush();
    expect(scopeSwitch()).toBeUndefined();
    expect([...new Set(urls)].sort()).toEqual(["GET /api/repos", "GET /api/repos/methods", "GET /api/runs"]);
  });
});

describe("a wish from the command palette", () => {
  let wishes: any;
  beforeAll(async () => {
    wishes = await import("../ui/palette-data.js" as string);
  });
  beforeEach(() => {
    wishes.resetWishes();
    (document as any).activeElement = null;
  });
  const rowOf = (id: string) => walk(main()).find((e) => e.tag === "tr" && e.attrs["data-repo"] === id)!;

  it("focuses the row of a wish that came before the page was drawn", async () => {
    repos = [rec({ id: "x1" }), rec({ id: "x2" })];
    wishes.sendWish("repos", { repo: "x2" });
    await show();
    expect(rowOf("x2").attrs.tabindex).toBe("-1");
    expect((document as any).activeElement).toBe(rowOf("x2"));
    expect(rowOf("x1").attrs.tabindex).toBeUndefined();
  });

  it("does the same on the page that is open", async () => {
    repos = [rec({ id: "x1" }), rec({ id: "x2" })];
    await show();
    wishes.sendWish("repos", { repo: "x1" });
    expect((document as any).activeElement).toBe(rowOf("x1"));
  });

  it("leaves the focus alone for an id that is not listed", async () => {
    repos = [rec({ id: "x1" })];
    await show();
    wishes.sendWish("repos", { repo: "nope" });
    wishes.sendWish("repos", {});
    expect((document as any).activeElement).toBeNull();
  });

  it("frees the slot when the page is left, also after a reload", async () => {
    repos = [rec({ id: "x1" })];
    const first = await ui.renderRepos(main(), { admin: false });
    const second = await ui.renderRepos(main(), { admin: false });
    // the older render's cleanup leaves the newer one's handler alone
    first();
    wishes.sendWish("repos", { repo: "x1" });
    expect((document as any).activeElement).toBe(rowOf("x1"));
    (document as any).activeElement = null;
    second();
    wishes.sendWish("repos", { repo: "x1" });
    expect((document as any).activeElement).toBeNull();
    expect(wishes.takeWish("repos")).toEqual({ repo: "x1" });
  });

  it("focusRepoRow works with a NodeList, which has no find()", async () => {
    repos = [rec({ id: "x1" })];
    await show();
    const row = rowOf("x1");
    const nodeList = { 0: row, length: 1, [Symbol.iterator]: function* () { yield row; } };
    ui.focusRepoRow({ querySelectorAll: () => nodeList }, "x1");
    expect((document as any).activeElement).toBe(row);
  });

  it("focusRepoRow scrolls the row into view when the browser can", async () => {
    repos = [rec({ id: "x1" })];
    await show();
    const scroll = vi.fn();
    (rowOf("x1") as any).scrollIntoView = scroll;
    ui.focusRepoRow(main(), "x1");
    expect(scroll).toHaveBeenCalledWith({ block: "center" });
  });
});

describe("late answers", () => {
  it("does not draw over another page after the person left", async () => {
    (globalThis as any).location = { hash: "#/repos" };
    const gate: (() => void)[] = [];
    heldGets.push(gate);
    const loading = ui.renderRepos(main(), { admin: false });
    await flush();
    (globalThis as any).location = { hash: "#/runs" };
    main().textContent = "Runs page";
    gate.forEach((r) => r());
    await loading;
    expect(main().textContent).toBe("Runs page");
  });

  it.each(["#/repos/x", "#/%72epos/x"])("draws the list on a longer address %s", async (hash) => {
    (globalThis as any).location = { hash };
    repos = [rec()];
    main().textContent = "old page";
    await show(true);
    expect(main().textContent).toContain("https://github.com/o/a");
    expect(main().textContent).not.toContain("old page");
  });

  it("drops the answer of a load that a cleanup has cancelled", async () => {
    (globalThis as any).location = { hash: "#/repos" };
    await show();
    const cleanup = await ui.renderRepos(main(), { admin: false });
    const gate: (() => void)[] = [];
    heldGets.push(gate);
    const loading = ui.renderRepos(main(), { admin: false });
    await flush();
    cleanup();
    (globalThis as any).location = { hash: "#/runs" }; // the person went on to another page
    main().textContent = "other";
    gate.forEach((r) => r());
    await loading;
    expect(main().textContent).toBe("other");
  });

  it("draws only the newest of overlapping loads", async () => {
    (globalThis as any).location = { hash: "#/repos" };
    const r = rec();
    repos = [r];
    const older: (() => void)[] = [];
    heldGets.push(older); // the older load sees the repository
    const first = ui.renderRepos(main(), { admin: false });
    await flush();
    repos = [];
    const second = ui.renderRepos(main(), { admin: false });
    await flush();
    expect(main().textContent).toContain("No repositories yet.");
    older.forEach((f) => f());
    await Promise.all([first, second]);
    expect(main().textContent).toContain("No repositories yet.");
    expect(main().textContent).not.toContain(r.url);
  });
});

describe("the repository filter", () => {
  const NOT_IN_LIST = "This repository is not in your list. It may have been removed, or you may not have access.";
  const urls = () => byClass(main(), "repo-name").map((e) => e.textContent);
  const bars = () => byClass(main(), "filter-bar");
  const setHash = (hash: string) => {
    (globalThis as any).location = { hash };
  };
  const setup = () => {
    repos = [rec({ url: "https://github.com/o/a", github: "o/a" }), rec({ url: "https://github.com/o/b", github: "o/b" })];
  };
  const showFiltered = (repo: string, go: (h: string) => void = () => {}) => ui.renderRepos(main(), { admin: false, query: { repo }, go });

  it("shows only the matching record and the chip", async () => {
    setup();
    setHash("#/repos?repo=O%2FA");
    await showFiltered("O/A");
    expect(urls()).toEqual(["o/a"]);
    expect(main().textContent).toContain("Repository: O/A");
  });

  it("matches a record without github through its address", async () => {
    repos = [rec({ url: "git@github.com:o/a.git" }), rec({ url: "https://github.com/o/b" })];
    await showFiltered("o/a");
    expect(urls()).toEqual(["git@github.com:o/a.git"]);
  });

  it("draws the same page without a filter", async () => {
    setup();
    await show();
    expect(bars()).toHaveLength(0);
    expect(urls()).toHaveLength(2);
    repos = [];
    await show();
    expect(main().textContent).toContain("No repositories yet.");
  });

  it("says the repository is not in the list, keeps Add repository, and clears without a new request", async () => {
    setup();
    const go = vi.fn();
    await showFiltered("x/y", go);
    expect(main().textContent).toContain(NOT_IN_LIST);
    expect(button(main(), "+ Add repository")).toBeDefined();
    gets = 0;
    press(button(main(), "Clear filters"));
    expect(go).toHaveBeenCalledWith("#/repos");
    expect(urls()).toHaveLength(2);
    expect(bars()).toHaveLength(0);
    expect(gets).toBe(0);
  });

  it("removes the filter with the chip's ×, without a new request", async () => {
    setup();
    const go = vi.fn();
    await showFiltered("o/a", go);
    gets = 0;
    press(button(main(), "×"));
    expect(go).toHaveBeenCalledWith("#/repos");
    expect(urls()).toHaveLength(2);
    expect(gets).toBe(0);
  });

  it("keeps the filter on reload and draws the notice with the bar", async () => {
    setup();
    setHash("#/repos?repo=o%2Fa");
    await showFiltered("o/a");
    testResult = { ok: true };
    press(button(main(), "Test connection"));
    await flush();
    await flush();
    expect(urls()).toEqual(["o/a"]);
    expect(bars()).toHaveLength(1);
    await ui.renderRepos(main(), { admin: false, query: { repo: "o/a" }, notice: { text: "Could not clean up." } });
    expect(main().textContent).toContain("Could not clean up.");
    expect(button(main(), "Try again")).toBeUndefined();
    expect(bars()).toHaveLength(1);
  });

  it("a filter removed while a reload runs stays removed", async () => {
    setup();
    setHash("#/repos?repo=o%2Fa");
    await showFiltered("o/a");
    testResult = { ok: true };
    const gate: (() => void)[] = [];
    press(button(main(), "Test connection"));
    heldGets.push(gate);
    await flush();
    await flush();
    press(button(main(), "×"));
    gate.forEach((r) => r());
    await flush();
    await flush();
    expect(urls()).toHaveLength(2);
    expect(bars()).toHaveLength(0);
  });

  it("accepts an address with a query and drops a late answer", async () => {
    setup();
    setHash("#/repos?repo=o%2Fa");
    main().textContent = "old";
    await showFiltered("o/a");
    expect(main().textContent).not.toBe("old");
    const gate: (() => void)[] = [];
    heldGets.push(gate);
    const loading = showFiltered("o/a");
    await flush();
    setHash("#/runs?repo=o%2Fa");
    main().textContent = "Runs page";
    gate.forEach((r) => r());
    await loading;
    expect(main().textContent).toBe("Runs page");
  });
});

describe("the SSH deploy key", () => {
  const SSH = "git@github.com:o/a.git";
  const deployRec = (over: object = {}): ReturnType<typeof rec> & { publicKey?: string } => rec({ url: SSH, method: "ssh-deploy-key", publicKey: nextKey(), ...over });
  const keyOf = (r: any) => byClass(main(), "field").flatMap((e) => e.all("code")).find((c) => c.textContent === r.publicKey);
  afterEach(() => vi.unstubAllGlobals());

  it("adds one as a user: the placeholder changes, and the list points to the repository for the key", async () => {
    await show();
    press(button(main(), "+ Add repository"));
    expect(field(root(), "url")!.attrs.placeholder).toBe("https://github.com/owner/name");
    address(SSH);
    // an SSH address preselects the deploy key
    expect(field(root(), "method")!.value).toBe("ssh-deploy-key");
    expect(root().all("input").map((i) => i.attrs.name)).toEqual([]);
    press(button(root(), "Add repository"));
    await finish();
    expect(saves()).toEqual([{ method: "POST", url: "/api/repos", body: { url: SSH, method: "ssh-deploy-key" } }]);
    // the key is on the repository page, not on the row
    expect(main().textContent).not.toContain(repos[0].publicKey);
    expect(main().textContent).not.toContain(ui.DEPLOY_KEY_HINT);
    expect(main().textContent).toContain("deploy key ssh-ed25519");
    expect(main().textContent).toContain("Open the repository to find its public key");
    await showOne(repos[0].id);
    expect(main().textContent).toContain(repos[0].publicKey);
    expect(main().textContent).toContain(ui.DEPLOY_KEY_HINT);
  });

  it("copies the key", async () => {
    const r = deployRec();
    repos = [r];
    await showOne(r.id);
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    press(button(main(), "Copy"));
    await flush();
    expect(writeText).toHaveBeenCalledWith(r.publicKey);
    expect(toastText()).toBe("Public key copied");
    vi.stubGlobal("navigator", {});
    press(button(main(), "Copy"));
    await flush();
    expect(toastText()).toBe("Could not copy. Select the key and copy it yourself.");
    expect(keyOf(r)!.attrs.class!.split(" ")).toContain("select-all");
  });

  it("generates a new key only after a confirmation, and shows it", async () => {
    const r = deployRec();
    repos = [r];
    await showOne(r.id);
    press(button(main(), "Generate a new key"));
    await answerDialog("Cancel");
    await flush();
    expect(sent).toEqual([]);
    holdNext = true;
    const btn = button(main(), "Generate a new key")!;
    press(btn);
    await flush();
    const asked = walk(root()).find((e) => e.tag === "p")!.textContent;
    await answerDialog("Generate a new key");
    await flush();
    expect(asked).toBe(`Generate a new key for ${SSH}? The old key is deleted and stops working. Add the new public key as a deploy key and remove the old one.`);
    expect(btn.disabled).toBe(true);
    expect(sent).toEqual([{ method: "PUT", url: `/api/repos/${r.id}/auth`, body: { newKey: true } }]);
    hold!.release();
    await flush();
    expect(toastText()).toBe("New key generated");
    expect(main().textContent).toContain(repos[0].publicKey);
    expect(main().textContent).not.toContain(r.publicKey);
  });

  it("shows a failed new key on the view without a retry", async () => {
    repos = [deployRec()];
    await showOne(repos[0].id);
    answers.push({ status: 500, error: "the SSH key could not be made; see the server log" });
    press(button(main(), "Generate a new key"));
    await answerDialog("Generate a new key");
    await flush();
    expect(errLine(main())[0]!.textContent).toBe("the SSH key could not be made; see the server log");
    expect(button(main(), "Try again")).toBeUndefined();
  });

  it("asks about the stored key when removing", async () => {
    repos = [deployRec(), rec()];
    const asked: string[] = [];
    for (const r of repos) {
      await showOne(r.id);
      press(button(main(), "Remove"));
      await flush();
      asked.push(walk(root()).find((e) => e.tag === "p")?.textContent ?? "");
      await answerDialog("Cancel");
    }
    expect(asked[0]).toContain("Its stored key is deleted too.");
    expect(asked[1]).toContain("Its stored token is deleted too.");
  });

  it("a token repository has no key block and no new-key button", async () => {
    repos = [rec()];
    await showOne(repos[0].id);
    expect(button(main(), "Copy")).toBeUndefined();
    expect(button(main(), "Generate a new key")).toBeUndefined();
    expect(main().textContent).not.toContain("Public key");
  });

  describe("change authentication", () => {
    const open = async (r: any) => {
      repos = [r];
      await showOne(r.id);
      press(button(main(), "Change authentication"));
    };

    it("asks for the SSH address on an https record", async () => {
      const r = rec();
      await open(r);
      expect(field(root(), "url")).toBeUndefined();
      choose("ssh-deploy-key");
      const url = field(root(), "url")!;
      expect(url.attrs.class).toBe("mono");
      expect(url.value).toBe("");
      expect(root().textContent).toContain("SSH address");
      press(button(root(), "Continue"));
      expect(errLine(root())[0]!.textContent).toBe("Fill in the repository URL.");
      expect(sent).toEqual([]);
      type("url", SSH);
      press(button(root(), "Continue"));
      expect(sent).toEqual([]);
      expect(root().textContent).toContain(`The address changes to ${SSH}.`);
      tick();
      press(button(root(), "Replace the sign-in"));
      await flush();
      expect(saves()).toEqual([{ method: "PUT", url: `/api/repos/${r.id}/auth`, body: { url: SSH, method: "ssh-deploy-key" } }]);
    });

    it("keeps what was typed in the address when the method changes back and forth", async () => {
      await open(rec());
      choose("ssh-deploy-key");
      type("url", SSH);
      choose("https-token");
      expect(field(root(), "url")).toBeUndefined();
      choose("ssh-deploy-key");
      expect(field(root(), "url")!.value).toBe(SSH);
    });

    it("asks for an https address when a deploy-key record changes to a token method", async () => {
      const r = deployRec();
      await open(r);
      expect(field(root(), "url")).toBeUndefined();
      choose("github-token");
      const url = field(root(), "url")!;
      expect(url.attrs.placeholder).toBe("https://github.com/owner/name");
      expect(root().textContent).toContain("HTTPS address");
      type("token", TOKEN);
      press(button(root(), "Continue"));
      expect(errLine(root())[0]!.textContent).toBe("Fill in the repository URL.");
      type("url", "https://github.com/o/a");
      await replaceSignIn();
      expect(saves()).toEqual([{ method: "PUT", url: `/api/repos/${r.id}/auth`, body: { url: "https://github.com/o/a", method: "github-token", token: TOKEN } }]);
    });

    it("has no address input on an SSH record", async () => {
      const r = rec({ url: SSH, method: "none" });
      await open(r);
      choose("ssh-deploy-key");
      expect(field(root(), "url")).toBeUndefined();
      await replaceSignIn();
      expect(saves()).toEqual([{ method: "PUT", url: `/api/repos/${r.id}/auth`, body: { method: "ssh-deploy-key" } }]);
    });
  });

  it("shows the method name in a server error", async () => {
    await show();
    press(button(main(), "+ Add repository"));
    address("https://github.com/o/a");
    choose("ssh-deploy-key");
    type("url", "git@github.com:o/a.git");
    answers.push({ status: 400, error: '"ssh-deploy-key" works only with an SSH address' });
    press(button(root(), "Add repository"));
    await flush();
    expect(errLine(root())[0]!.textContent).toBe("SSH deploy key works only with an SSH address");
  });

  it("isSshUrl", () => {
    for (const u of ["git@github.com:o/a.git", "ssh://git@host/a/b", " SSH://host/a", "GIT@host:a/b"]) expect(ui.isSshUrl(u), u).toBe(true);
    for (const u of ["https://github.com/o/a", "o/a", "", undefined]) expect(ui.isSshUrl(u), String(u)).toBe(false);
  });
});

describe("wiring", () => {
  const read = (p: string) => readFileSync(new URL(`../ui/${p}`, import.meta.url), "utf8");
  it("links the page for every account", async () => {
    expect(read("index.html")).toContain('href="#/repos" data-nav="repos" data-extra>Repositories<');
    const ia = (await import("../ui/ia.js" as string)) as { subnavFor: (r: string, d: string) => { href: string; label: string }[] };
    expect(ia.subnavFor("admin", "repos")).toEqual([]);
    const app = read("app.js");
    expect(app).toContain('from "./repos.js"');
    expect(app).toContain('section === "repos"');
    expect(read("user/index.html")).toContain('href="#/repos" data-nav="repos" data-extra>My repositories<');
    expect(read("user/app.js")).toContain('from "/repos.js"');
  });

  it("api calls use the right routes and errors carry the status", async () => {
    const seen: string[] = [];
    (globalThis as any).fetch = async (url: string, init: any) => {
      seen.push(`${init.method} ${url}`);
      return url === "/api/repos/conflict" ? { ok: false, status: 409, statusText: "Conflict", json: async () => ({ error: "taken" }) } : { ok: true, status: 200, json: async () => ({}) };
    };
    await api.repos();
    await api.addRepo({});
    await api.setRepoAuth("a b", {});
    await api.removeRepo("x");
    expect(seen).toEqual(["GET /api/repos", "POST /api/repos", "PUT /api/repos/a%20b/auth", "DELETE /api/repos/x"]);
    const e = await api.removeRepo("conflict").catch((x: any) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e.message).toBe("taken");
    expect(e.status).toBe(409);
  });
});

describe("the GitHub App", () => {
  const anchors = (el: FakeElement) => walk(el).filter((e) => e.tag === "a");
  const optionIds = () => field(root(), "method")!.children.map((o: any) => o.value);
  const NOT_AVAILABLE = "GitHub App is not available";
  /** Links to other sites, leaving out the repository link, Open and the back link. */
  const external = () => anchors(main()).filter((a) => a.attrs.class !== "repo-link" && (a.attrs.href ?? "").startsWith("https://"));

  it("asks the server for the methods", async () => {
    methodsAnswer = appOptions();
    const r = await api.repoMethods();
    expect(r.githubApp.available).toBe(true);
    expect(methodsCalls).toBe(1);
  });

  it("offers the method only when the app is set up, and says why not", async () => {
    methodsAnswer = appOptions();
    await show();
    press(button(main(), "+ Add repository"));
    address("https://github.com/o/a");
    expect(optionIds()).toEqual(["github-token", "https-token", "ssh-deploy-key", "github-app"]);
    expect(root().textContent).not.toContain(NOT_AVAILABLE);
    pressEscape();
    await flush();

    methodsAnswer = { methods: ["github-token", "https-token", "ssh-deploy-key"], githubApp: { available: false } };
    await show();
    press(button(main(), "+ Add repository"));
    address("https://github.com/o/a");
    expect(optionIds()).not.toContain("github-app");
    expect(root().textContent).toContain(`${NOT_AVAILABLE}: the administrator has not set up the app (Settings → GitHub App).`);
  });

  it("shows the link and no token field, and sends the url and the method", async () => {
    methodsAnswer = appOptions();
    await show();
    press(button(main(), "+ Add repository"));
    address("https://github.com/o/a");
    choose("github-app");
    expect(field(root(), "token")).toBeUndefined();
    const [link] = anchors(root());
    expect(link!.attrs.href).toBe(APP_URL);
    expect(link!.attrs.rel).toBe("noopener noreferrer");
    expect(link!.attrs.target).toBe("_blank");
    expect(root().textContent).toContain("The connection is tested right after you save.");
    expect(root().textContent).not.toContain("press Test connection");
    press(button(root(), "Add repository"));
    await flush();
    expect(saves()).toEqual([{ method: "POST", url: "/api/repos", body: { url: "https://github.com/o/a", method: "github-app" } }]);
    expect(sent).toHaveLength(2);
  });

  it("shows the server's sentence when the app is not installed", async () => {
    methodsAnswer = appOptions();
    answers = [{ status: 409, error: "the GitHub App is not installed on this repository; install it with the link on the page, then save again" }];
    await show();
    press(button(main(), "+ Add repository"));
    address("https://github.com/o/a");
    choose("github-app");
    press(button(root(), "Add repository"));
    await flush();
    expect(errLine(root())[0]!.textContent).toContain("is not installed on this repository");
    expect(root().children.length).toBeGreaterThan(0);
  });

  it("draws only a link to github.com/apps/<name>/installations/new", () => {
    expect(ui.appInstallUrl(appOptions())).toBe(APP_URL);
    for (const url of ["https://evil.example/apps/x/installations/new", "http://github.com/apps/x/installations/new", "https://github.com/apps/x/installations/new?next=1", "javascript:alert(1)", "https://github.com/apps//installations/new", 5, undefined]) {
      expect(ui.appInstallUrl({ githubApp: { available: true, installUrl: url } }), String(url)).toBe("");
    }
    expect(ui.appInstallUrl(undefined)).toBe("");
  });

  it("does not draw a bad link in the dialog", async () => {
    methodsAnswer = appOptions({ githubApp: { available: true, installUrl: "https://evil.example/x" } });
    await show();
    press(button(main(), "+ Add repository"));
    address("https://github.com/o/a");
    choose("github-app");
    expect(anchors(root())).toEqual([]);
  });

  it("shows the label on the row and the link on the view", async () => {
    methodsAnswer = appOptions();
    repos = [rec({ method: "github-app", installationId: "42" })];
    await show();
    expect(main().textContent).toContain("GitHub App");
    // the row has no app hint and no install link of its own
    expect(main().textContent).not.toContain("Install the app on this repository");
    expect(anchors(main()).filter((a) => a.attrs.class !== "repo-link" && a.textContent !== "Open")).toEqual([]);
    await showOne(repos[0].id);
    expect(main().textContent).toContain("Install the app on this repository, or change which repositories it may use. Then press Test connection.");
    expect(external()[0]!.attrs.href).toBe(APP_URL);
    expect(errLine(main())).toEqual([]);
  });

  it("says when the administrator removed the app", async () => {
    methodsAnswer = { methods: ["github-token", "https-token", "ssh-deploy-key"], githubApp: { available: false } };
    repos = [rec({ method: "github-app", installationId: "42" })];
    await show();
    expect(errLine(main())).toEqual([]);
    await showOne(repos[0].id);
    expect(errLine(main()).map((e) => e.textContent)).toEqual(["The administrator removed the GitHub App. Choose another authentication."]);
    expect(external()).toEqual([]);
  });

  it("tells that the app stays installed when the repository is removed", async () => {
    methodsAnswer = appOptions();
    repos = [rec({ method: "github-app", installationId: "42" })];
    await showOne(repos[0].id);
    press(button(main(), "Remove"));
    await flush();
    const asked = walk(root()).find((e) => e.tag === "p")!.textContent;
    expect(asked).toContain("The app stays installed on GitHub.");
    expect(asked).not.toContain("token");
  });
});

describe("the repository context", () => {
  let ctx: any;
  const gh = (github: string) => ({ github, owner: "u1", account: null });
  const memStore = { getItem: () => null, setItem: () => undefined };
  const start = async (lists: any[][], where = "#/repos") => {
    const context = await import("../ui/context.js" as string);
    const queue = [...lists];
    const a = { repos: vi.fn(() => Promise.resolve(queue.length > 1 ? queue.shift() : queue[0])) };
    const go = vi.fn();
    ctx = context.initContext("user", { id: "u1" }, { a, go, notify: vi.fn(), store: context.contextStore("u1", memStore), where: () => where });
    await ctx.ready;
    return { a, go };
  };
  const switcher = () => (document as any).getElementById("context").textContent as string;
  afterEach(() => ctx?.stop());

  it("a confirmed removal loads the list of the switcher once more", async () => {
    repos = [rec()];
    const { a } = await start([[gh("o/a")], []]);
    await showOne(repos[0].id);
    press(button(main(), "Remove"));
    await answerDialog("Remove");
    await flush();
    expect(a.repos).toHaveBeenCalledTimes(2);
    expect(switcher()).toContain("No repository yet.");
  });

  it("a removal that fails in the cleanup still loads it again, and the retry stays", async () => {
    repos = [rec()];
    const { a } = await start([[gh("o/a")], []]);
    await showOne(repos[0].id);
    answers.push({ status: 500, error: "an old key is still in the Keychain" });
    press(button(main(), "Remove"));
    await answerDialog("Remove");
    await flush();
    expect(a.repos).toHaveBeenCalledTimes(2);
    expect(switcher()).toContain("No repository yet.");
    expect(button(main(), "Try again")).toBeDefined();
  });

  it("a removal that fails before anything is removed does not", async () => {
    repos = [rec()];
    const { a } = await start([[gh("o/a")]]);
    await showOne(repos[0].id);
    answers.push({ status: 404, error: "no such repository" });
    press(button(main(), "Remove"));
    await answerDialog("Remove");
    await flush();
    expect(a.repos).toHaveBeenCalledTimes(1);
  });

  it("an added repository changes the switcher from one to many and rewrites #/repos without a redraw", async () => {
    const { a, go } = await start([[gh("o/a")], [gh("o/a"), gh("o/b")]]);
    await show();
    press(button(main(), "+ Add repository"));
    address("https://github.com/o/b");
    type("token", TOKEN);
    press(button(root(), "Add repository"));
    await finish();
    expect(a.repos).toHaveBeenCalledTimes(2);
    expect(go).toHaveBeenCalledWith("#/repos?repo=all", { replace: true, draw: false });
  });

  it("changing the authentication does not load the list again", async () => {
    repos = [rec({ url: "https://git.example.com/a/b", method: "https-token", username: "ann" })];
    const { a } = await start([[gh("o/a")]]);
    await showOne(repos[0].id);
    press(button(main(), "Change authentication"));
    type("username", "ann2");
    await replaceSignIn();
    await finish();
    expect(a.repos).toHaveBeenCalledTimes(1);
  });
});

describe("rows with health and the next step (#380)", () => {
  const cell = (tr: FakeElement, label: string) => walk(tr).find((e) => e.tag === "td" && e.attrs["data-label"] === label)!;
  const rows = () => walk(main()).filter((e) => e.tag === "tr" && e.attrs["data-repo"]);
  const texts = (el: FakeElement, tag = "button") => walk(el).filter((e) => e.tag === tag).map((b) => b.textContent);
  const searchBox = () => main().all("input").find((i: FakeElement) => i.attrs.type === "search");
  const memory = () => {
    const m = new Map<string, string>();
    return { m, store: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) } };
  };

  it("shows the short name with the address in the title, and the address without github", async () => {
    repos = [rec({ github: "o/a" }), rec({ url: "https://example.test/x/y" })];
    await show();
    const [a, b] = rows();
    expect(cell(a!, "Repository").textContent).toBe("o/a");
    expect(cell(a!, "Repository").attrs.title).toBe("https://github.com/o/a");
    expect(cell(b!, "Repository").textContent).toBe("https://example.test/x/y");
  });

  it("counts running and waiting runs, and shows a dash when the runs fail", async () => {
    repos = [rec({ github: "o/a" })];
    runsAnswer = [{ status: "running", vars: { github_repo: "o/a" } }, { status: "waiting", vars: { github_repo: "O/A" } }, { status: "succeeded", vars: { github_repo: "o/a" } }];
    await show();
    await flush();
    expect(cell(rows()[0]!, "Active runs").textContent).toBe("2");
    runsFail = true;
    await show();
    await flush();
    expect(cell(rows()[0]!, "Active runs").textContent).toBe("—");
    expect(errLine(main())).toEqual([]);
  });

  it("counts an active run that is older than 200 finished runs", async () => {
    repos = [rec({ github: "o/a" })];
    const done = Array.from({ length: 250 }, () => ({ status: "succeeded", vars: { github_repo: "o/a" } }));
    runsAnswer = [...done, { status: "waiting", vars: { github_repo: "o/a" } }];
    await show();
    await flush();
    expect(cell(rows()[0]!, "Active runs").textContent).toBe("1");
  });

  it("shows a dash when an answer reaches the cap of 200", async () => {
    repos = [rec({ github: "o/a" })];
    runsAnswer = Array.from({ length: 200 }, () => ({ status: "running", vars: { github_repo: "o/b" } }));
    await show();
    await flush();
    expect(cell(rows()[0]!, "Active runs").textContent).toBe("—");
  });

  it("puts the next action in the Next step cell, once", async () => {
    repos = [rec({ method: "none" }), rec({ connection: connection(false) }), rec({ connection: connection(true) })];
    await show();
    const [none, fail, ok] = rows();
    expect(byClass(cell(none!, "Next step"), "pill")[0]!.attrs.class).toBe("pill sem-danger fail");
    expect(byClass(cell(none!, "Next step"), "pill")[0]!.all("svg")).toHaveLength(1);
    expect(byClass(cell(ok!, "Next step"), "pill")[0]!.attrs.class).toMatch(/^pill sem-(success|warning) /);
    expect(texts(cell(none!, "Next step"))).toEqual(["Change authentication"]);
    expect(texts(cell(none!, "Actions"))).not.toContain("Change authentication");
    expect(texts(cell(fail!, "Next step"))).toEqual(["Test again"]);
    expect(cell(fail!, "Next step").textContent).toContain("The host did not accept the token.");
    expect(texts(cell(ok!, "Next step"))).toEqual([]);
    expect(cell(ok!, "Next step").textContent).toBe("Nothing to do");
    for (const tr of [none!, fail!, ok!]) {
      const all = texts(tr);
      expect(new Set(all).size).toBe(all.length);
    }
  });

  it("offers the install link for an app that is not installed, else the test button", async () => {
    const c = connection(false, { checks: [{ check: "github-api", ok: false, code: "app-not-installed", message: "The app is not installed." }] });
    repos = [rec({ method: "github-app", connection: c })];
    methodsAnswer = appOptions();
    await show();
    const next = cell(rows()[0]!, "Next step");
    expect(walk(next).find((e) => e.tag === "a")!.attrs.href).toBe(APP_URL);
    expect(texts(cell(rows()[0]!, "Actions"))).toEqual([]);
    methodsAnswer = appOptions({ githubApp: { available: true, installUrl: "https://evil.example/x" } });
    await show();
    expect(texts(cell(rows()[0]!, "Next step"))).toEqual(["Test again"]);
  });

  it("draws failed, untested and connected rows in that order with the count", async () => {
    repos = [rec({ github: "o/c", connection: connection(true) }), rec({ github: "o/u" }), rec({ github: "o/f", connection: connection(false) })];
    await show();
    expect(rows().map((r) => cell(r, "Repository").textContent)).toEqual(["o/f", "o/u", "o/c"]);
    expect(main().textContent).toContain("2 repositories need attention.");
  });

  it("shows the text filter from 8 repositories and narrows without a new load", async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => rec({ github: `o/r${i}`, url: `https://github.com/o/r${i}` }));
    repos = many(7);
    await show();
    expect(searchBox()).toBeUndefined();
    repos = many(8);
    await show();
    const input = searchBox()!;
    const before = gets;
    (input as any).value = "o/r3";
    input.fire("input", {});
    expect(rows().map((r) => cell(r, "Repository").textContent)).toEqual(["o/r3"]);
    expect(gets).toBe(before);
    (input as any).value = "nothing";
    input.fire("input", {});
    expect(rows()).toHaveLength(0);
    expect(main().textContent).toContain("No repository matches the filter.");
    expect(searchBox()).toBe(input);
  });

  it("draws 50 repositories in one table box", async () => {
    repos = Array.from({ length: 50 }, (_, i) => rec({ github: `o/r${i}`, url: `https://github.com/o/r${i}` }));
    await show();
    expect(rows()).toHaveLength(50);
    expect(byClass(main(), "table-box")).toHaveLength(1);
  });

  it("remembers Compact rows", async () => {
    const { m, store } = memory();
    repos = [rec()];
    await ui.renderRepos(main(), { admin: false, store });
    const box = () => main().all("input").find((i: FakeElement) => i.attrs["data-focus"] === "repos-compact")!;
    const tableClass = () => walk(main()).find((e) => e.tag === "table")!.attrs.class;
    expect(tableClass()).toBe("table cards");
    (box() as any).checked = true;
    box().fire("change", { currentTarget: box() });
    expect(tableClass()).toBe("table cards compact");
    expect(m.get("scf.repos.compact")).toBe("1");
    await ui.renderRepos(main(), { admin: false, store });
    expect(tableClass()).toBe("table cards compact");
    (box() as any).checked = false;
    box().fire("change", { currentTarget: box() });
    expect(m.get("scf.repos.compact")).toBe("0");
  });

  it("shows no button and no secret in read-only mode", async () => {
    const c = connection(false, { checks: [{ check: "github-api", ok: false, code: "app-not-installed", message: "No." }] });
    repos = [rec({ connection: connection(false), token: TOKEN }), rec({ method: "github-app", connection: c })];
    methodsAnswer = appOptions();
    await ui.renderRepos(main(), { admin: false, readOnly: true });
    expect(walk(main()).filter((e) => e.tag === "button").map((b) => b.textContent)).toEqual([]);
    expect(walk(main()).filter((e) => e.tag === "a" && e.attrs.href === APP_URL)).toEqual([]);
    expect(main().textContent).toContain("Last test failed");
    expect(main().textContent).not.toContain(TOKEN);
  });

  it("lets a long name wrap inside its cell", () => {
    const css = readFileSync(new URL("../ui/css/components.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.table td\.repo-name\s*\{[^}]*max-width[^}]*overflow-wrap:\s*anywhere/);
  });
});
