import { delimiter } from "node:path";
import { describe, expect, it } from "vitest";
import { keepAbsolutePath } from "../src/safe-path.js";

const kept = (path: string | undefined): string[] => {
  const env: NodeJS.ProcessEnv = path === undefined ? {} : { PATH: path };
  keepAbsolutePath(env, "/home/u");
  return env.PATH!.split(delimiter);
};
const path = (...dirs: string[]) => dirs.join(delimiter);

describe("keepAbsolutePath", () => {
  it("keeps absolute folders in their order", () => {
    expect(kept(path("/opt/x/bin", "/usr/bin", "/bin"))).toEqual(["/opt/x/bin", "/usr/bin", "/bin"]);
  });

  it("drops empty and relative entries", () => {
    expect(kept(path("", ".", "/usr/bin", "node_modules/.bin", "..", "~other/bin", ""))).toEqual(["/usr/bin"]);
  });

  it("writes out a leading ~", () => {
    expect(kept(path("~/bin", "~", "/bin"))).toEqual(["/home/u/bin", "/home/u", "/bin"]);
  });

  it("uses the system folders when nothing is left", () => {
    for (const given of [undefined, "", ".", path("", "bin")]) expect(kept(given)).toEqual(["/usr/bin", "/bin"]);
  });
});
