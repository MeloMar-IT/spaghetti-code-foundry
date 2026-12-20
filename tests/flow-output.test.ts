import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitOutputs as commitWithLock, endPack,hookOwner, leftoverTemps, MARKER, NO_ANSWER, PACK_LOCK, packOwner, packProblem, realIo, startPack, tempPathOf, unfinished, type FlowOutput, type OutputIo } from "../scripts/flow-output.mjs";
import { commitOutputs as oldCommit } from "./fixtures/flow-output-before-1613.mjs";
import { IncompleteGenerationError, INCOMPLETE_MARKER,listFlows, loadFlow, readFlowText } from "../src/flow/load.js";

const PID = 4242;
const noWait = () => {};
const text = (name: string, extra = "") => `name: ${name}\nsteps:\n  - {id: a, type: shell, run: 'true'}\n${extra}`;

let tmp: string;
let dirs: string[];
let outputs: FlowOutput[];
const out = (dir: string, name: string): FlowOutput => ({ name, path: join(dir, `${name}.yaml`), label: `${name}.yaml`, text: text(name) });
const read = (o: FlowOutput) => readFileSync(o.path, "utf8");
const names = () => dirs.flatMap((d) => readdirSync(d)).sort();
const fill = () => outputs.forEach((o) => writeFileSync(o.path, text(o.name, "# old\n")));
const oldFlows = () => outputs.filter((o) => read(o).endsWith("# old\n")).map((o) => o.name);
/** The pack lock of the temp folder: no test looks at the one of this checkout. */
const lockPath = () => join(tmp, PACK_LOCK);
const commitOutputs = (o: readonly FlowOutput[], io?: OutputIo, pid?: number) => commitWithLock(o, io, pid, lockPath());
/** A real file system whose nth call of one operation fails. */
const failing = (op: "writeFile" | "rename", nth: number, code: string): OutputIo => {
  let calls = 0;
  const fail = () => {
    if (++calls === nth) throw Object.assign(new Error("simulated"), { code });
  };
  return op === "rename"
    ? { ...realIo, rename: (from, to) => { fail(); realIo.rename(from, to); } }
    : { ...realIo, writeFile: (path, t) => { fail(); realIo.writeFile(path, t); } };
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "flow-output-"));
  dirs = [join(tmp, "flows"), join(tmp, "retired")];
  for (const d of dirs) mkdirSync(d);
  outputs = [out(dirs[0]!, "a"), out(dirs[0]!, "b"), out(dirs[1]!, "c")];
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("commitOutputs", () => {
  it("replaces every flow and leaves nothing else behind", () => {
    fill();
    const r = commitOutputs(outputs);
    expect(r).toEqual({ written: ["a.yaml", "b.yaml", "c.yaml"], removed: [], resumed: false });
    expect(outputs.map(read)).toEqual(outputs.map((o) => o.text));
    expect(names()).toEqual(["a.yaml", "b.yaml", "c.yaml"]);
  });

  it.each([
    ["is not valid YAML", { text: "steps: [\n" }],
    ['name is "x", not "b"', { text: text("x") }],
    ["has no steps", { text: "name: b\nsteps: []\n" }],
    ["does not end with a new line", { text: text("b").trimEnd() }],
  ])("changes nothing when an output %s", (problem, change) => {
    fill();
    expect(() => commitOutputs([outputs[0]!, { ...outputs[1]!, ...change }, outputs[2]!])).toThrow(`${problem}; no flow was changed`);
    expect(oldFlows()).toEqual(["a", "b", "c"]);
    expect(names()).toEqual(["a.yaml", "b.yaml", "c.yaml"]);
  });

  it("changes nothing when a path is written twice", () => {
    fill();
    expect(() => commitOutputs([...outputs, outputs[0]!])).toThrow("is written twice; no flow was changed");
    expect(oldFlows()).toEqual(["a", "b", "c"]);
  });

  it("changes nothing when the disk is full", () => {
    fill();
    // Two locks come first, so the fourth write is the second staged flow.
    expect(() => commitOutputs(outputs, failing("writeFile", 4, "ENOSPC"))).toThrow(/could not write b\.yaml \(ENOSPC\); no flow was changed/);
    expect(oldFlows()).toEqual(["a", "b", "c"]);
    expect(names()).toEqual(["a.yaml", "b.yaml", "c.yaml"]);
  });

  it("keeps the marker and the staged files when a rename fails", () => {
    fill();
    expect(() => commitOutputs(outputs, failing("rename", 2, "EIO"), PID)).toThrow("1 of 3 flows were replaced");
    expect(oldFlows()).toEqual(["b", "c"]);
    expect(leftoverTemps(dirs)).toEqual([tempPathOf(outputs[1]!.path, PID), tempPathOf(outputs[2]!.path, PID)]);
    expect(unfinished(dirs)).toEqual(expect.arrayContaining(dirs.map((d) => join(d, MARKER))));
  });

  it("keeps the marker when the next run fails too, after it removed the staged files", () => {
    fill();
    expect(() => commitOutputs(outputs, failing("rename", 2, "EIO"), PID)).toThrow("1 of 3");
    expect(() => commitOutputs(outputs, failing("writeFile", 3, "ENOSPC"))).toThrow("no flow was changed");
    expect(unfinished(dirs)).toEqual(dirs.map((d) => join(d, MARKER)));
  });

  it("finishes an earlier run and removes what it left", () => {
    const left = [join(dirs[0]!, ".a.yaml.tmp-999"), join(dirs[1]!, ".b.yml.tmp-1")];
    for (const f of [...left, join(dirs[0]!, MARKER)]) writeFileSync(f, "");
    const r = commitOutputs(outputs);
    expect(r.removed).toEqual(left);
    expect(r.resumed).toBe(true);
    expect(names()).toEqual(["a.yaml", "b.yaml", "c.yaml"]);
  });

  it("stops while another run writes, and leaves that run's files", () => {
    let second = "";
    const first: OutputIo = {
      ...realIo,
      rename: (from, to) => {
        if (!second) {
          try {
            commitOutputs(outputs, { ...realIo, alive: () => true }, PID + 1);
          } catch (e) {
            second = String(e);
          }
        }
        realIo.rename(from, to);
      },
    };
    expect(commitOutputs(outputs, first, PID).written).toHaveLength(3);
    expect(second).toContain(`another run is writing the flows (process ${PID}); no flow was changed`);
    expect(names()).toEqual(["a.yaml", "b.yaml", "c.yaml"]);
  });

  it("removes the lock of a run that is gone", () => {
    writeFileSync(join(dirs[0]!, ".generation-lock-7"), "");
    commitOutputs(outputs, { ...realIo, alive: () => false }, PID);
    expect(names()).toEqual(["a.yaml", "b.yaml", "c.yaml"]);
  });
});

