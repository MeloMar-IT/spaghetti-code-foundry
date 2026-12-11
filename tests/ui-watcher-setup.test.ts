import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { proposalContext } from "../src/setup-agent/propose.js";
import { validateWatcherSettings } from "../src/repos/watcher-settings.js";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

// The UI modules are plain JavaScript, loaded at run time (as in the other ui-* tests). These interfaces describe what the
// tests use of them; the loaded values are only assigned, never cast.
type Answers = Record<string, string | undefined>;
type Vars = Record<string, string | undefined>;
interface Choice { id: string; label: string; settings: { max_per_tick?: number; one_at_a_time?: boolean; vars?: Vars } }
interface Question { id: string; label: string; help: string; choices: Choice[] }
interface Preset { id: string; label: string; help: string; answers: Record<string, string> }
interface Settings { max_per_tick: number; one_at_a_time: boolean; vars: Vars }
interface SetupModule {
  SETUP_QUESTIONS: Question[];
  SETUP_PRESETS: Preset[];
  setupSettings(answers?: Answers): Settings;
  presetOf(answers?: Answers): string | null;
}
interface FormModule { repoWatcherDialog(options: object): Promise<unknown> }
interface VarFieldsModule { mergeVars(base: Vars, values?: Vars): Vars }
/** The fake document that installFakeDom puts on the global object (its type is not in the TypeScript DOM lib used here). */
interface FakeDocument { getElementById(id: string): FakeElement; listeners: Record<string, unknown[]> }

function isFakeDocument(x: unknown): x is FakeDocument {
  return typeof x === "object" && x !== null && "getElementById" in x && "listeners" in x;
}

let restore: () => void;
let doc: FakeDocument;
let setup: SetupModule;
let form: FormModule;
let vf: VarFieldsModule;
beforeAll(async () => {
  restore = installFakeDom();
  const d: unknown = (globalThis as { document?: unknown }).document;
  if (!isFakeDocument(d)) throw new Error("the fake DOM is not installed");
  doc = d;
  setup = await import("../ui/watcher-setup.js" as string);
  form = await import("../ui/watcher-form.js" as string);
  vf = await import("../ui/var-fields.js" as string);
});
afterAll(() => restore());

const walk = (el: FakeElement): FakeElement[] => el.children.flatMap((c) => (c instanceof FakeElement ? [c, ...walk(c)] : []));
/** The value, or a failing test that names what is missing. */
function must<T>(x: T | undefined, what: string): T {
  if (x === undefined) throw new Error(`not on the screen: ${what}`);
  return x;
}
/** Every answer of every question, one combination each (the product of the choices). */
function combinations(questions: Question[]): Answers[] {
  return questions.reduce<Answers[]>((acc, q) => acc.flatMap((a) => q.choices.map((c) => ({ ...a, [q.id]: c.id }))), [{}]);
}
/** The body of a request as sent: JSON is unknown until it is checked to be an object. */
function record(x: unknown): Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x) ? { ...x } : {};
}

describe("setup data", () => {
  it("has 3 questions with distinct choices that name the same variables", () => {
    expect(setup.SETUP_QUESTIONS).toHaveLength(3);
    for (const q of setup.SETUP_QUESTIONS) {
      expect(q.choices.length).toBeGreaterThanOrEqual(2);
      expect(new Set(q.choices.map((c) => c.id)).size).toBe(q.choices.length);
      const keys = q.choices.map((c) => Object.keys(c.settings.vars ?? {}).sort((a, b) => a.localeCompare(b)).join(","));
      expect(new Set(keys).size).toBe(1);
    }
  });
  it("every preset names a valid choice of every question", () => {
    expect(setup.SETUP_PRESETS.map((p) => p.id)).toEqual(["careful", "normal", "fast"]);
    for (const p of setup.SETUP_PRESETS) for (const q of setup.SETUP_QUESTIONS) expect(q.choices.map((c) => c.id)).toContain(p.answers[q.id]);
  });
  it("Normal is today's defaults", () => {
    const s = setup.setupSettings(must(setup.SETUP_PRESETS[1], "Normal").answers);
    expect([s.max_per_tick, s.one_at_a_time]).toEqual([1, false]);
    expect(Object.values(s.vars).every((v) => v === undefined)).toBe(true);
    expect(setup.setupSettings({ risk: "x" })).toEqual(s);
    expect(setup.setupSettings(undefined)).toEqual(s);
  });
  it("Careful and Fast set what they promise", () => {
    const c = setup.setupSettings(must(setup.SETUP_PRESETS[0], "Careful").answers);
    expect(c).toMatchObject({ max_per_tick: 1, one_at_a_time: true, vars: { risk_threshold: "40", revise_above_risk: "40", auto_split_max_risk: "25", review_twice_above_risk: "60", quick_test_cmd: "off", agent_quick_tests: "no" } });
    const f = setup.setupSettings(must(setup.SETUP_PRESETS[2], "Fast").answers);
    expect(f).toMatchObject({ max_per_tick: 3, one_at_a_time: false, vars: { risk_threshold: "90" } });
  });
  it("presetOf finds a preset or null", () => {
    for (const p of setup.SETUP_PRESETS) expect(setup.presetOf(p.answers)).toBe(p.id);
    expect(setup.presetOf({ risk: "careful", tests: "quick", changes: "many" })).toBeNull();
  });
});

