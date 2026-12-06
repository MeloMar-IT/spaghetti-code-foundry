import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { markBadCommand, updateCommand, UPDATE_USAGE }from "../src/self-update-cli.js";
import { loadUpdateState, saveUpdateState, updateState, type UpdateState } from "../src/self-update-state.js";

const A = "abc1234" + "0".repeat(33);
const B = "b".repeat(40);
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function record(state?: UpdateState) {
  const dir = mkdtempSync(join(tmpdir(), "scf-su-cli-"));
  dirs.push(dir);
  const file = join(dir, "self-update.json");
  if (state) saveUpdateState(state, file);
  const out: string[] = [];
  return {
    file, out,
    run: (...args: string[]) => updateCommand(args, { file, lockWaitMs: 100 }, (l) => out.push(l)),
    text: () => readFileSync(file, "utf8"),
    state: () => loadUpdateState(file).state,
  };
}
const failed = (over: Partial<NonNullable<UpdateState["failed"]>> = {}): NonNullable<UpdateState["failed"]> => ({ commit: A, stage: "start", back: B, backOk: true, at: "2026-01-01T00:00:00Z", ...over });

describe("scf update mark-bad", () => {
  const run = async (args: string[], over: { repo?: string; unknown?: boolean; down?: boolean } = { repo: "acme/foundry" }) => {
    const sent: unknown[] = [];
    const out: string[] = [];
    const code = await markBadCommand(args, {
      repo: () => over.repo,
      gh: {
        resolveCommit: async () => { if (over.unknown) throw new Error("HTTP 422"); return A; },
        dispatch: async (...a) => { if (over.down) throw new Error("down"); sent.push(a); },
      },
    }, (l) => out.push(l));
    return { code, sent, text: out.join("\n") };
  };

  it("starts the workflow with the full commit", async () => {
    expect(await run(["ABC1234"])).toMatchObject({ code: 0, sent: [["acme/foundry", A, "bad"]] });
  });

  it("exits 1 and marks nothing on a bad argument, no repository, an unknown commit or a failed start", async () => {
    const cases = [
      await run([]), await run(["main"]), await run(["abc123"]), await run([A, "more"]), await run([A], {}),
      await run([A], { repo: "acme/foundry", unknown: true }), await run([A], { repo: "acme/foundry", down: true }),
    ];
    for (const r of cases) {
      expect(r).toMatchObject({ code: 1, sent: [] });
      expect(r.text).toContain("nothing was marked");
    }
  });
});

describe("scf update retry", () => {
  it("clears the failed mark, with and without the commit", () => {
    for (const args of [["retry"], ["retry", "abc1234"], ["retry", A.toUpperCase()]]) {
      const r = record({ failed: failed({ startTries: 2 }), tested: { commit: A, at: "x" }, retry: { commit: A, tries: 1, at: "x" } });
      expect(r.run(...args), args.join(" ")).toBe(0);
      expect(r.state()).toEqual({ needsSupervisor: A });
      expect(r.out[0]).toMatch(/^The update to abc1234 is tried again: .*do that once; until then the update waits\.$/);
    }
  });

  it("keeps the schedule of an automatic retry (#1015)", () => {
    const later = { commit: A, since: "2026-01-01T00:00:00.000Z", rounds: 1, nextAt: "2026-01-01T03:00:00.000Z" };
    const r = record({ failed: failed({ stage: "test", load: true }), later });
    expect(r.run("retry")).toBe(0);
    expect(r.state()).toEqual({ later });
  });

  it("asks for a new supervisor only after a failed start or apply", () => {
    for (const stage of ["install", "build", "test", "apply", "start"] as const) {
      const r = record({ failed: failed({ stage }), tested: { commit: B, at: "x" } });
      expect(r.run("retry")).toBe(0);
      expect(r.state(), stage).toEqual({ tested: { commit: B, at: "x" }, ...(stage === "start" || stage === "apply" ? { needsSupervisor: A } : {}) });
      expect(r.out[0]!.includes("stop and start"), stage).toBe(stage === "start" || stage === "apply");
    }
  });

  it("refuses and changes nothing", () => {
    const cases: [string, UpdateState, string[], RegExp][] = [
      ["another commit", { failed: failed() }, ["retry", "0000000"], /The failed update is abc1234/],
      ["too short", { failed: failed() }, ["retry", "abc123"], /The failed update is abc1234/],
      ["the go-back failed", { failed: failed({ backOk: false }) }, ["retry"], /could not go back/],
      ["an install is pending", { failed: failed(), pending: { from: B, to: A, phase: "installed", stamp: 1 } }, ["retry"], /An install is not finished/],
    ];
    for (const [name, state, args, say] of cases) {
      const r = record(state);
      const before = r.text();
      expect(r.run(...args), name).toBe(1);
      expect(r.out[0], name).toMatch(say);
      expect(r.text(), name).toBe(before);
    }
  });

  it("does not overwrite a broken record", () => {
    const r = record();
    writeFileSync(r.file, "{ not json");
    expect(r.run("retry")).toBe(1);
    expect(r.out[0]).toContain("could not be read");
    expect(r.text()).toBe("{ not json");
  });

  it("has nothing to do without a failed update", () => {
    const r = record({});
    const before = r.text();
    expect(r.run("retry")).toBe(0);
    expect(r.out).toEqual(["No update has failed; there is nothing to try again."]);
    expect(r.text()).toBe(before);
  });

  it("throws the usage line for other arguments", () => {
    const r = record({});
    for (const args of [[], ["now"], ["retry", A, "more"]]) expect(() => r.run(...args)).toThrow(UPDATE_USAGE);
  });

  it("writes nothing while another process holds the lock", () => {
    const r = record({ failed: failed() });
    const before = r.text();
    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      mkdirSync(`${r.file}.lock`);
      writeFileSync(join(`${r.file}.lock`, "pid"), String(holder.pid));
      expect(r.run("retry")).toBe(1);
      expect(r.out[0]).toContain("nothing was changed");
      expect(r.text()).toBe(before);
      expect(() => updateState(() => {}, r.file, 0)).toThrow(/locked/);
    } finally {
      holder.kill("SIGKILL");
    }
  });

  it("breaks the lock of a dead process", () => {
    const r = record({ failed: failed() });
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    mkdirSync(`${r.file}.lock`);
    writeFileSync(join(`${r.file}.lock`, "pid"), String(dead));
    expect(r.run("retry")).toBe(0);
    expect(existsSync(`${r.file}.lock`)).toBe(false);
  });

  it("judges what another writer stored last, and keeps its change", () => {
    const r = record({ failed: failed() });
    updateState((s) => { s.pending = { from: B, to: A, phase: "apply" }; }, r.file);
    expect(r.run("retry")).toBe(1);
    expect(r.state().pending).toBeDefined();
    updateState((s) => { s.pending = undefined; s.failed = failed({ backOk: false }); }, r.file);
    expect(r.run("retry")).toBe(1);
    expect(r.state().failed?.backOk).toBe(false);

    // both changes stay
    updateState((s) => { s.failed = failed(); s.updated = { from: B, to: A, at: "x" }; }, r.file);
    expect(r.run("retry")).toBe(0);
    expect(r.state()).toMatchObject({ updated: { to: A }, needsSupervisor: A });
  });
});