describe("leftoverTemps", () => {
  it("takes temp files only, also from a missing folder", () => {
    for (const n of ["a.yaml", ".hidden", "a.yaml.tmp-1", ".a.yaml.tmp-x", MARKER]) writeFileSync(join(dirs[0]!, n), "");
    expect(leftoverTemps([dirs[0]!, join(tmp, "none")])).toEqual([]);
  });
});

describe("an unfinished generation", () => {
  it("is refused when flows are loaded or listed", () => {
    expect(INCOMPLETE_MARKER).toBe(MARKER);
    const repo = join(tmp, "repo");
    const own = join(repo, ".claude-factory", "flows");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "half.yaml"), text("half"));
    expect(loadFlow("half", repo).flow.name).toBe("half");
    writeFileSync(join(own, MARKER), "");
    expect(() => loadFlow("half", repo)).toThrow("were not all generated");
    expect(() => readFlowText(join(own, "half.yaml"))).toThrow(IncompleteGenerationError);
    expect(listFlows(repo).find((f) => f.name === "half")?.error).toContain("were not all generated");
  });

  it("starts a generation during a read and refuses the read", () => {
    const repo = join(tmp, "repo");
    const own = join(repo, ".claude-factory", "flows");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "race.yaml"), text("race"));
    const path = join(own, "race.yaml");
    // The generator starts while the file is read: its marker is there when the check after the read runs.
    const startsDuring = () => readFlowText(path, (p) => {
      writeFileSync(join(own, MARKER), "");
      return readFileSync(p, "utf8");
    });
    expect(() => startsDuring()).toThrow("were not all generated");
    rmSync(join(own, MARKER));
    expect(readFlowText(path)).toBe(text("race"));
  });

  it("makes each folder durable in order: staged files, marker, renames, then the marker's removal", () => {
    const events: string[] = [];
    const recording: OutputIo = {
      ...realIo,
      writeFile: (p, t) => {
        events.push(`write ${p.endsWith(MARKER) ? "marker" : "temp"}`);
        realIo.writeFile(p, t);
      },
      syncDir: (d) => {
        events.push(`sync ${d.endsWith("flows") ? "flows" : "retired"}`);
        realIo.syncDir(d);
      },
      rename: (f, t) => {
        events.push("rename");
        realIo.rename(f, t);
      },
      remove: (p) => {
        events.push(p.endsWith(MARKER) ? "remove marker" : "remove other");
        realIo.remove(p);
      },
    };
    commitOutputs(outputs, recording, PID);
    const renames = events.indexOf("rename");
    const marker = events.indexOf("write marker");
    const lastRename = events.lastIndexOf("rename");
    expect(events.slice(0, marker)).toEqual(expect.arrayContaining(["sync flows", "sync retired"]));
    expect(events.indexOf("sync flows")).toBeLessThan(marker);
    expect(events.indexOf("sync flows", marker)).toBeGreaterThan(marker);
    expect(events.indexOf("sync flows", marker)).toBeLessThan(renames);
    expect(events.indexOf("sync flows", lastRename)).toBeGreaterThan(lastRename);
    expect(events.indexOf("remove marker")).toBeGreaterThan(events.indexOf("sync flows", lastRename));
    // The last sync is the one after the marker's removal; the lock file is removed after the commit.
    expect(events.filter((e) => e.startsWith("sync")).at(-1)).toBe("sync retired");
    expect(events.indexOf("remove marker")).toBeLessThan(events.lastIndexOf("sync retired"));
  });

  it("stops the package from being made", () => {
    expect(packProblem(tmp)).toBeUndefined();
    writeFileSync(join(dirs[0]!, MARKER), "");
    expect(packProblem(tmp)).toContain(MARKER);
    const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
    expect(scripts.prepack).toBe("node scripts/flow-output.mjs prepack $PPID");
    expect(scripts.postpack).toBe("node scripts/flow-output.mjs postpack $PPID");
  });

  it("is not left in this repository (run `npm run flows`)", () => {
    expect(unfinished(["flows", join("tests", "fixtures", "flows")])).toEqual([]);
  });

  it("cannot be made by the generator writing files itself", () => {
    const source = readFileSync("scripts/build-flows.mjs", "utf8");
    expect(source).not.toContain("writeFileSync");
    expect(source).toContain("commitOutputs(outputs)");
  });
});