describe("every answer is a valid configuration", () => {
  it("passes the server validator with the real issue-gitflow flow", async () => {
    const ctx = await proposalContext(process.cwd());
    expect(ctx.rules.read).toBeDefined();
    const info = ctx.describe({ flow: "issue-gitflow", source: "issues" }) ?? {};
    const all = [...setup.SETUP_PRESETS.map((p) => p.answers), ...combinations(setup.SETUP_QUESTIONS)];
    expect(all).toHaveLength(3 + 18);
    for (const answers of all) {
      const s = setup.setupSettings(answers);
      const vars = vf.mergeVars({}, s.vars);
      for (const k of Object.keys(vars)) expect(Object.hasOwn(info, k), k).toBe(true);
      const body = { id: "w", source: "issues", flow: "issue-gitflow", label: "claude-factory", every: "5m", enabled: true, max_per_tick: s.max_per_tick, one_at_a_time: s.one_at_a_time, vars };
      const r = validateWatcherSettings(body, "repo", ctx);
      expect(r.ok, JSON.stringify([answers, r])).toBe(true);
    }
  });
});

describe("the dialog", () => {
  const root = (): FakeElement => doc.getElementById("modal-root");
  const button = (text: string) => walk(root()).find((e) => e.tag === "button" && e.textContent.startsWith(text));
  const field = (name: string) => walk(root()).find((e) => e.attrs.name === name);
  const labelled = (text: string) => must(walk(root()).find((e) => e.tag === "label" && e.textContent.startsWith(text)), `label ${text}`);
  const inputOf = (text: string) => must(walk(labelled(text)).find((e) => e.tag === "input" || e.tag === "textarea"), `field ${text}`);
  const advanced = () => must(walk(root()).find((e) => e.tag === "details" && walk(e).some((c) => c.tag === "summary" && c.textContent === "Advanced settings")), "Advanced settings");
  /** Whether a details element is open (the fake DOM keeps the `open` property as set). */
  const isOpen = (el: FakeElement): boolean => Reflect.get(el, "open") === true;
  let sent: Record<string, unknown>[];
  let previews: unknown[];
  let preview: { ok: boolean; action: string; after: object; diff: unknown[]; changed: string[]; problems: { path: string; message: string }[]; shown: string };
  let flowReply: unknown;
  const repos = [{ id: "r1", url: "https://github.com/o/a", method: "github-token", settings: {}, account: { name: "Ann", email: "ann@example.com" } }];
  const open = (existing: object | null = null) => form.repoWatcherDialog({ repos, flows: [{ name: "issue-gitflow" }], existing });
  const reply = (body: unknown) => ({ ok: true, status: 200, statusText: "x", json: async () => body });

  beforeEach(() => {
    sent = [];
    previews = [];
    flowReply = {};
    preview = { ok: true, action: "add", after: {}, diff: [], changed: [], problems: [], shown: "a".repeat(64) };
    vi.stubGlobal("location", { hash: "" });
    root().replaceChildren();
    doc.listeners.keydown = [];
    vi.stubGlobal("fetch", async (url: string, init: { method: string; body?: string }) => {
      if (init.method === "GET") return reply(/^\/api\/flows\//.test(url) ? flowReply : []);
      if (url.endsWith("/preview")) {
        previews.push(record(JSON.parse(String(init.body))));
        return reply(preview);
      }
      sent.push(record(JSON.parse(String(init.body))));
      return reply({});
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Adds a watcher with the fields as they are: Save, wait for the preview, then Confirm and save. Returns the body sent. */
  const saveNew = async (done: Promise<unknown>): Promise<Record<string, unknown>> => {
    must(inputOf("Id"), "Id").value = "w1";
    must(button("Save watcher"), "Save watcher").click();
    await vi.waitFor(() => expect(button("Confirm and save")).toBeDefined());
    must(button("Confirm and save"), "Confirm and save").click();
    await done;
    return must(sent[0], "the saved body");
  };

  it("shows Quick setup with Normal pressed and Advanced closed", () => {
    void open();
    expect(["Careful", "Normal", "Fast"].map((n) => button(n)?.attrs["aria-pressed"])).toEqual(["false", "true", "false"]);
    for (const q of setup.SETUP_QUESTIONS) {
      const sel = must(field(`setup_${q.id}`), `select ${q.id}`);
      expect(sel.tag).toBe("select");
      expect(sel.parent?.tag).toBe("label");
    }
    expect(isOpen(advanced())).toBe(false);
  });

  it("Careful sets the answers, the fields and the body", async () => {
    const done = open();
    must(button("Careful"), "Careful").click();
    expect(inputOf("Max new runs per check").value).toBe("1");
    expect(must(field("one_at_a_time"), "One run at a time").checked).toBe(true);
    expect(button("Careful")?.attrs["aria-pressed"]).toBe("true");
    const body = await saveNew(done);
    expect(body).toMatchObject({ max_per_tick: 1, one_at_a_time: true, vars: { risk_threshold: "40", revise_above_risk: "40", auto_split_max_risk: "25", review_twice_above_risk: "60", quick_test_cmd: "off", agent_quick_tests: "no" } });
  });

  it("Fast then Normal sends the body of an untouched new watcher", async () => {
    const plain = await saveNew(open());
    root().replaceChildren();
    sent = [];
    const done = open();
    must(button("Fast"), "Fast").click();
    must(button("Normal"), "Normal").click();
    const body = await saveNew(done);
    expect(body).toEqual(plain);
    expect(body).toMatchObject({ max_per_tick: 1, one_at_a_time: false, vars: {} });
  });

  it("a mix of answers leaves no preset pressed and keeps the other answers", async () => {
    const done = open();
    must(button("Careful"), "Careful").click();
    const sel = must(field("setup_changes"), "changes");
    sel.value = "many";
    sel.fire("change");
    expect(["Careful", "Normal", "Fast"].map((n) => button(n)?.attrs["aria-pressed"])).toEqual(["false", "false", "false"]);
    const body = await saveNew(done);
    expect(body).toMatchObject({ max_per_tick: 3, one_at_a_time: false, vars: { risk_threshold: "40", quick_test_cmd: "off" } });
  });

  it("a later edit in Advanced wins", async () => {
    const done = open();
    must(button("Careful"), "Careful").click();
    inputOf("Max new runs per check").value = "2";
    const body = await saveNew(done);
    expect(body).toMatchObject({ max_per_tick: 2 });
  });

  it("variables the flow describes land in their fields once the flow is loaded", async () => {
    flowReply = { vars: {}, var_info: { risk_threshold: { kind: "number", help: "x" } } };
    const done = open();
    // Careful is pressed while the flow is still loading: its risk values wait in the form until the flow's descriptions arrive.
    must(button("Careful"), "Careful").click();
    await vi.waitFor(() => expect(walk(root()).some((e) => e.tag === "input" && e.attrs.type === "number" && e.value === "40")).toBe(true));
    expect(inputOf("Variables for each run").value).not.toContain("risk_threshold");
    const body = await saveNew(done);
    expect(body).toMatchObject({ vars: { risk_threshold: "40" } });
  });

  it("an edit has no Quick setup and Advanced is open", () => {
    const w = { id: "w", repoId: "r1", source: "issues", enabled: true, github_repo: "o/a", flow: "issue-gitflow", label: "go", every: "5m", max_per_tick: 1 };
    void open(w);
    expect(button("Careful")).toBeUndefined();
    expect(isOpen(advanced())).toBe(true);
  });

  it("a schedule source or another flow hides Quick setup and opens Advanced", () => {
    void open();
    const quick = must(walk(root()).find((e) => e.textContent === "Quick setup"), "Quick setup").parent;
    const source = must(field("source"), "source");
    source.value = "schedule";
    source.fire("change");
    expect(quick?.hidden).toBe(true);
    expect(isOpen(advanced())).toBe(true);
    source.value = "issues";
    source.fire("change");
    expect(quick?.hidden).toBe(false);
    const flow = inputOf("Flow");
    flow.value = "my-own-flow";
    flow.fire("change");
    expect(quick?.hidden).toBe(true);
  });

  it("a problem on a field in Advanced opens it and marks the field", async () => {
    preview = { ok: false, action: "add", after: {}, diff: [], changed: [], problems: [{ path: "every", message: "every: not an interval" }], shown: "" };
    void open();
    must(inputOf("Id"), "Id").value = "w1";
    must(button("Save watcher"), "Save watcher").click();
    await vi.waitFor(() => expect(inputOf("Check every").attrs["aria-invalid"]).toBe("true"));
    expect(previews).toHaveLength(1);
    expect(isOpen(advanced())).toBe(true);
  });
});
