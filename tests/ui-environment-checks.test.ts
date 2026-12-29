// The check of the running app on the run page and the epic page (#1934): ui/environment-checks.js.
// Unit tests with the fake DOM; every value must come out as text, and only github.com addresses as links.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

interface Line { tone: string; text: string }
interface Item { text: string; href?: string }
/** The module's shape. It is a plain JavaScript module, loaded through the same untyped import as the other UI tests. */
interface CheckModule {
  PREVIEW_WHERE: string;
  checkLine(check: unknown, where: unknown): Line | null;
  checkTail(check: unknown, where: unknown): string;
  proofItems(check: unknown): Item[];
  proofNode(check: unknown, where: string): FakeElement | null;
}

let restore: () => void;
let m: CheckModule;
beforeAll(async () => {
  restore = installFakeDom();
  m = await import("../ui/environment-checks.js" as string);
});
afterAll(() => restore());

/** The element, or a failure that names the case when there is none. */
function must(el: FakeElement | null): FakeElement {
  if (el === null) throw new Error("expected a Proof block");
  return el;
}

const GH = "https://github.com/acme/app/actions/runs/1";
const base = { state: "failed", checkedAt: "2030-01-01T00:00:00.000Z", paths: [], skipped: 0 };

describe("checkLine", () => {
  it("words every state", () => {
    expect(m.checkLine({ ...base, state: "passed" }, "staging")).toEqual({ tone: "ok", text: "Checks passed on staging" });
    expect(m.checkLine({ ...base, failing: "/health" }, "staging")).toEqual({ tone: "fail", text: "Checks failed on staging: /health" });
    expect(m.checkLine({ ...base, state: "running" }, "staging")).toEqual({ tone: "sem-neutral", text: "Checks running on staging" });
    expect(m.checkLine({ ...base, state: "starting" }, m.PREVIEW_WHERE)).toEqual({ tone: "sem-neutral", text: "Checks running on the preview" });
    expect(m.checkLine({ ...base, state: "unknown", reason: "no answer" }, "qa")).toEqual({ tone: "muted", text: "Checks unknown on qa: no answer" });
    expect(m.checkLine({ ...base, state: "unknown" }, "qa")).toEqual({ tone: "muted", text: "Checks unknown on qa" });
  });
  it("leaves out a missing or badly shaped value, and gives null for a bad check", () => {
    expect(m.checkLine(base, "staging")?.text).toBe("Checks failed on staging");
    expect(m.checkLine({ ...base, failing: 7 }, "staging")?.text).toBe("Checks failed on staging");
    expect(m.checkLine(null, "staging")).toBeNull();
    expect(m.checkLine({ state: "odd" }, "staging")).toBeNull();
    expect(m.checkLine(base, undefined)).toBeNull();
  });
});

describe("checkTail", () => {
  it("names a failed check only", () => {
    expect(m.checkTail({ ...base, failing: "/health" }, "staging")).toBe("checks failed on staging (/health)");
    expect(m.checkTail(base, "staging")).toBe("checks failed on staging");
    expect(m.checkTail({ ...base, state: "passed" }, "staging")).toBe("");
    expect(m.checkTail(undefined, "staging")).toBe("");
  });
});

describe("proofItems", () => {
  it("lists each address with its status and time, a timeout, no answer and the skipped ones", () => {
    const items = m.proofItems({
      ...base,
      skipped: 2,
      paths: [
        { path: "/", url: "https://app.example.invalid/", status: 200, ms: 5 },
        { path: "/a", url: "https://app.example.invalid/a", error: "timeout", ms: 9000 },
        { path: "/b", url: "https://app.example.invalid/b", error: "failed", ms: 1 },
      ],
    });
    expect(items.map((i) => i.text)).toEqual([
      "https://app.example.invalid/ — 200 · 5 ms",
      "https://app.example.invalid/a — timed out · 9000 ms",
      "https://app.example.invalid/b — no answer · 1 ms",
      "2 more paths not checked",
    ]);
    expect(items.some((i) => i.href !== undefined)).toBe(false);
  });
  it("words the workflow and its artifacts, and links only github.com addresses", () => {
    const items = m.proofItems({
      ...base,
      workflow: {
        file: "smoke.yml", state: "failed", reason: "exit 1", url: GH, artifactsLeft: 3, artifactsError: "could not list more",
        artifacts: [{ id: 1, name: "report", bytes: 10, url: `${GH}/artifacts/1` }, { id: 2, name: "evil", bytes: 1, url: "https://evil.example.invalid/x" }, { id: 3, name: "js", bytes: 1, url: "javascript:alert(1)" }],
      },
    });
    expect(items.map((i) => i.text)).toEqual([
      "Smoke workflow smoke.yml: failed — exit 1", "Artifact report (10 bytes)", "Artifact evil (1 bytes)", "Artifact js (1 bytes)", "3 more artifacts on GitHub", "could not list more",
    ]);
    expect(items.map((i) => i.href)).toEqual([GH, `${GH}/artifacts/1`, undefined, undefined, undefined, undefined]);
  });
  it("does not link a workflow address that is not on github.com, and caps the artifacts", () => {
    const artifacts = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: `a${i}`, bytes: 1, url: GH }));
    const items = m.proofItems({ ...base, workflow: { file: "s.yml", state: "running", url: "https://evil.example.invalid/", artifacts } });
    expect(items[0]?.href).toBeUndefined();
    expect(items).toHaveLength(21);
  });
  it("skips values of the wrong shape", () => {
    expect(m.proofItems(null)).toEqual([]);
    expect(m.proofItems({ paths: [null, { url: 5 }, "x"], skipped: "2", workflow: { file: 3, state: "weird" } })).toEqual([]);
  });
});

describe("proofNode", () => {
  it("is null without anything to list", () => {
    expect(m.proofNode(base, "staging")).toBeNull();
  });
  it("puts every value in as text, with a link only for a github.com address", () => {
    const node = must(m.proofNode({
      ...base,
      paths: [{ path: "/", url: "https://app.example.invalid/<img src=x>", status: 500, ms: 3 }],
      workflow: { file: "smoke.yml", state: "succeeded", url: GH, artifacts: [{ id: 1, name: "<b>bold</b>", bytes: 1, url: "https://evil.example.invalid/" }] },
    }, "staging"));
    expect(node.textContent).toContain("Proof on staging");
    expect(node.textContent).toContain("https://app.example.invalid/<img src=x> — 500 · 3 ms");
    expect(node.textContent).toContain("Artifact <b>bold</b> (1 bytes)");
    expect(node.all("img")).toHaveLength(0);
    expect(node.all("b").map((b) => b.textContent)).toEqual(["Proof on staging"]);
    const links = node.all("a");
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe(GH);
    expect(links[0]?.getAttribute("rel")).toBe("noopener noreferrer");
  });
});