describe("the pack lock", () => {
  const OWNER = 111;
  const held = (owner: number) => writeFileSync(lockPath(), JSON.stringify({ owner, at: new Date().toISOString() }));
  const alive: OutputIo = { ...realIo, alive: () => true };
  const hold = (pid: number) => join(dirs[0]!, `.generation-lock-${pid}`);
  const holds = () => readdirSync(dirs[0]!).filter((n) => n.startsWith(".generation-lock-"));

  it("is held from the start of a pack to its end, and only by one pack", () => {
    expect(startPack(tmp, realIo, OWNER)).toBeUndefined();
    expect(startPack(tmp, realIo, OWNER + 1)).toContain("another package");
    expect(JSON.parse(readFileSync(lockPath(), "utf8")).owner).toBe(OWNER);
    expect(endPack(tmp, realIo, OWNER)).toBeUndefined();
    expect(readdirSync(tmp)).not.toContain(PACK_LOCK);
  });

  it("stops a generation, which changes nothing", () => {
    held(OWNER);
    fill();
    expect(() => commitOutputs(outputs, alive, PID)).toThrow(/a package is being made .*no flow was changed/);
    expect(oldFlows()).toEqual(["a", "b", "c"]);
    expect(names()).toEqual(["a.yaml", "b.yaml", "c.yaml"]);
    expect(readdirSync(tmp)).toContain(PACK_LOCK);
  });

  it.each([
    ["is very old but its process runs", JSON.stringify({ owner: OWNER, at: "2000-01-01T00:00:00.000Z" })],
    ["is empty, as between its creation and its first write", ""],
    ["is half written", "{\"own"],
    ["holds a time only", "2000-01-01T00:00:00.000Z"],
    ["names no process", "{}"],
  ])("holds when it %s", (_, content) => {
    writeFileSync(lockPath(), content);
    expect(() => commitOutputs(outputs, alive, PID)).toThrow("a package is being made");
  });

  it("is ignored by a generator, but not removed, when its process is gone", () => {
    held(OWNER);
    writeFileSync(hold(OWNER), "");
    expect(commitOutputs(outputs, { ...realIo, alive: () => false }, PID).written).toHaveLength(3);
    expect(readdirSync(tmp)).toContain(PACK_LOCK);
    expect(holds()).toEqual([]);
    expect(startPack(tmp, realIo, OWNER + 1)).toContain("if none runs, delete");
  });

  it("is removed again when it cannot be written", () => {
    const full: OutputIo = { ...realIo, writeFile: () => { throw Object.assign(new Error("simulated"), { code: "ENOSPC" }); } };
    expect(startPack(tmp, full, OWNER)).toContain("could not take the pack lock (ENOSPC)");
    expect(readdirSync(tmp)).not.toContain(PACK_LOCK);
  });

  it.each([
    ["an unfinished generation", MARKER, MARKER],
    ["a running generator", ".generation-lock-7", "npm run flows is writing"],
  ])("is not kept when a pack finds %s", (_, file, problem) => {
    writeFileSync(join(dirs[0]!, file), "");
    expect(startPack(tmp, alive, OWNER)).toContain(problem);
    expect(readdirSync(tmp)).not.toContain(PACK_LOCK);
    expect(readdirSync(dirs[0]!)).toEqual([file]);
  });

  it("fails the end of a pack that left an unfinished generation", () => {
    startPack(tmp, realIo, OWNER);
    writeFileSync(join(dirs[0]!, MARKER), "");
    expect(endPack(tmp, realIo, OWNER)).toContain(MARKER);
  });

  it("fails the end of a pack whose lock was removed or replaced, and keeps the other pack's lock", () => {
    writeFileSync(hold(0), "");
    expect(endPack(tmp, realIo, OWNER)).toContain("make it again");
    expect(holds()).toEqual([]);
    held(OWNER + 1);
    writeFileSync(hold(OWNER), "");
    writeFileSync(hold(OWNER + 1), "");
    expect(endPack(tmp, realIo, OWNER)).toContain("belongs to another package");
    expect(readdirSync(tmp)).toContain(PACK_LOCK);
    expect(holds()).toEqual([`.generation-lock-${OWNER + 1}`]);
  });

  it("holds a generation lock of its own in each pack folder that exists", () => {
    expect(startPack(tmp, realIo, OWNER)).toBeUndefined();
    expect(holds()).toEqual([`.generation-lock-${OWNER}`]);
    expect(endPack(tmp, realIo, OWNER)).toBeUndefined();
    expect(holds()).toEqual([]);
  });

  it.each([
    ["its npm process", OWNER],
    ["0, when the owner cannot be told", undefined],
  ])("keeps a generator of the previous version out with a lock named after %s", (_, owner) => {
    expect(startPack(tmp, realIo, owner)).toBeUndefined();
    fill();
    expect(() => oldCommit(outputs, alive, PID)).toThrow(`another run is writing the flows (process ${owner ?? 0})`);
    expect(oldFlows()).toEqual(["a", "b", "c"]);
    expect(endPack(tmp, realIo, owner)).toBeUndefined();
    expect(oldCommit(outputs, alive, PID).written).toHaveLength(3);
  });

  it("keeps the previous version out without an owner also with the real process check", () => {
    startPack(tmp, realIo, undefined);
    fill();
    expect(() => oldCommit(outputs, realIo, PID)).toThrow("(process 0)");
  });

  it.each([OWNER, undefined])("gives the pack's reason to a new generator that meets its generation lock (owner %s)", (owner) => {
    startPack(tmp, realIo, owner);
    expect(() => commitOutputs(outputs, alive, PID)).toThrow("a package is being made");
  });

  it.each([1, 2])("leaves no generation lock when number %i is created and cannot be written", (nth) => {
    const second = join(tmp, "tests", "fixtures", "flows");
    mkdirSync(second, { recursive: true });
    fill();
    let written = 0;
    const full: OutputIo = {
      ...realIo,
      writeFile: (path, t) => {
        if (path.includes(".generation-lock-") && ++written === nth) {
          writeFileSync(path, "");
          throw Object.assign(new Error("simulated"), { code: "ENOSPC" });
        }
        realIo.writeFile(path, t);
      },
    };
    expect(startPack(tmp, full, OWNER)).toContain("could not take the pack lock (ENOSPC)");
    expect(holds()).toEqual([]);
    expect(readdirSync(second)).toEqual([]);
    expect(readdirSync(tmp)).not.toContain(PACK_LOCK);
    expect(oldFlows()).toEqual(["a", "b", "c"]);
  });

  it("refuses cleanly when prepack gets no answer from ps", () => {
    expect(startPack(tmp, realIo, NO_ANSWER)).toContain("pack again");
    expect(readdirSync(tmp)).not.toContain(PACK_LOCK);
    expect(holds()).toEqual([]);
  });

  // [what, prepack's answer, the processes above prepack, postpack's answer, the processes above postpack]
  it.each([
    ["ps does not answer in postpack", OWNER, [], NO_ANSWER, [OWNER]],
    ["ps is missing in postpack, npm's shell between", OWNER, [], undefined, [55, OWNER]],
    ["ps is missing in prepack", undefined, [OWNER], OWNER, []],
    ["ps is missing in prepack, npm's shell between", undefined, [55, OWNER], OWNER, []],
    ["ps does not answer in postpack after none in prepack", undefined, [OWNER], NO_ANSWER, [OWNER]],
  ] as const)("passes a healthy pack when %s", (_, first, above, then, aboveThen) => {
    expect(startPack(tmp, realIo, first, () => [...above])).toBeUndefined();
    expect(endPack(tmp, realIo, then, () => [...aboveThen])).toBeUndefined();
    expect(readdirSync(tmp)).not.toContain(PACK_LOCK);
    expect(holds()).toEqual([]);
  });

  it("passes a healthy pack and cleans up when npm keeps its shell and ps fails in postpack (macOS)", () => {
    expect(startPack(tmp, realIo, hookOwner(String(OWNER), () => NO_ANSWER), () => [4001])).toBeUndefined();
    expect(endPack(tmp, realIo, hookOwner(String(OWNER), () => NO_ANSWER), () => [4002])).toBeUndefined();
    expect(readdirSync(tmp)).not.toContain(PACK_LOCK);
    expect(holds()).toEqual([]);
  });

  it("recovers from an interrupted pack without an owner: delete the pack lock, then generate", () => {
    const second = join(tmp, "tests", "fixtures", "flows");
    mkdirSync(second, { recursive: true });
    expect(startPack(tmp, realIo, undefined, () => [])).toBeUndefined();
    fill();
    const next = [out(dirs[0]!, "a"), out(second, "d")];
    expect(() => commitOutputs(next)).toThrow(`If none runs, delete ${lockPath()}; the next npm run flows removes the generation locks`);
    expect(oldFlows()).toEqual(["a", "b", "c"]);
    rmSync(lockPath());
    expect(commitOutputs(next).written).toHaveLength(2);
    expect(holds()).toEqual([]);
    expect(readdirSync(second)).toEqual(["d.yaml"]);
    expect(readdirSync(tmp)).not.toContain(PACK_LOCK);
    expect(oldCommit(outputs, realIo, PID).written).toHaveLength(3);
  });

  it("removes the generation lock an interrupted pack without an owner left, when a pack with one runs", () => {
    startPack(tmp, realIo, undefined, () => []);
    rmSync(lockPath());
    expect(startPack(tmp, realIo, OWNER)).toBeUndefined();
    expect(holds()).toEqual([`.generation-lock-${OWNER}`]);
    expect(endPack(tmp, realIo, OWNER)).toBeUndefined();
    expect(holds()).toEqual([]);
  });

  it("removes a generation lock without an owner when the pack lock names a process that is gone", () => {
    held(OWNER);
    writeFileSync(hold(0), "");
    expect(commitOutputs(outputs, { ...realIo, alive: (p) => p !== OWNER }, PID).written).toHaveLength(3);
    expect(holds()).toEqual([]);
    expect(readdirSync(tmp)).toContain(PACK_LOCK);
  });

  // A left-over 0 lock and a pack without an owner that starts while a generator removes it. Only flows/ exists.
  it("keeps the lock of a pack that started just before the generator removes a left-over one", () => {
    writeFileSync(hold(0), "");
    let pack: string | undefined = "not started";
    const io: OutputIo = {
      ...realIo,
      create: (path) => {
        pack = startPack(tmp, { ...realIo, alive: () => false }, undefined, () => []);
        return realIo.create(path);
      },
    };
    fill();
    expect(() => commitOutputs(outputs, io, PID)).toThrow("a package is being made");
    expect(pack).toBeUndefined();
    expect(holds()).toEqual([".generation-lock-0"]);
    expect(() => oldCommit(outputs, realIo, PID)).toThrow("(process 0)");
    expect(oldFlows()).toEqual(["a", "b", "c"]);
  });

  it("lets no pack start while the generator removes a left-over lock", () => {
    writeFileSync(hold(0), "");
    let pack: string | undefined;
    const io: OutputIo = {
      ...realIo,
      remove: (path) => {
        if (path === hold(0)) pack = startPack(tmp, realIo, undefined, () => []);
        realIo.remove(path);
      },
    };
    expect(commitOutputs(outputs, io, PID).written).toHaveLength(3);
    expect(pack).toContain("another package is being made");
    expect(holds()).toEqual([]);
    expect(readdirSync(tmp)).not.toContain(PACK_LOCK);
  });

  it("keeps a left-over lock when the pack lock goes away while it is looked at", () => {
    writeFileSync(hold(0), "");
    expect(() => commitOutputs(outputs, { ...realIo, create: () => false }, PID)).toThrow("(process 0)");
    expect(holds()).toEqual([".generation-lock-0"]);
  });

  it("removes the pack lock it took when it cannot be written", () => {
    writeFileSync(hold(0), "");
    const full: OutputIo = {
      ...realIo,
      writeFile: (path, t) => {
        if (path === lockPath()) throw Object.assign(new Error("simulated"), { code: "ENOSPC" });
        realIo.writeFile(path, t);
      },
    };
    expect(() => commitOutputs(outputs, full, PID)).toThrow("simulated");
    expect(readdirSync(tmp)).not.toContain(PACK_LOCK);
    expect(holds()).toEqual([".generation-lock-0"]);
  });

  it("keeps the lock when the hook gets no npm pid, npm's shell stays and ps does not answer", () => {
    // The script run by hand, without the pid: the shell of postpack is not the one of prepack, so the recorded owner
    // is not confirmed; the lock is kept rather than trusting a live pid.
    expect(startPack(tmp, realIo, OWNER)).toBeUndefined();
    expect(endPack(tmp, realIo, NO_ANSWER, () => [4002])).toContain("belongs to another package");
    expect(readdirSync(tmp)).toContain(PACK_LOCK);
  });

  it.each([
    ["ps does not answer and the lock names a live process that is not above this one", JSON.stringify({ owner: OWNER + 1, at: "x" }), NO_ANSWER],
    ["there is no ps and the lock names another process", JSON.stringify({ owner: OWNER + 1, at: "x" }), undefined],
    ["the new lock has no owner and other processes above it", JSON.stringify({ near: [OWNER + 1], at: "x" }), OWNER],
    ["the new lock is not written yet", "", undefined],
  ] as const)("rejects a replaced lock when %s", (_, content, owner) => {
    writeFileSync(lockPath(), content);
    expect(endPack(tmp, alive, owner, () => [OWNER])).toContain("belongs to another package");
    expect(readFileSync(lockPath(), "utf8")).toBe(content);
  });
});

