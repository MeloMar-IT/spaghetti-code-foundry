import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitOutputs, leftoverTemps, MARKER, packProblem, realIo, tempPathOf, unfinished, type FlowOutput, type OutputIo } from "../scripts/flow-output.mjs";
import { INCOMPLETE_MARKER, listFlows, loadFlow, readFlowText } from "../src/flow/load.js";

const PID = 4242;
const text = (name: string, extra = "") => `name: ${name}\nsteps:\n  - {id: a, type: shell, run: 'true'}\n${extra}`;

let tmp: string;
let dirs: string[];
let outputs: FlowOutput[];
const out = (dir: string, name: string): FlowOutput => ({ name, path: join(dir, `${name}.yaml`), label: `${name}.yaml`, text: text(name) });
const read = (o: FlowOutput) => readFileSync(o.path, "utf8");
const names = () => dirs.flatMap((d) => readdirSync(d)).sort();
const fill = () => outputs.forEach((o) => writeFileSync(o.path, text(o.name, "# old\n")));
const oldFlows = () => outputs.filter((o) => read(o).endsWith("# old\n")).map((o) => o.name);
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
    expect(JSON.parse(readFileSync("package.json", "utf8")).scripts.prepack).toBe("node scripts/flow-output.mjs");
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
