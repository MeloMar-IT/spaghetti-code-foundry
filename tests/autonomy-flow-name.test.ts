import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { declaredName } from "../src/server/api-autonomy.js";

let dir: string | undefined;
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

const flow = (name: string) => `name: ${name}\nsteps:\n  - id: a\n    type: shell\n    run: "true"\n`;

describe("the declared name of a flow file", () => {
  it("follows the file: a changed, broken or repaired text is read again", () => {
    dir = mkdtempSync(join(tmpdir(), "flow-name-"));
    const path = join(dir, "file.yaml");
    writeFileSync(path, flow("first"));
    expect(declaredName(path)).toBe("first");
    expect(declaredName(path)).toBe("first");
    writeFileSync(path, flow("second"));
    expect(declaredName(path)).toBe("second");
    writeFileSync(path, "name: [");
    expect(() => declaredName(path)).toThrow();
    writeFileSync(path, flow("third"));
    expect(declaredName(path)).toBe("third");
    rmSync(path);
    expect(() => declaredName(path)).toThrow();
  });
});