describe("hookOwner", () => {
  it("takes the pid of the hook shell without asking anything else", () => {
    let asked = 0;
    expect(hookOwner("4001", () => ++asked)).toBe(4001);
    expect(asked).toBe(0);
  });

  it.each([undefined, "", "$PPID", "0", "1", "-5", "12x", "99999999999"])("asks ps when the argument is %j", (arg) => {
    let asked = 0;
    expect(hookOwner(arg, () => (asked++, NO_ANSWER))).toBe(NO_ANSWER);
    expect(asked).toBe(1);
  });
});

describe("packOwner", () => {
  const tree = (procs: Record<number, [number, string]>) => (pid: number) => {
    const found = procs[pid];
    if (!found) throw new Error("no such process");
    return { ppid: found[0], command: found[1] };
  };

  it("is npm, also when its shell stays in between", () => {
    expect(packOwner(10, tree({ 10: [1, "npm pack"] }))).toBe(10);
    expect(packOwner(20, tree({ 20: [10, "sh -c node x.mjs"], 10: [1, "npm publish"] }))).toBe(10);
  });

  it("is unknown without npm", () => {
    expect(packOwner(20, tree({ 20: [10, "sh -c x"], 10: [1, "zsh"] }))).toBeUndefined();
  });

  /** A ps that fails `failures` times with `error` before it answers, and counts its calls. */
  const flaky = (failures: number, error: object = new Error("busy")) => {
    const calls = { ps: 0, wait: 0 };
    const answer = tree({ 10: [1, "npm pack"] });
    const ps = (pid: number) => {
      if (++calls.ps <= failures) throw error;
      return answer(pid);
    };
    return { calls, ps, wait: () => void calls.wait++ };
  };

  it("tries again after a passing failure", () => {
    const { calls, ps } = flaky(1);
    expect(packOwner(10, ps, 3, noWait)).toBe(10);
    expect(calls.ps).toBe(2);
  });

  it("gives up after a bounded number of tries", () => {
    const { calls, ps, wait } = flaky(Infinity);
    expect(packOwner(10, ps, 3, wait)).toBe(NO_ANSWER);
    expect(calls).toEqual({ ps: 3, wait: 2 });
  });

  it("is unknown without ps, at once", () => {
    const { calls, ps } = flaky(Infinity, { code: "ENOENT" });
    expect(packOwner(10, ps, 3, noWait)).toBeUndefined();
    expect(calls.ps).toBe(1);
  });
});
