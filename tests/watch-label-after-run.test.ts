import { afterEach, describe, expect, it, vi } from "vitest";
import { WatcherSchema } from "../src/config.js";
import { Watcher } from "../src/queue/watcher.js";

// The label write after a run ends (#1577), as a unit: an in-process store fake, no gh process, no git repository.
const writes = vi.hoisted(() => ({ next: undefined as (() => Promise<void>) | undefined }));
vi.mock("../src/stories/store.js", () => ({
  storeFor: () => ({ setLabels: () => (writes.next ?? (async () => {}))() }),
}));

const LABELS = { working: "Factory_working", done: "Factory_done", needs_info: "Factory_needs_info", waiting: "Factory_waiting", failed: "Factory_ERROR" };

describe("labelAfterRun (#1577)", () => {
  afterEach(() => {
    writes.next = undefined;
  });

  const make = (lines: string[]) => {
    const cfg = WatcherSchema.parse({ id: "go", github_repo: "acme/app", label: "Factory_go", flow: "issue-deliver", status_labels: LABELS, remove_on_done: ["Factory_go"] });
    const w = new Watcher(cfg, { scheduler: {} as never, runsDir: "/tmp/none", repo: "/tmp/none", log: (l: string) => lines.push(l) });
    return w as unknown as { labelAfterRun(issue: number, label: string | undefined, remove: string[]): Promise<boolean> };
  };

  it("reports true and logs nothing when the write works", async () => {
    const lines: string[] = [];
    await expect(make(lines).labelAfterRun(6, LABELS.done, [LABELS.working])).resolves.toBe(true);
    expect(lines).toEqual([]);
  });

  it("logs the error with the label and reports false, so the activity line says not written", async () => {
    writes.next = async () => { throw new Error("boom"); };
    const lines: string[] = [];
    await expect(make(lines).labelAfterRun(6, LABELS.done, [LABELS.working])).resolves.toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[go\] ! #6 label → Factory_done: boom; the next check corrects it$/);
  });

  it("a rejection that is not an Error is logged as text and still reports false", async () => {
    writes.next = () => Promise.reject(null);
    const lines: string[] = [];
    await expect(make(lines).labelAfterRun(6, undefined, [LABELS.working])).resolves.toBe(false);
    expect(lines[0]).toContain("! #6 label → none: null; the next check corrects it");
  });
});
